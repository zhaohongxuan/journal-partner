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
        "export { App } from './src/cli/tui/app';",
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
const KEY = { down: '\u001B[B', enter: '\r', esc: '\u001B', tab: '\t', ctrlT: '\u0014', ctrlE: '\u0005' };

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
  assert.match(frame, /Journal Partner\s+2026-12-20 周日 · 今天/);
  assert.match(frame, /08:00 早起/);
  assert.match(frame, /\[ \] 写周报 #log\/code/);
  assert.match(frame, /NORMAL\s+2026-12-20\.md · 2 条 · 待办 1\/1/);
  assert.match(frame, /i 写 · t 待办/);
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
  const frame = await waitFor(f => f.includes('过滤“code” 1'), ui);
  assert.match(frame, /读书/);
  assert.doesNotMatch(frame, /跑步/);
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
  for (const label of ['上下移动', '完成 / 取消完成待办', '切换排序 / 刷新', '退出', '补全 #标签', '用 $EDITOR 写多行']) {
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
