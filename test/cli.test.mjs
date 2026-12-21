/**
 * Integration tests for the terminal client (src/cli/main.ts).
 *
 * Each test builds the CLI with esbuild and runs it against a throwaway vault,
 * so nothing touches a real Obsidian vault.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { cliBuildOptions } from '../scripts/build-cli.mjs';

const cli = path.join(tmpdir(), `jp-cli-test-${process.pid}.mjs`);
/** Temp files and vaults this run created; removed in `after`. */
const created = [cli];
before(async () => {
  await build(cliBuildOptions({ outfile: cli, logLevel: 'silent' }));
});
after(() => {
  for (const item of created) rmSync(item, { recursive: true, force: true });
});

function localDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function makeVault({ heading = 'Journal', level = 2, format = 'YYYY-MM-DD' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'jp-vault-'));
  created.push(root);
  mkdirSync(path.join(root, '.obsidian', 'plugins', 'journal-partner'), { recursive: true });
  writeFileSync(path.join(root, '.obsidian', 'daily-notes.json'), JSON.stringify({ folder: '', format }));
  writeFileSync(
    path.join(root, '.obsidian', 'plugins', 'journal-partner', 'data.json'),
    JSON.stringify({ targetHeading: heading, headingLevel: level, timestampFormat: 'HH:mm', sortOrder: 'desc' }),
  );
  return root;
}

function run(vault, args, { stdin, env } = {}) {
  return execFileSync(process.execPath, [cli, '--vault', vault, ...args], {
    encoding: 'utf8',
    input: stdin,
    env: { ...process.env, ...env, NO_COLOR: '1' },
  });
}

test('jp "text" appends a timestamped entry to today’s daily note', () => {
  const vault = makeVault();
  const output = run(vault, ['--at', '14:32', '重构了解析器']);
  assert.match(output, /✓ 14:32/);
  const note = readFileSync(path.join(vault, `${localDate()}.md`), 'utf8');
  assert.match(note, /## Journal\n/);
  assert.match(note, /- 14:32 重构了解析器/);
});

test('stdin becomes the entry body when no argument is given', () => {
  const vault = makeVault();
  run(vault, ['--at', '09:05'], { stdin: '从管道来的想法' });
  const file = path.join(vault, `${localDate()}.md`);
  assert.match(readFileSync(file, 'utf8'), /- 09:05 从管道来的想法/);
});

test('-x writes a task; -g normalises tags and appends them to the body', () => {
  const vault = makeVault();
  run(vault, ['-x', '-t', '15:10', '-g', 'log/code', '-g', '#log/fitness', '完成周报']);
  const file = path.join(vault, `${localDate()}.md`);
  const note = readFileSync(file, 'utf8');
  assert.match(note, /- \[ \] 15:10 完成周报 #log\/code #log\/fitness/);
});

test('--dry-run reports but never writes', () => {
  const vault = makeVault();
  const file = path.join(vault, `${localDate()}.md`);
  run(vault, ['--dry-run', '-t', '10:00', '不会落盘']);
  assert.equal(existsSync(file), false);
});

test('--date routes the entry into that day’s note', () => {
  const vault = makeVault();
  run(vault, ['-d', '2026-12-19', '-t', '20:15', '补记昨天']);
  const note = readFileSync(path.join(vault, '2026-12-19.md'), 'utf8');
  assert.match(note, /- 20:15 补记昨天/);
});

test('today --json returns structured entries', () => {
  const vault = makeVault();
  writeFileSync(
    path.join(vault, `${localDate()}.md`),
    '## Journal\n\n- 08:00 早起\n- 09:30 [ ] 写周报\n',
  );
  const output = run(vault, ['today', '--json']);
  const data = JSON.parse(output);
  assert.equal(data.length, 1);
  assert.equal(data[0].entries.length, 2);
  const task = data[0].entries.find(entry => entry.timestamp === '09:30');
  assert.equal(task.type, 'task');
  assert.equal(task.completed, false);
});

test('CLI config heading overrides the plugin setting', () => {
  const vault = makeVault({ heading: 'Journal' });
  const config = path.join(tmpdir(), `jp-config-${process.pid}-${Date.now()}.json`);
  created.push(config);
  writeFileSync(config, JSON.stringify({ heading: '日志', headingLevel: 3 }));
  writeFileSync(path.join(vault, '2026-12-18.md'), '### 日志\n\n- 07:00 旧条目\n');
  run(vault, ['-d', '2026-12-18', '-t', '07:30', '新条目'], { env: { JP_CONFIG: config } });
  const note = readFileSync(path.join(vault, '2026-12-18.md'), 'utf8');
  assert.match(note, /- 07:00 旧条目\n- 07:30 新条目/);
});

/** A plain folder (no .obsidian) plus an isolated config.json. */
function makePlainJournal(config = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'jp-plain-'));
  created.push(root);
  const configFile = path.join(tmpdir(), `jp-plain-config-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  created.push(configFile);
  writeFileSync(configFile, JSON.stringify(config));
  return { root, env: { JP_CONFIG: configFile }, configFile };
}

test('works in a plain folder without .obsidian', () => {
  const { root, env } = makePlainJournal();
  const output = run(root, ['--at', '09:15', '没有 Obsidian 也能写'], { env });
  assert.match(output, /✓ 09:15/);
  assert.equal(existsSync(path.join(root, '.obsidian')), false, 'no .obsidian folder is created');
  assert.match(readFileSync(path.join(root, `${localDate()}.md`), 'utf8'), /## Journal\n- 09:15 没有 Obsidian 也能写/);
  assert.match(run(root, ['doctor'], { env }), /obsidian:\s+未使用/);
});

test('config.json dailyFolder/dailyFormat and journal block replace the Obsidian settings', () => {
  const { root, env } = makePlainJournal({
    dailyFolder: '日记',
    dailyFormat: 'YYYY/MM-DD',
    heading: '日志',
    headingLevel: 3,
    journal: { timestampFormat: 'HH.mm', todoStartHeading: '## 计划' },
  });
  run(root, ['--at', '08.30', '早起'], { env });
  const note = path.join(root, '日记', localDate().slice(0, 4), `${localDate().slice(5)}.md`);
  assert.match(readFileSync(note, 'utf8'), /### 日志\n- 08.30 早起/);
  const doctor = run(root, ['doctor'], { env });
  assert.match(doctor, /timestamp:\s+HH\.mm/);
});

test('settings layers: plugin data.json < vault .journal-partner.json < config.json journal', () => {
  const vault = makeVault({ heading: 'FromPlugin' });
  const { env, configFile } = makePlainJournal({ journal: { timestampFormat: 'HH:mm:ss' } });
  assert.match(run(vault, ['doctor'], { env }), /heading:\s+## FromPlugin/);
  assert.match(run(vault, ['doctor'], { env }), /timestamp:\s+HH:mm:ss/, 'config.json journal wins over plugin');
  writeFileSync(path.join(vault, '.journal-partner.json'), JSON.stringify({ targetHeading: 'FromVaultFile', timestampFormat: 'H:mm' }));
  const doctor = run(vault, ['doctor'], { env });
  assert.match(doctor, /heading:\s+## FromVaultFile/, 'vault file wins over plugin data.json');
  assert.match(doctor, /timestamp:\s+HH:mm:ss/, 'config.json still wins over the vault file');
  writeFileSync(configFile, JSON.stringify({ heading: '最终', journal: { targetHeading: 'ignored-by-heading' } }));
  assert.match(run(vault, ['doctor'], { env }), /heading:\s+## 最终/, 'top-level heading is the last word');
});

test('a malformed settings file falls back to the next layer instead of failing', () => {
  const { root, env } = makePlainJournal();
  writeFileSync(path.join(root, '.journal-partner.json'), '{ not json');
  assert.match(run(root, ['doctor'], { env }), /heading:\s+## Journal/);
});

test('a missing vault folder is reported clearly', () => {
  const { root, env } = makePlainJournal();
  assert.throws(() => run(path.join(root, 'nope'), ['doctor'], { env }), /日记目录不存在/);
});

test('jp init --vault creates the folder and a config that works immediately; it never overwrites', () => {
  const { root, env, configFile } = makePlainJournal();
  rmSync(configFile);
  const journal = path.join(root, 'my-journal');
  const out = run(journal, ['init', '--folder', '日记', '--format', 'YYYY-MM-DD', '--heading', 'Log', '--level', '1'], { env });
  assert.match(out, /已创建日记目录/);
  assert.equal(existsSync(journal), true);
  const written = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(written.vault, journal);
  assert.equal(written.dailyFolder, '日记');
  assert.equal(written.heading, 'Log');
  assert.equal(written.headingLevel, 1);
  run(journal, ['--at', '10:00', '第一条'], { env });
  assert.match(readFileSync(path.join(journal, '日记', `${localDate()}.md`), 'utf8'), /# Log\n- 10:00 第一条/);
  const before = readFileSync(configFile, 'utf8');
  assert.match(run(journal, ['init', '--heading', 'Other'], { env }), /配置已存在/);
  assert.equal(readFileSync(configFile, 'utf8'), before);
});

test('jp init in an Obsidian vault leaves the daily-note folder to Obsidian', () => {
  const vault = makeVault();
  const { env, configFile } = makePlainJournal();
  rmSync(configFile);
  run(vault, ['init'], { env });
  const written = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal('dailyFolder' in written, false);
  assert.equal('dailyFormat' in written, false);
});

test('jp init writes a tui block; invalid tui values are ignored without breaking the CLI', () => {
  const vault = makeVault();
  const config = path.join(tmpdir(), `jp-init-${process.pid}-${Date.now()}.json`);
  created.push(config);
  run(vault, ['init'], { env: { JP_CONFIG: config } });
  const written = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(written.tui, { sortOrder: 'asc', todo: 'auto', todoMinColumns: 110, showCompleted: false, maxEntryRows: 8, vimInput: true, jkEscape: true, todoCollapsedRows: 5, statusStyle: 'capsule' });
  writeFileSync(config, JSON.stringify({ tui: { sortOrder: 'sideways', todo: 7, maxEntryRows: -3 } }));
  const output = run(vault, ['--at', '10:00', '仍然可用'], { env: { JP_CONFIG: config } });
  assert.match(output, /✓ 10:00/);
});

test('tags lists historical hashtags ranked by frequency', () => {
  const vault = makeVault();
  writeFileSync(path.join(vault, 'a.md'), '#log/code #log/life #log/code\n');
  writeFileSync(path.join(vault, 'b.md'), '#log/code\n');
  const output = run(vault, ['tags', '--json']);
  const tags = JSON.parse(output);
  assert.deepEqual(tags[0], { tag: '#log/code', count: 2 });
  assert.equal(tags[1].tag, '#log/life');
});

test('--via obsidian --dry-run emits the encoded protocol URL', () => {
  const vault = makeVault();
  const output = run(vault, ['--via', 'obsidian', '--dry-run', '-t', '09:20', 'hello 世界']);
  assert.match(output, /text=hello%20%E4%B8%96%E7%95%8C/);
  const url = new URL(output.trim());
  assert.equal(url.protocol, 'obsidian:');
  assert.equal(url.host, 'journal-partner');
  assert.equal(url.searchParams.get('text'), 'hello 世界');
  assert.equal(url.searchParams.get('time'), '09:20');
});

test('--via obsidian supports tasks but rejects --date', () => {
  const vault = makeVault();
  const output = run(vault, ['--via=obsidian', '--dry-run', '-x', '写周报']);
  assert.equal(new URL(output.trim()).searchParams.get('text'), '[ ] 写周报');
  let error;
  try {
    run(vault, ['--via', 'obsidian', '--dry-run', '-d', '2026-12-19', '补记']);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.match(`${error.message} ${error.stderr}`, /只能写入今天/);
});

test('-i refuses to run without a TTY', () => {
  const vault = makeVault();
  let error;
  try { run(vault, ['-i', '内容']); } catch (caught) { error = caught; }
  assert.ok(error);
  assert.match(`${error.message} ${error.stderr}`, /TTY/);
});

test('--version reports the package version and completion targets jp', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const version = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' });
  assert.equal(version.trim(), `jp ${pkg.version} (journal-partner terminal client)`);
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help, /^jp —/);
  const zsh = execFileSync(process.execPath, [cli, 'completion', 'zsh'], { encoding: 'utf8' });
  assert.match(zsh, /^#compdef jp\n/);
});
