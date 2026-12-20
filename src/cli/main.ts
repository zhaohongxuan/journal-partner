#!/usr/bin/env node
/**
 * journal-partner terminal client.
 *
 * Design goal: writing one journal entry from a terminal must be cheaper than
 * opening Obsidian. `j "text"` is the default path; everything else is opt-in.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  appendToJournalSection, buildEntryLine, buildTaskLine, extractTags,
  findSection, generateTimestamp, normalizeTag, parseJournalEntries,
  sortJournalEntries, type JournalEntry,
} from '../core/section';
import { getTimestampFormats, getTimestampPattern } from '../core/time-format';
import {
  configPath, loadCliConfig, loadJournalSettings, resolveVault,
  type CliConfig,
} from './config';
import { addDays, dailyNotePath, parseDate } from './vault';
import { commit, readSnapshot } from './write';
import { buildObsidianUrl, openUrl } from './obsidian';
import { runInteractivePrompt } from './prompt';
import { printCapture, printEntries, printError, useColor } from './output';

const COMMANDS = new Set(['today', 'list', 'tags', 'doctor', 'init', 'completion', 'help']);

interface Args {
  text: string[];
  task: boolean;
  at?: string;
  date?: string;
  tags: string[];
  vault?: string;
  limit: number;
  quiet: boolean;
  json: boolean;
  dryRun: boolean;
  noColor: boolean;
  editor: boolean;
  interactive: boolean;
  viaObsidian: boolean;
  command?: string;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    text: [], task: false, tags: [], limit: 10, quiet: false, json: false,
    dryRun: false, noColor: false, editor: false, interactive: false,
    viaObsidian: false, help: false, version: false,
  };
  let ended = false;
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (!ended && token === '--') { ended = true; i++; continue; }
    if (!ended && token.startsWith('-') && token !== '-') {
      const [flag, inline] = token.split('=', 2);
      const value = (): string => {
        if (inline !== undefined) return inline;
        i++;
        if (i >= argv.length) throw new Error(`缺少参数值：${flag}`);
        return argv[i];
      };
      switch (flag) {
        case '-x': case '--task': args.task = true; break;
        case '-t': case '--at': args.at = value(); break;
        case '-d': case '--date': args.date = value(); break;
        case '-g': case '--tag': args.tags.push(value()); break;
        case '--vault': args.vault = value(); break;
        case '-n': case '--limit': {
          const parsed = Number(value());
          if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--limit 必须是正整数：${value()}`);
          args.limit = parsed;
          break;
        }
        case '-q': case '--quiet': args.quiet = true; break;
        case '--json': args.json = true; break;
        case '--dry-run': args.dryRun = true; break;
        case '--no-color': args.noColor = true; break;
        case '-e': case '--editor': args.editor = true; break;
        case '-i': case '--interactive': args.interactive = true; break;
        case '--via': {
          const backend = value();
          if (backend !== 'obsidian') throw new Error(`不支持的后端：${backend}（目前仅 obsidian）`);
          args.viaObsidian = true;
          break;
        }
        case '-h': case '--help': args.help = true; break;
        case '-V': case '--version': args.version = true; break;
        default: throw new Error(`未知参数：${flag}（用 j --help 查看用法）`);
      }
      i++;
      continue;
    }
    if (!args.command && COMMANDS.has(token)) args.command = token;
    else args.text.push(token);
    i++;
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(`jp — 在终端里更快地写日记

用法:
  j "想法"                    追加一条时间戳记录到今天的日记
  j -x "完成周报"             任务条目（[ ]）
  j -t 09:20 -g '#log/code' "重构解析器"   指定时间 / 标签
  j -d 2026-12-19 "补记昨天的"
  j -i                           交互式表单：多行正文 / 任务 / 选标签
  j -i --via obsidian            交互填写后交给 Obsidian 写入（零文件冲突）
  j                           无参数 → 打开 $EDITOR 写多行；管道输入也可
  j today                     打印今天的记录
  j list [-n 10]              最近 N 天的记录
  j tags [--json]             历史标签（按频率排序，可接 fzf 选标签）
  j doctor                    显示解析后的 vault / 配置 / 日记路径
  j init                      生成配置模板（已存在则不覆盖）

参数:
  -x, --task          写成任务
  -t, --at HH:MM      覆盖时间戳
  -d, --date YYYY-MM-DD  写入指定日期的日记
  -g, --tag TAG       标签，可重复（自动规范化为 #tag）
      --vault PATH    指定 Obsidian vault
  -n, --limit N       list 的天数，默认 10
  -q, --quiet         写入后不输出
      --json          机器可读输出
      --dry-run       只计算不落盘
      --no-color      关闭颜色
  -e, --editor        强制打开 $EDITOR
  -i, --interactive   打开交互式表单
      --via obsidian  交给运行中的 Obsidian 写入（只支持今天）

环境变量: JP_VAULT, JP_CONFIG, NO_COLOR, EDITOR, VISUAL
配置: ~/.config/journal-partner/config.json
`);
}

function printCompletion(shell?: string): void {
  const completions: Record<string, string> = {
    bash: `_jp() { COMPREPLY=( $(compgen -W "today list tags doctor init completion help --task --at --date --tag --vault --limit --quiet --json --dry-run --no-color --editor --help" -- "\${COMP_WORDS[COMP_CWORD]}") ); }\ncomplete -F _jp j\n`,
    zsh: `#compdef j\n_arguments '1: :((today list tags doctor init completion help))' '*::arg:->args' '--task' '--at[HH:MM]' '--date[YYYY-MM-DD]' '--tag[tag]' '--vault[path]' '--limit[n]' '--quiet' '--json' '--dry-run' '--no-color' '--editor'\n`,
    fish: `complete -c j -f\ncomplete -c j -n '__fish_use_subcommand' -a 'today list tags doctor init completion help'\ncomplete -c j -s x -l task\ncomplete -c j -s t -l at -a 'HH:MM'\ncomplete -c j -s d -l date -a 'YYYY-MM-DD'\ncomplete -c j -s g -l tag -a '(j tags)'\ncomplete -c j -l vault -a '(__fish_complete_directories)'\ncomplete -c j -l json -l quiet -l dry-run -l no-color\n`,
  };
  const script = shell ? completions[shell] : undefined;
  if (!script) throw new Error(`不支持的 shell：${shell || '(空)'}（可选 bash / zsh / fish）`);
  process.stdout.write(script);
}

function initConfig(): void {
  const file = configPath();
  if (existsSync(file)) {
    process.stdout.write(`配置已存在：${file}\n`);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    vault: '',
    heading: 'Journal',
    headingLevel: 2,
    quiet: false,
    color: true,
  }, null, 2) + '\n', 'utf8');
  process.stdout.write(`已创建配置模板：${file}\n请填入 vault 绝对路径。\n`);
}

/** Walk markdown files in a vault, bounded so huge vaults stay fast. */
async function collectMarkdown(root: string, limit = 2000): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (out.length >= limit) return;
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.md')) out.push(full);
    }
  }
  await walk(root);
  return out;
}

async function historicalTags(vault: string): Promise<Array<{ tag: string; count: number }>> {
  const counts = new Map<string, number>();
  for (const file of await collectMarkdown(vault)) {
    let content: string;
    try { content = (await readSnapshot(file)).content; } catch { continue; }
    for (const tag of extractTags(content)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag: `#${tag}`, count }));
}

function openEditor(): string {
  const temp = path.join(tmpdir(), `journal-partner-${process.pid}.md`);
  const command = process.env.VISUAL || process.env.EDITOR || 'vi';
  try {
    writeFileSync(temp, '', 'utf8');
    const result = spawnSync('/bin/sh', ['-c', `${command} "${temp}"`], { stdio: 'inherit' });
    if (result.error) throw result.error;
    return readFileSync(temp, 'utf8').trim();
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

function timestampFor(args: Args, settings: ReturnType<typeof loadJournalSettings>, now: Date): string {
  if (args.at) {
    if (/[\r\n]/.test(args.at) || !args.at.trim()) throw new Error(`无效时间戳：${JSON.stringify(args.at)}`);
    return args.at.trim();
  }
  try {
    return generateTimestamp(settings.timestampFormat, now);
  } catch {
    return generateTimestamp('HH:mm', now);
  }
}

async function readEntries(vault: string, date: Date, config: CliConfig) {
  const settings = loadJournalSettings(vault, config);
  const filePath = dailyNotePath(vault, date, config);
  const { content } = await readSnapshot(filePath);
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  const entries = section
    ? parseJournalEntries(content.slice(section.from, section.to), getTimestampPattern(settings))
    : [];
  return { settings, filePath, entries };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadCliConfig();

  if (args.help || args.command === 'help') { printHelp(); return; }
  if (args.version) { process.stdout.write('jp 0.1.0 (journal-partner terminal client)\n'); return; }
  if (args.command === 'init') { initConfig(); return; }
  if (args.command === 'completion') { printCompletion(args.text[0]); return; }

  const vault = resolveVault(args.vault);
  const settings = loadJournalSettings(vault, config);
  const color = useColor(args.noColor, config.color);
  const now = new Date();

  if (args.command === 'doctor') {
    process.stdout.write([
      `vault:      ${vault}`,
      `config:     ${configPath()}`,
      `heading:    ${settings.headingLevel === 1 ? '#' : '#'.repeat(settings.headingLevel)} ${settings.targetHeading}`,
      `timestamp:  ${settings.timestampFormat} / ${settings.timestampPattern}`,
      `today note: ${dailyNotePath(vault, now, config)}`,
    ].join('\n') + '\n');
    return;
  }

  if (args.command === 'tags') {
    const ranked = await historicalTags(vault);
    if (args.json) {
      process.stdout.write(JSON.stringify(ranked) + '\n');
    } else {
      for (const { tag } of ranked) process.stdout.write(`${tag}\n`);
    }
    return;
  }

  if (args.command === 'today' || args.command === 'list') {
    const count = args.command === 'today' ? 1 : args.limit;
    const days = Array.from({ length: count }, (_, index) => addDays(now, -index));
    const results: Array<{ date: string; entries: JournalEntry[] }> = [];
    for (const day of days) {
      const { entries } = await readEntries(vault, day, config);
      const sorted = sortJournalEntries(entries, settings.sortOrder, getTimestampFormats(settings));
      results.push({ date: `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`, entries: sorted });
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(results) + '\n');
    } else {
      for (const day of results) {
        if (day.entries.length === 0) continue;
        process.stdout.write(`${day.date}\n`);
        printEntries(day.entries, color, false);
      }
    }
    return;
  }

  // ── capture (the default path) ───────────────────────────────────────────
  const date = args.date ? parseDate(args.date) : now;
  const timestamp = timestampFor(args, settings, now);
  const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  if (args.viaObsidian && args.date) {
    throw new Error('--via obsidian 只能写入今天（插件协议不支持指定日期）');
  }

  let text = args.text.join(' ').trim();
  let task = args.task;
  const tags = new Set(args.tags.map(normalizeTag).filter(Boolean));

  if (args.interactive) {
    const suggestions = (await historicalTags(vault)).slice(0, 8).map(item => item.tag);
    const result = await runInteractivePrompt({
      timestamp, date: dateKey,
      notePath: args.viaObsidian ? undefined : dailyNotePath(vault, date, config),
      suggestions,
      initialText: text, initialTask: task,
    });
    if (!result) { printError('已取消。'); return; }
    text = result.text;
    task = result.task;
    for (const tag of result.tags) tags.add(tag);
  } else {
    if (!text && args.editor) text = openEditor();
    if (!text && !process.stdin.isTTY) text = readFileSync(0, 'utf8').trim();
    if (!text && process.stdin.isTTY) text = openEditor();
  }
  if (!text) {
    printError('内容为空，未写入。');
    process.exitCode = 1;
    return;
  }

  for (const tag of tags) {
    if (!text.includes(tag)) text += ` ${tag}`;
  }

  if (args.viaObsidian) {
    // The protocol handler writes `- HH:MM [ ] text` when the body starts
    // with a checkbox, so tasks use the legacy layout it already parses.
    const url = buildObsidianUrl(task ? `[ ] ${text}` : text, args.at);
    if (args.dryRun) {
      process.stdout.write(`${url}\n`);
      return;
    }
    openUrl(url);
  } else {
    const line = task
      ? buildTaskLine(text, timestamp, false, '-')
      : buildEntryLine(text, timestamp, '-');
    const filePath = dailyNotePath(vault, date, config);
    const snapshot = await readSnapshot(filePath);
    const next = appendToJournalSection(snapshot.content, settings, line);
    if (!args.dryRun) await commit(filePath, next, snapshot.mtimeMs);
  }

  const inText = extractTags(text).map(tag => `#${tag}`);
  printCapture({
    timestamp,
    tags: [...new Set([...tags, ...inText])],
    task,
    text: text.replace(/(?:^|\s)#[^\s]+/g, '').trim(),
    date: dateKey,
    via: args.viaObsidian ? 'obsidian' : undefined,
    dryRun: args.dryRun,
    quiet: args.quiet,
    json: args.json,
    color,
  });
}

main().catch(error => {
  printError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
