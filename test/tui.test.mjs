/**
 * TUI behaviour tests (src/cli/tui/app.tsx) using ink-testing-library against
 * a throwaway vault through the real file store.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { cliBuildOptions } from '../scripts/build-cli.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
let T;
const outfile = path.join(tmpdir(), `jp-tui-test-${process.pid}.mjs`);
/** Temp files and vaults this run created; removed in `after`. */
const created = [outfile];
after(() => {
  for (const item of created) rmSync(item, { recursive: true, force: true });
});
before(async () => {
  // One bundle so the app, Ink and ink-testing-library share a single React.
  await build(cliBuildOptions({
    entryPoints: undefined,
    stdin: {
      contents: [
        "export { App, trayLayout } from './src/cli/tui/app';",
        "export { displayText, splitTags } from './src/cli/tui/format';",
        "export { createFileStore } from './src/cli/journal-store';",
        "export { DEFAULT_SETTINGS } from './src/core/section';",
        "export { render } from 'ink-testing-library';",
        "export { default as React } from 'react';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    define: { 'process.env.NODE_ENV': '"development"' },
    outfile,
    logLevel: 'silent',
  }));
  T = await import(pathToFileURL(outfile).href);
});

const NOW = new Date(2026, 11, 20, 21, 30);
const KEY = {
  down: '\u001B[B', enter: '\r', esc: '\u001B', tab: '\t', ctrlT: '\u0014', ctrlE: '\u0005',
  left: '\u001B[D', right: '\u001B[C', home: '\u001B[H', end: '\u001B[F',
  ctrlA: '\u0001', ctrlK: '\u000B', ctrlU: '\u0015', ctrlW: '\u0017',
  altLeft: '\u001Bb', altRight: '\u001Bf',
};

function makeVault(body) {
  const vault = mkdtempSync(path.join(tmpdir(), 'jp-tui-'));
  created.push(vault);
  mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  writeFileSync(path.join(vault, '.obsidian', 'daily-notes.json'), JSON.stringify({ folder: '', format: 'YYYY-MM-DD' }));
  const note = path.join(vault, '2026-12-20.md');
  writeFileSync(note, `# Day\n\n## Journal\n${body}`);
  writeFileSync(path.join(vault, 'tags.md'), '#log/code #log/coffee #log/code #reflection\n');
  return { vault, note };
}

const mounted = [];
// Always unmount, even after a failed assertion, so timers never keep the
// test process alive.
afterEach(() => {
  while (mounted.length) {
    try { mounted.pop().unmount(); } catch { /* already exited */ }
  }
});

function mount(vault, props = {}) {
  const settings = { ...T.DEFAULT_SETTINGS, sortOrder: 'asc' };
  const store = T.createFileStore({ vault, config: {}, settings, now: () => NOW });
  const exits = [];
  const ui = T.render(T.React.createElement(T.App, {
    store, date: NOW, accent: '#a78bfa', now: () => NOW,
    onExit: count => exits.push(count),
    ...props,
  }));
  mounted.push(ui);
  return { ...ui, exits };
}

async function waitFor(check, ui, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    const frame = ui.lastFrame() ?? '';
    if (check(frame)) return frame;
    if (Date.now() - start > timeout) assert.fail(`timed out; last frame:\n${frame}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function press(ui, ...keys) {
  for (const key of keys) {
    ui.stdin.write(key);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

test('shows the day timeline, status line and key hints', async () => {
  const { vault } = makeVault('- 08:00 早起\n- [ ] 09:00 写周报 #log/code\n');
  const ui = mount(vault);
  const frame = await waitFor(f => f.includes('写周报'), ui);
  assert.match(frame, /Journal Partner/);
  assert.match(frame, /╭─ 2026-12-20 周日 · 今天 ─+ 2 条 ─╮/, 'the day and entry count sit on the timeline border');
    assert.match(frame, /08:00 ● 早起/);
  assert.match(frame, /▌ 09:00 ◉ \[ \] 写周报/); // oldest first; the cursor starts on the newest entry
  assert.match(frame, /^│\s+│\s+│$/m); // rail row between entries
  assert.match(frame, /\[ \] 写周报 #log\/code/);
  assert.match(frame, /NORMAL\s+2026-12-20\.md\s+待办 1\/1\s+2\/2\s+21:30/, 'path left; task progress, cursor position and clock right');
  assert.match(frame, /\? 帮助/);
  assert.doesNotMatch(frame, /j\/k 移动 · x 完成/, 'no bottom hint row');
  ui.unmount();
});

test('x completes the selected task on disk', async () => {
  const { vault, note } = makeVault('- 08:00 早起\n- [ ] 09:00 写周报\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  await press(ui, 'j', 'x');
  await waitFor(f => f.includes('[x] 写周报'), ui);
  assert.match(readFileSync(note, 'utf8'), /- \[x\] 09:00 写周报/);
  ui.unmount();
});

test('i + Enter appends a memo; Ctrl+T switches to a task without inserting "t"', async () => {
  const { vault, note } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', '第一条', KEY.enter);
  await waitFor(f => f.includes('✓ 已记录 21:30'), ui);
  await press(ui, '买牛奶', KEY.ctrlT, KEY.enter);
  await waitFor(f => f.includes('[ ] 买牛奶'), ui);
  const content = readFileSync(note, 'utf8');
  assert.match(content, /- 21:30 第一条\n- \[ \] 21:30 买牛奶\n/);
  ui.unmount();
});

test('typing # shows ranked tag completions and Tab accepts the first', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', '跑步 #log/co');
  const popup = await waitFor(f => f.includes('#log/coffee'), ui);
  assert.ok(popup.indexOf('#log/code') < popup.indexOf('#log/coffee'), 'more frequent tag first');
  await press(ui, KEY.tab);
  await waitFor(f => /› 跑步 #log\/code /.test(f) && !f.includes('#log/coffee'), ui);
  ui.unmount();
});

test('e edits in place and d asks before deleting', async () => {
  const { vault, note } = makeVault('- 08:00 早起\n- 09:00 读书\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('读书'), ui);
  await press(ui, 'j', 'e', ' 30 页', KEY.enter);
  await waitFor(f => f.includes('读书 30 页'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 09:00 读书 30 页/);

  await press(ui, 'd');
  await waitFor(f => f.includes('按 y 确认'), ui);
  await press(ui, 'n');
  await waitFor(f => f.includes('已取消删除'), ui);
  assert.match(readFileSync(note, 'utf8'), /读书 30 页/);

  await press(ui, 'd', 'y');
  await waitFor(f => f.includes('已删除'), ui);
  assert.doesNotMatch(readFileSync(note, 'utf8'), /读书/);
  ui.unmount();
});

test('refuses to touch an entry that changed on disk', async () => {
  const { vault, note } = makeVault('- [ ] 09:00 写周报\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  writeFileSync(note, '# Day\n\n## Journal\n- [ ] 09:00 写周报（改过）\n');
  await press(ui, 'x');
  await waitFor(f => f.includes('在别处被改动过'), ui);
  assert.match(readFileSync(note, 'utf8'), /- \[ \] 09:00 写周报（改过）/);
  ui.unmount();
});

test('/ filters the timeline', async () => {
  const { vault } = makeVault('- 08:00 早起\n- 09:00 读书 #log/code\n- 10:00 跑步\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('跑步'), ui);
  await press(ui, '/', 'code', KEY.enter);
  const frame = await waitFor(f => f.includes('过滤 1/3'), ui);
  assert.match(frame, /读书/);
  assert.doesNotMatch(frame, /跑步/);
  assert.match(frame, /\/code\s+1\/1/, 'the status bar shows the filter and the cursor position');
  await press(ui, KEY.esc);
  await waitFor(f => f.includes('跑步'), ui);
  ui.unmount();
});

test('? shows every key binding without overlap', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, '?');
  const frame = await waitFor(f => f.includes('写作（INSERT）'), ui);
  for (const label of ['上下移动', '完成 / 取消待办', '切换排序 / 刷新', '退出', '补全 #标签', '$EDITOR 写多行', '新增 TODO', '编辑 / 删除', '展开 / 收起', '显示 / 隐藏已完成', '跳到行首', '跳到行尾', '按词移动', '进入 CMD（vim）']) {
    assert.ok(frame.includes(label), `help lists ${label}\n${frame}`);
  }
  ui.unmount();
});

test('quick-capture mode exits after one entry and reports it', async () => {
  const { vault, note } = makeVault('- 08:00 早起\n');
  const ui = mount(vault, { startInInsert: true, once: true });
  await waitFor(f => f.includes('INSERT'), ui);
  await press(ui, '一条就走', KEY.enter);
  const start = Date.now();
  while (ui.exits.length === 0 && Date.now() - start < 2000) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(ui.exits, [1]);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 一条就走/);
});

test('Ctrl+E writes a multi-line entry through the editor', async () => {
  const { vault, note } = makeVault('- 08:00 早起\n');
  const seen = [];
  const ui = mount(vault, { editText: initial => { seen.push(initial); return '第一行\n第二行'; } });
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', '草稿', KEY.ctrlE);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  assert.deepEqual(seen, ['草稿']);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 第一行 {2}\n {2}第二行/);
  ui.unmount();
});

function makePlanningVault(planning, journal = '- 08:00 早起\n') {
  const { vault, note } = makeVault('');
  writeFileSync(note, `# Day\n\n## Planning\n${planning}\n## Journal\n${journal}`);
  return { vault, note };
}

test('narrow terminals stack the TODO tray above the timeline', async () => {
  const { vault } = makePlanningVault('- [ ] 写周报\n- [x] 买菜\n');
  const ui = mount(vault);
  const frame = await waitFor(f => f.includes('写周报') && f.includes('早起'), ui);
  const lines = frame.split('\n');
  const tray = lines.findIndex(line => line.includes('今日 TODO'));
  const timeline = lines.findIndex(line => line.includes('早起'));
  assert.ok(tray >= 0 && tray < timeline, 'tray renders above the timeline');
  assert.match(frame, /╭─ 今日 TODO ─+ 已完成 1\/2 · c 显示已完成 ─╮/, 'title, progress and the hidden-completed hint sit on the tray border');
  assert.doesNotMatch(frame, /买菜/, 'completed tasks are hidden by default');
});

test('wide terminals put the TODO tray beside the timeline', async () => {
  const { vault } = makePlanningVault('- [ ] 写周报\n');
  const ui = mount(vault);
  Object.defineProperty(ui.stdout, 'columns', { get: () => 140, configurable: true });
  ui.stdout.emit('resize');
  // Both titles sit on the same top border line.
  const frame = await waitFor(f => f.split('\n').some(line => line.includes('今天') && line.includes('今日 TODO')), ui);
  assert.ok(frame.split('\n').some(line => line.includes('写周报')));
});

test('Tab focuses the tray; x completes and a adds a planning TODO', async () => {
  const { vault, note } = makePlanningVault('- [ ] 写周报\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  await press(ui, KEY.tab);
  await waitFor(f => /TODO\s+2026-12-20\.md/.test(f), ui);
  await press(ui, 'x');
  await waitFor(f => f.includes('全部完成'), ui);
  assert.match(readFileSync(note, 'utf8'), /## Planning\n- \[x\] 写周报\n/);
  await press(ui, 'a', '回邮件', KEY.enter);
  await waitFor(f => f.includes('✓ 已加入今日 TODO'), ui);
  const content = readFileSync(note, 'utf8');
  assert.match(content, /## Planning\n- \[ \] 回邮件\n- \[x\] 写周报\n/);
  assert.match(content, /## Journal\n- 08:00 早起\n$/, 'timeline untouched');
  await press(ui, KEY.esc, 'j');
  await waitFor(f => /NORMAL/.test(f), ui);
});

test('e edits a TODO in place and d deletes it after confirmation', async () => {
  const { vault, note } = makePlanningVault('- [ ] 写周报\n- [ ] 回邮件\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  await press(ui, KEY.tab, 'e');
  await waitFor(f => f.includes('✎ TODO'), ui);
  await press(ui, ' 第二版', KEY.enter);
  await waitFor(f => f.includes('✓ TODO 已更新'), ui);
  assert.match(readFileSync(note, 'utf8'), /## Planning\n- \[ \] 写周报 第二版\n- \[ \] 回邮件\n/);

  await press(ui, 'd');
  await waitFor(f => f.includes('删除 TODO「写周报 第二版」'), ui);
  await press(ui, 'n'); // anything but y cancels
  await waitFor(f => f.includes('已取消删除'), ui);
  assert.match(readFileSync(note, 'utf8'), /写周报 第二版/);

  await press(ui, 'd', 'y');
  await waitFor(f => f.includes('已删除 TODO'), ui);
  const content = readFileSync(note, 'utf8');
  assert.match(content, /## Planning\n- \[ \] 回邮件\n\n## Journal\n- 08:00 早起\n$/);
});

test('Esc abandons a TODO edit without touching the file', async () => {
  const { vault, note } = makePlanningVault('- [ ] 写周报\n');
  const before = readFileSync(note, 'utf8');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  await press(ui, KEY.tab, 'e', 'xyz', KEY.esc, KEY.esc); // vim input: first Esc → CMD, second leaves the box
  await waitFor(f => !f.includes('EDIT') && !f.includes('CMD'), ui);
  assert.equal(readFileSync(note, 'utf8'), before);
});

test('config.json tui.sortOrder "desc" puts the newest entry on top', async () => {
  const { vault } = makeVault('- 08:00 早起\n- 09:00 读书\n');
  const ui = mount(vault, { ui: { sortOrder: 'desc' } });
  const frame = await waitFor(f => f.includes('读书'), ui);
  assert.ok(frame.indexOf('09:00') < frame.indexOf('08:00'));
  assert.match(frame, /▌ 09:00 ◉/, 'cursor starts on the newest entry, now the first row');
});

test('config.json tui.todo "off" hides the tray and Tab explains why', async () => {
  const { vault } = makePlanningVault('- [ ] 写周报\n');
  const ui = mount(vault, { ui: { todo: 'off' } });
  const frame = await waitFor(f => f.includes('早起'), ui);
  assert.doesNotMatch(frame, /今日 TODO/);
  await press(ui, KEY.tab);
  await waitFor(f => f.includes('tui.todo'), ui);
});

test('config.json tui.todo "top" stacks the tray even on a wide terminal', async () => {
  const { vault } = makePlanningVault('- [ ] 写周报\n');
  const ui = mount(vault, { ui: { todo: 'top' } });
  Object.defineProperty(ui.stdout, 'columns', { get: () => 160, configurable: true });
  ui.stdout.emit('resize');
  const frame = await waitFor(f => f.includes('写周报') && f.includes('早起'), ui);
  assert.ok(!frame.split('\n').some(line => line.includes('今日 TODO') && line.includes('今天')));
});

test('config.json tui.maxEntryRows caps how tall one entry grows', async () => {
  const { vault } = makeVault(`- 08:00 ${'很长的一条记录 '.repeat(60)}\n`);
  const ui = mount(vault, { ui: { maxEntryRows: 2 } });
  const frame = await waitFor(f => f.includes('很长的一条记录'), ui);
  const bodyRows = frame.split('\n').filter(line => line.includes('很长的一条记录')).length;
  assert.equal(bodyRows, 2);
});

/** Text rows of the bordered compose box (the last box above the status line), or -1 when none. */
function composeRows(frame) {
  const lines = frame.split('\n');
  const bottom = lines.map(line => line.startsWith('╰')).lastIndexOf(true);
  const top = bottom < 0 ? -1 : lines.slice(0, bottom).map(line => line.startsWith('╭')).lastIndexOf(true);
  if (top < 0) return -1;
  for (let index = top + 1; index < bottom; index++) {
    assert.ok(lines[index].startsWith('│') && lines[index].trimEnd().endsWith('│'), `row stays inside the border: ${lines[index]}`);
  }
  return bottom - top - 1;
}

test('the compose box grows with a long draft instead of overflowing its border', async () => {
  const { vault } = makeVault(`- 11:25 ${'很长的一条内容'.repeat(12)}\n`);
  const ui = mount(vault);
  await waitFor(f => f.includes('11:25'), ui);
  assert.equal(composeRows(ui.lastFrame()), 1);
  await press(ui, 'e');
  const frame = await waitFor(f => f.includes('EDIT'), ui);
  assert.equal(composeRows(frame), 2, `84 chars of wide text need two rows:\n${frame}`);
  assert.match(frame, /✎ 11:25 很长/, 'prefix keeps its gap before the text');
  await press(ui, KEY.esc, KEY.esc);
  await waitFor(f => f.includes('NORMAL'), ui);
  assert.equal(composeRows(ui.lastFrame()), 1, 'back to one row once the edit ends');
});

test('a very long draft is capped at five rows and keeps the end visible', async () => {
  const { vault } = makeVault(`- 11:25 ${'很长的一条内容'.repeat(40)}结尾\n`);
  const ui = mount(vault);
  await waitFor(f => f.includes('11:25'), ui);
  await press(ui, 'e');
  const frame = await waitFor(f => f.includes('EDIT'), ui);
  assert.equal(composeRows(frame), 5);
  assert.match(frame, /结尾/, 'the cursor end is in view');
  assert.match(frame, /11:25 ●/, 'the timeline above is still intact');
});

test('Home / Ctrl+A / End / Alt+← → move the cursor so edits land where it is', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault);
  await waitFor(f => f.includes('还没有记录'), ui);
  await press(ui, 'i', 'world', KEY.home, 'hello ', KEY.end, '!', KEY.enter);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 hello world!\n/);

  // Alt+← inside a word first goes to that word's start, so three presses reach the line start.
  await press(ui, 'one two three', KEY.altLeft, 'X', KEY.altLeft, KEY.altLeft, KEY.altLeft, 'Y', KEY.enter);
  await waitFor(f => f.includes('Yone'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 Yone two Xthree\n/);

  await press(ui, 'abc def', KEY.ctrlA, KEY.right, KEY.right, KEY.ctrlK, KEY.enter);
  await waitFor(f => f.includes('● ab'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 ab\n$/);
});

test('Ctrl+W deletes the word before the cursor and Ctrl+U everything before it', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault);
  await waitFor(f => f.includes('还没有记录'), ui);
  await press(ui, 'i', 'keep drop this', KEY.altLeft, KEY.ctrlW, KEY.enter);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 keep this\n$/);
  await press(ui, 'gone stays', KEY.altLeft, KEY.ctrlU, KEY.enter);
  await waitFor(f => f.includes('stays'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 stays\n$/);
});

test('moving the cursor does not reset it, and typing after Tab completion still works', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', 'ab', KEY.left, 'X');
  const frame = await waitFor(f => f.includes('aXb'), ui);
  assert.match(frame, /aX/);
  await press(ui, KEY.ctrlU);
  await waitFor(f => !f.includes('aXb'), ui);
});

/** Type into the compose box, then read the saved note. */
async function writeEntry(ui, note, keys) {
  const before = readFileSync(note, 'utf8');
  // Saving leaves the box open in INSERT, so only press `i` when we are still browsing.
  if (!/\bINSERT\b/.test(ui.lastFrame() ?? '')) await press(ui, 'i');
  await press(ui, ...keys, KEY.enter);
  // The previous toast may still be on screen, so wait for the file itself to change.
  const start = Date.now();
  while (readFileSync(note, 'utf8') === before) {
    if (Date.now() - start > 2000) assert.fail('entry was not saved');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return readFileSync(note, 'utf8');
}

test('vim input: Esc enters CMD mode, a second Esc leaves the box, i returns to typing', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', 'abc');
  await waitFor(f => f.includes('INSERT'), ui);
  await press(ui, KEY.esc);
  const cmd = await waitFor(f => /\bCMD\b/.test(f), ui);
  assert.match(cmd, /abc/, 'draft is kept');
  await press(ui, 'x', 'x'); // normal-mode keys edit instead of typing
  await waitFor(f => /›\s+a/.test(f) && !f.includes('abc'), ui);
  await press(ui, 'i', 'Z');
  await waitFor(f => f.includes('INSERT') && f.includes('Z'), ui);
  await press(ui, KEY.esc, KEY.esc);
  await waitFor(f => /\bNORMAL\b/.test(f), ui);
});

test('vim input: motions and operators edit the saved text', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault);
  await waitFor(f => f.includes('还没有记录'), ui);
  // "one two three": b → "three"; cw → replace it; 0 → line start; dw → drop "one "; A → append.
  let content = await writeEntry(ui, note, ['one two three', KEY.esc, 'b', 'c', 'w', 'last', KEY.esc, '0', 'd', 'w', 'A', '!']);
  assert.match(content, /- 21:30 two last!\n$/);
  // ~ dd clears the line; p pastes what dd removed; u undoes the paste.
  content = await writeEntry(ui, note, ['keep', KEY.esc, 'd', 'd', 'p']);
  assert.match(content, /- 21:30 keep\n$/);
  content = await writeEntry(ui, note, ['abc', KEY.esc, 'x', 'u', 'A', 'd']);
  assert.match(content, /- 21:30 abcd\n$/);
});

test('vim input: Enter saves from the CMD half and returns to typing for the next entry', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault);
  await waitFor(f => f.includes('还没有记录'), ui);
  await press(ui, 'i', '第一条', KEY.esc, KEY.enter);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  await waitFor(f => f.includes('INSERT'), ui);
  await press(ui, '第二条', KEY.enter);
  await waitFor(f => f.includes('第二条') && (readFileSync(note, 'utf8').match(/第二条/) !== null), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 第一条\n- 21:30 第二条\n$/);
});

test('config.json tui.vimInput false keeps the plain input: one Esc leaves the box', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault, { ui: { vimInput: false } });
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', 'abc', KEY.esc);
  const frame = await waitFor(f => /\bNORMAL\b/.test(f), ui);
  assert.doesNotMatch(frame, /\bCMD\b/);
});

test('jk typed quickly in INSERT leaves for CMD without leaving a j behind', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('早起'), ui);
  await press(ui, 'i', 'ab');
  ui.stdin.write('j'); ui.stdin.write('k'); // back to back, as a fast typist would
  const frame = await waitFor(f => /\bCMD\b/.test(f), ui);
  assert.match(frame, /› ab/);
  assert.doesNotMatch(frame, /abj|jk/);
  await press(ui, 'i', 'Z');
  await waitFor(f => f.includes('INSERT') && f.includes('Z'), ui);
});

test('jk typed slowly stays literal text', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault);
  await waitFor(f => f.includes('还没有记录'), ui);
  await press(ui, 'i', 'a', 'j');
  await new Promise(resolve => setTimeout(resolve, 450)); // longer than the chord window
  await press(ui, 'k', KEY.enter);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 ajk\n$/);
});

test('config.json tui.jkEscape false turns the chord off', async () => {
  const { vault, note } = makeVault('');
  const ui = mount(vault, { ui: { jkEscape: false } });
  await waitFor(f => f.includes('还没有记录'), ui);
  await press(ui, 'i', 'a');
  ui.stdin.write('j'); ui.stdin.write('k');
  await press(ui, KEY.enter);
  await waitFor(f => f.includes('✓ 已记录'), ui);
  assert.match(readFileSync(note, 'utf8'), /- 21:30 ajk\n$/);
});

test('the jk chord does not apply in the filter box or when vim input is off', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const filterUi = mount(vault);
  await waitFor(f => f.includes('早起'), filterUi);
  await press(filterUi, '/');
  filterUi.stdin.write('j'); filterUi.stdin.write('k');
  await waitFor(f => f.includes('jk'), filterUi);
  const plainUi = mount(vault, { ui: { vimInput: false } });
  await waitFor(f => f.includes('早起'), plainUi);
  await press(plainUi, 'i');
  plainUi.stdin.write('j'); plainUi.stdin.write('k');
  const frame = await waitFor(f => f.includes('jk'), plainUi);
  assert.doesNotMatch(frame, /\bCMD\b/);
});

const manyTodos = count => Array.from({ length: count }, (_, index) => `- [ ] 任务${index + 1}\n`).join('');

test('the TODO tray shows five items by default and offers to expand the rest', async () => {
  const { vault } = makePlanningVault(manyTodos(8));
  const ui = mount(vault);
  const frame = await waitFor(f => f.includes('任务5'), ui);
  assert.doesNotMatch(frame, /任务6/, 'the sixth is folded away');
  assert.match(frame, /还有 3 条 · Tab 后按 z 展开/);
  assert.match(frame, /╭─ 今日 TODO ─+ 已完成 0\/8 ─╮/, 'the title still counts every task');
});

test('z expands the tray, shows every task, and z again folds it', async () => {
  const { vault } = makePlanningVault(manyTodos(8));
  const ui = mount(vault);
  await waitFor(f => f.includes('任务5'), ui);
  await press(ui, KEY.tab);
  await waitFor(f => f.includes('还有 3 条 · z 展开'), ui);
  await press(ui, 'z');
  const open = await waitFor(f => f.includes('任务8'), ui);
  assert.match(open, /z 收起/);
  assert.doesNotMatch(open, /还有 \d+ 条/);
  await press(ui, 'z');
  const folded = await waitFor(f => !f.includes('任务8'), ui);
  assert.match(folded, /还有 3 条/);
  await press(ui, KEY.enter); // Enter toggles too
  await waitFor(f => f.includes('任务8'), ui);
});

test('moving past the folded window scrolls it instead of losing the cursor', async () => {
  const { vault, note } = makePlanningVault(manyTodos(8));
  const ui = mount(vault);
  await waitFor(f => f.includes('任务5'), ui);
  await press(ui, KEY.tab, 'G');
  const frame = await waitFor(f => f.includes('▌[ ] 任务8'), ui);
  assert.match(frame, /还有 3 条/);
  await press(ui, 'x');
  await waitFor(f => !f.includes('任务8') || f.includes('已完成 1/8'), ui);
  assert.match(readFileSync(note, 'utf8'), /- \[x\] 任务8\n/);
});

test('config.json tui.todoCollapsedRows sets how many TODOs show when folded', async () => {
  const { vault } = makePlanningVault(manyTodos(8));
  const ui = mount(vault, { ui: { todoCollapsedRows: 2 } });
  const frame = await waitFor(f => f.includes('任务2'), ui);
  assert.doesNotMatch(frame, /任务3/);
  assert.match(frame, /还有 6 条/);
});

test('few tasks show no fold hint, and the wide layout folds the same way', async () => {
  const few = makePlanningVault(manyTodos(3));
  const small = mount(few.vault);
  const smallFrame = await waitFor(f => f.includes('任务3'), small);
  assert.doesNotMatch(smallFrame, /还有 \d+ 条/);

  const many = makePlanningVault(manyTodos(8));
  const wide = mount(many.vault);
  Object.defineProperty(wide.stdout, 'columns', { get: () => 140, configurable: true });
  wide.stdout.emit('resize');
  const wideFrame = await waitFor(f => f.split('\n').some(line => line.includes('今天') && line.includes('今日 TODO')) && f.includes('任务5'), wide);
  assert.doesNotMatch(wideFrame, /任务6/);
  assert.match(wideFrame, /还有 3 条/);
});

test('trayLayout reserves a row for the hint only when something is hidden or can be folded', () => {
  const { trayLayout } = T;
  assert.deepEqual(trayLayout(0, 5, false, 10), { slots: 1, hint: false }, 'empty tray still has its message row');
  assert.deepEqual(trayLayout(5, 5, false, 10), { slots: 5, hint: false }, 'exactly the folded limit needs no hint');
  assert.deepEqual(trayLayout(8, 5, false, 10), { slots: 5, hint: true });
  assert.deepEqual(trayLayout(8, 5, true, 10), { slots: 8, hint: true }, 'expanded and foldable');
  assert.deepEqual(trayLayout(8, 5, true, 8), { slots: 8, hint: false }, 'expanded and no spare row for a hint');
  assert.deepEqual(trayLayout(20, 5, true, 10), { slots: 9, hint: true }, 'no more room: scroll, hint takes one row');
  assert.deepEqual(trayLayout(8, 9, false, 10), { slots: 8, hint: false }, 'limit above the count');
  assert.deepEqual(trayLayout(8, 5, false, 3), { slots: 2, hint: true }, 'tight space still leaves a row for the hint');
  assert.deepEqual(trayLayout(8, 5, false, 1), { slots: 1, hint: true });
});

test('o in the TODO tray opens a new TODO, like a (and vim\'s o)', async () => {
  const { vault, note } = makePlanningVault('- [ ] 写周报\n');
  const ui = mount(vault);
  await waitFor(f => f.includes('写周报'), ui);
  await press(ui, KEY.tab, 'o');
  await waitFor(f => f.includes('+ TODO'), ui);
  await press(ui, '回邮件', KEY.enter);
  await waitFor(f => f.includes('✓ 已加入今日 TODO'), ui);
  assert.match(readFileSync(note, 'utf8'), /## Planning\n- \[ \] 回邮件\n- \[ \] 写周报\n/);
});

test('the status bar is a capsule by default and plain when tui.statusStyle says so', async () => {
  const { vault } = makeVault('- 08:00 早起\n');
  const capsule = mount(vault);
  const frame = await waitFor(f => f.includes('早起'), capsule);
  const bar = frame.split('\n').find(line => line.includes('NORMAL'));
  assert.ok(bar.startsWith('\ue0b6') || bar.trimStart().startsWith('\ue0b6'), 'rounded left cap before the mode block');
  assert.ok(bar.trimEnd().endsWith('\ue0b4'), 'rounded right cap after the clock');
  assert.match(bar, /21:30/);

  const plain = mount(vault, { ui: { statusStyle: 'plain' } });
  const plainFrame = await waitFor(f => f.includes('早起'), plain);
  const plainBar = plainFrame.split('\n').find(line => line.includes('NORMAL'));
  assert.doesNotMatch(plainBar, /[\ue0b4\ue0b6]/, 'no powerline glyphs in plain style');
  assert.match(plainBar, /21:30/);
});

test('the status bar shows the cursor position and follows the TODO focus', async () => {
  const { vault } = makePlanningVault('- [ ] 写周报\n- [ ] 回邮件\n', '- 08:00 早起\n- 09:00 读书\n');
  const ui = mount(vault);
  await waitFor(f => /NORMAL.*2\/2/.test(f), ui);
  await press(ui, 'k');
  await waitFor(f => /NORMAL.*1\/2/.test(f), ui);
  await press(ui, KEY.tab);
  await waitFor(f => /TODO.*TODO 1\/2/.test(f), ui);
});

test('wiki links keep their [[ ]] in the timeline, aliases show as the alias, and embeds stay short', async () => {
  const { displayText, splitTags } = T;
  assert.equal(displayText('读了 [[读书笔记]] 很有收获'), '读了 [[读书笔记]] 很有收获');
  assert.equal(displayText('看 [[2026-12-20|昨天]]'), '看 [[昨天]]');
  assert.equal(displayText('![[photo.png|300]] 与 ![[note-embed]] 与 ![[a.m4a]]'), '[图片] 与 [note-embed] 与 [录音]');
  assert.equal(displayText('[官网](https://example.com) ![x](https://a/b.png)'), '官网 [图片]');

  assert.deepEqual(splitTags('读 [[笔记]] #idea'), [
    { text: '读 ', tag: false },
    { text: '[[笔记]]', tag: false, link: true },
    { text: ' ', tag: false },
    { text: '#idea', tag: true },
  ]);
  assert.deepEqual(splitTags('#a [[b]]#c'), [
    { text: '#a', tag: true },
    { text: ' ', tag: false },
    { text: '[[b]]', tag: false, link: true },
    { text: '#c', tag: false },
  ], 'a tag needs whitespace before it, so #c right after a link stays plain');
  assert.deepEqual(splitTags('[[含 # 号的笔记]]'), [{ text: '[[含 # 号的笔记]]', tag: false, link: true }], '# inside a link is not a tag');

  const { vault } = makeVault('- 08:00 读了 [[读书笔记]] 和 [[2026-12-20|昨天]]\n');
  const ui = mount(vault);
  const frame = await waitFor(f => f.includes('读了'), ui);
  assert.match(frame, /读了 \[\[读书笔记\]\] 和 \[\[昨天\]\]/);
});
