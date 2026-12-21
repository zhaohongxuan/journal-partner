/** Pure cursor-editing logic (src/cli/tui/line-edit.ts). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outfile = path.join(tmpdir(), `jp-line-edit-test-${process.pid}.mjs`);
let L;
before(async () => {
  await build({ entryPoints: [path.join(root, 'src/cli/tui/line-edit.ts')], bundle: true, format: 'esm', platform: 'node', outfile, logLevel: 'silent' });
  L = await import(pathToFileURL(outfile).href);
});
after(() => rmSync(outfile, { force: true }));

const at = (value, cursor = value.length) => ({ value, cursor });
const press = (state, input, key = {}) => L.applyKey(state, input, key);

test('typing inserts at the cursor and advances it', () => {
  assert.deepEqual(press(at('ac', 1), 'b'), at('abc', 2));
  assert.deepEqual(press(at('', 0), '粘贴的一段'), at('粘贴的一段'));
});

test('Home / End / Ctrl+A jump to the ends', () => {
  assert.equal(press(at('hello'), '', { home: true }).cursor, 0);
  assert.equal(press(at('hello', 0), '', { end: true }).cursor, 5);
  assert.equal(press(at('hello'), 'a', { ctrl: true }).cursor, 0);
});

test('arrows move by character, Alt/Ctrl+arrows by word', () => {
  assert.equal(press(at('one two'), '', { leftArrow: true }).cursor, 6);
  assert.equal(press(at('one two', 3), '', { rightArrow: true }).cursor, 4);
  assert.equal(press(at('one two'), 'b', { meta: true }).cursor, 4);
  assert.equal(press(at('one two', 4), 'b', { meta: true }).cursor, 0);
  assert.equal(press(at('one two', 0), 'f', { meta: true }).cursor, 3);
  assert.equal(press(at('one two', 3), '', { rightArrow: true, ctrl: true }).cursor, 7);
  assert.equal(press(at('one two'), '', { leftArrow: true, ctrl: true }).cursor, 4);
});

test('word movement splits Chinese text into words and treats #tags as words', () => {
  const state = at('今天天气很好', 6);
  const left = press(state, 'b', { meta: true });
  assert.ok(left.cursor > 0 && left.cursor < 6, `jumps part way, not to the start: ${left.cursor}`);
  assert.equal(press(at('see #idea now'), 'b', { meta: true }).cursor, 10);
  assert.equal(press(at('see #idea now', 4), 'f', { meta: true }).cursor, 5 + 4 + 1 - 1 + 1 - 1, 'end of "idea"');
});

test('emoji and combined characters move and delete as one unit', () => {
  const family = '👨‍👩‍👧';
  assert.equal(press(at(`a${family}b`, 1 + family.length), '', { leftArrow: true }).cursor, 1);
  assert.deepEqual(press(at(`a${family}b`, 1 + family.length), '', { backspace: true }), at('ab', 1));
  assert.deepEqual(press(at(`a${family}b`, 1), 'd', { ctrl: true }), at('ab', 1));
});

test('Backspace and DEL erase left of the cursor; Ctrl+D erases right', () => {
  assert.deepEqual(press(at('abc', 2), '', { backspace: true }), at('ac', 1));
  assert.deepEqual(press(at('abc', 2), '', { delete: true }), at('ac', 1));
  assert.deepEqual(press(at('abc', 0), '', { backspace: true }), at('abc', 0));
  assert.deepEqual(press(at('abc', 1), 'd', { ctrl: true }), at('ac', 1));
  assert.deepEqual(press(at('abc'), 'd', { ctrl: true }), at('abc'));
});

test('Ctrl+W / Ctrl+U / Ctrl+K delete relative to the cursor', () => {
  assert.deepEqual(press(at('keep drop this', 9), 'w', { ctrl: true }), at('keep  this', 5), 'the space after the cursor stays');
  assert.deepEqual(press(at('keep drop  '), 'w', { ctrl: true }), at('keep ', 5));
  assert.deepEqual(press(at('abc def', 4), 'u', { ctrl: true }), at('def', 0));
  assert.deepEqual(press(at('abc def', 3), 'k', { ctrl: true }), at('abc', 3));
  assert.deepEqual(press(at('abc def'), 'u', { ctrl: true }), at('', 0), 'at the end Ctrl+U clears everything, as before');
  assert.deepEqual(press(at('abc def', 4), '', { backspace: true, meta: true }), at('def', 0), 'Alt+Backspace deletes a word');
});

test('keys the app owns are not editing keys', () => {
  for (const key of [{ return: true }, { escape: true }, { tab: true }, { upArrow: true }, { downArrow: true }]) {
    assert.equal(press(at('x'), '', key), null);
  }
  assert.equal(press(at('x'), 'e', { ctrl: true }), null, 'Ctrl+E stays "open $EDITOR"');
  assert.equal(press(at('x'), 't', { ctrl: true }), null);
  assert.equal(press(at('x'), 'c', { ctrl: true }), null);
  assert.equal(press(at('x'), 'z', { meta: true }), null);
});

test('an out-of-range cursor is clamped instead of corrupting the text', () => {
  assert.deepEqual(press(at('ab', 99), 'c'), at('abc', 3));
});

// ── vim normal mode ─────────────────────────────────────────────────────────

/** Run a string of normal-mode keys; returns the final session. */
function vim(value, cursor, keys, register = '') {
  let session = { state: { value, cursor }, pending: '', register };
  const history = [];
  for (const key of [...keys]) {
    const out = L.vimKey(session, key, {});
    assert.ok(out, `key ${key} is handled`);
    if (out.undo) {
      const previous = history.pop();
      session = { ...out, state: previous ? L.clampNormal(previous) : session.state };
    } else {
      if (out.checkpoint) history.push(session.state);
      session = out;
    }
  }
  return session;
}

test('vim: h l 0 ^ $ move and never rest past the last character', () => {
  assert.equal(vim('hello', 0, 'l').state.cursor, 1);
  assert.equal(vim('hello', 4, 'l').state.cursor, 4);
  assert.equal(vim('hello', 0, 'h').state.cursor, 0);
  assert.equal(vim('  hello', 5, '0').state.cursor, 0);
  assert.equal(vim('  hello', 5, '^').state.cursor, 2);
  assert.equal(vim('hello', 0, '$').state.cursor, 4);
  assert.equal(vim('', 0, '$l').state.cursor, 0);
});

test('vim: w b e jump between words', () => {
  assert.equal(vim('one two three', 0, 'w').state.cursor, 4);
  assert.equal(vim('one two three', 0, 'ww').state.cursor, 8);
  assert.equal(vim('one two three', 0, 'www').state.cursor, 12, 'w at the last word stops on the last char');
  assert.equal(vim('one two three', 12, 'b').state.cursor, 8);
  assert.equal(vim('one two three', 8, 'b').state.cursor, 4);
  assert.equal(vim('one two three', 0, 'e').state.cursor, 2);
  assert.equal(vim('one two three', 2, 'e').state.cursor, 6);
});

test('vim: x X D delete into the register', () => {
  const x = vim('abc', 1, 'x');
  assert.deepEqual([x.state.value, x.state.cursor, x.register], ['ac', 1, 'b']);
  const last = vim('abc', 2, 'x');
  assert.deepEqual([last.state.value, last.state.cursor], ['ab', 1], 'deleting the last char pulls the cursor back');
  assert.equal(vim('abc', 2, 'X').state.value, 'ac');
  const d = vim('abc def', 4, 'D');
  assert.deepEqual([d.state.value, d.state.cursor, d.register], ['abc ', 3, 'def']);
});

test('vim: operators combine with motions', () => {
  assert.equal(vim('one two three', 0, 'dw').state.value, 'two three');
  assert.equal(vim('one two three', 4, 'de').state.value, 'one  three');
  assert.equal(vim('one two three', 8, 'db').state.value, 'one three');
  assert.equal(vim('one two three', 4, 'd$').state.value, 'one ');
  assert.equal(vim('one two three', 4, 'd0').state.value, 'two three');
  assert.equal(vim('one two three', 4, 'dd').state.value, '');
  assert.equal(vim('abc', 1, 'dl').state.value, 'ac');
  assert.equal(vim('abc', 1, 'dh').state.value, 'bc');
});

test('vim: c operators leave the cursor in insert mode; cw acts like ce', () => {
  const cw = vim('one two', 0, 'cw');
  assert.deepEqual([cw.state.value, cw.state.cursor, cw.mode], [' two', 0, 'insert']);
  assert.equal(vim('one two', 0, 'cc').state.value, '');
  const C = vim('one two', 4, 'C');
  assert.deepEqual([C.state.value, C.mode], ['one ', 'insert']);
  const s = vim('abc', 1, 's');
  assert.deepEqual([s.state.value, s.mode], ['ac', 'insert']);
  assert.equal(vim('abc', 1, 'S').state.value, '');
});

test('vim: i a I A choose where typing resumes', () => {
  assert.deepEqual([vim('abc', 1, 'i').state.cursor, vim('abc', 1, 'i').mode], [1, 'insert']);
  assert.equal(vim('abc', 1, 'a').state.cursor, 2);
  assert.equal(vim('abc', 2, 'a').state.cursor, 3, 'a on the last char appends');
  assert.equal(vim('  abc', 4, 'I').state.cursor, 2);
  assert.equal(vim('abc', 0, 'A').state.cursor, 3);
});

test('vim: y p P use the unnamed register', () => {
  assert.equal(vim('one two', 0, 'yw').register, 'one ');
  assert.equal(vim('one two', 0, 'yyP').state.value, 'one twoone two');
  const after = vim('ab', 0, 'xp');
  assert.deepEqual([after.state.value, after.state.cursor], ['ba', 1]);
  assert.equal(vim('ab', 1, 'xP').state.value, 'ba', 'x pulls the cursor back to 0, so P inserts in front of "a" (same as vim)');
  assert.equal(vim('abc', 0, 'p').state.value, 'abc', 'empty register does nothing');
  assert.equal(vim('one two', 0, 'ywwp').state.value, 'one tone wo', 'yank does not change the text');
});

test('vim: r replaces the character under the cursor', () => {
  assert.equal(vim('cat', 0, 'rb').state.value, 'bat');
  assert.equal(vim('cat', 1, 'r好').state.value, 'c好t');
  assert.equal(vim('', 0, 'rx').state.value, '');
});

test('vim: u walks back through checkpoints', () => {
  assert.equal(vim('abc', 0, 'xu').state.value, 'abc');
  assert.equal(vim('abc def', 0, 'dwxuu').state.value, 'abc def');
  assert.equal(vim('abc', 0, 'u').state.value, 'abc', 'nothing to undo');
});

test('vim: an unknown key or a bad operator target is swallowed instead of typed', () => {
  assert.equal(vim('abc', 1, 'q').state.value, 'abc');
  assert.equal(vim('abc', 1, 'dz').state.value, 'abc');
  assert.equal(vim('abc', 1, 'dz').pending, '', 'the pending operator is cancelled');
  assert.equal(L.vimKey({ state: at('abc', 1), pending: '', register: '' }, 'abc', {}).state.value, 'abc', 'a paste is ignored');
});

test('vim: keys the app owns are left alone; arrows and Ctrl keys still edit', () => {
  const session = { state: at('abc def', 3), pending: '', register: '' };
  for (const key of [{ return: true }, { escape: true }, { tab: true }, { upArrow: true }]) assert.equal(L.vimKey(session, '', key), null);
  assert.equal(L.vimKey(session, 'e', { ctrl: true }), null);
  assert.equal(L.vimKey(session, '', { leftArrow: true }).state.cursor, 2);
  assert.equal(L.vimKey(session, 'k', { ctrl: true }).state.value, 'abc');
  assert.equal(L.vimKey({ state: at('abc', 1), pending: '', register: '' }, '', { end: true }).state.cursor, 2, 'End stops on the last character');
});

test('vim: entering normal mode steps the cursor back and clamps it', () => {
  assert.equal(L.enterNormal(at('abc')).cursor, 2);
  assert.equal(L.enterNormal(at('abc', 1)).cursor, 0);
  assert.equal(L.enterNormal(at('', 0)).cursor, 0);
});

// ── jk escape ───────────────────────────────────────────────────────────────

test('jk: a quick k right after j removes the j and asks to leave insert mode', () => {
  const before = at('ab', 2);
  const afterJ = press(before, 'j');
  const mark = L.jkMark(before, afterJ, 'j', {}, 1000);
  assert.deepEqual(mark, { cursor: 3, at: 1000 });
  assert.deepEqual(L.jkEscape(afterJ, mark, 1100, 'k', {}), at('ab', 2));
  assert.deepEqual(L.jkEscape(afterJ, mark, 1000 + L.JK_TIMEOUT_MS, 'k', {}), at('ab', 2), 'the limit itself still counts');
});

test('jk: typed slowly, or after anything else, the k is ordinary text', () => {
  const afterJ = at('abj', 3);
  const mark = { cursor: 3, at: 1000 };
  assert.equal(L.jkEscape(afterJ, mark, 1000 + L.JK_TIMEOUT_MS + 1, 'k', {}), null, 'too slow');
  assert.equal(L.jkEscape(afterJ, null, 1100, 'k', {}), null, 'no j before it');
  assert.equal(L.jkEscape(at('abj', 2), mark, 1100, 'k', {}), null, 'cursor moved away');
  assert.equal(L.jkEscape(at('abx', 3), mark, 1100, 'k', {}), null, 'the char before the cursor is no longer j');
  assert.equal(L.jkEscape(afterJ, mark, 1100, 'x', {}), null, 'only k completes the chord');
  assert.equal(L.jkEscape(afterJ, mark, 1100, 'k', { ctrl: true }), null, 'Ctrl+K is not k');
});

test('jk: only a plain typed j sets the mark', () => {
  const before = at('ab', 2);
  assert.equal(L.jkMark(before, press(before, 'x'), 'x', {}, 0), null);
  assert.equal(L.jkMark(before, press(before, 'j'), 'j', { ctrl: true }, 0), null);
  assert.equal(L.jkMark(before, before, 'j', {}, 0), null, 'nothing was inserted');
  assert.equal(L.jkMark(before, press(before, 'jj'), 'jj', {}, 0), null, 'a paste is not a keystroke');
});
