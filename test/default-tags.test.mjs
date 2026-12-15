/** Default-tag bookkeeping: orphan detection, rename and delete sync. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const outfile = path.join(tmpdir(), `jp-default-tags-test-${process.pid}.mjs`);
await build({
  entryPoints: [new URL('../src/default-tags.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
  logLevel: 'silent',
});
const D = await import(pathToFileURL(outfile).href);

test('tokens gain the leading # and blanks collapse to empty', () => {
  assert.equal(D.toTagToken('log/thinking'), '#log/thinking');
  assert.equal(D.toTagToken('  #log/thinking '), '#log/thinking');
  assert.equal(D.toTagToken(''), '');
  assert.equal(D.toTagToken('   '), '');
  assert.equal(D.toTagToken(undefined), '');
});

test('a default tag whose preset was renamed is reported as an orphan', () => {
  const presets = ['#idea', '#thinking', '#reflection'];
  const defaults = ['#log/thinking', '#reflection'];
  assert.deepEqual(D.findOrphanDefaultTags(presets, defaults), ['#log/thinking']);
});

test('orphans are de-duplicated and ignore blank defaults', () => {
  assert.deepEqual(
    D.findOrphanDefaultTags([], ['#log/thinking', 'log/thinking', '', '  ']),
    ['#log/thinking'],
  );
  assert.deepEqual(D.findOrphanDefaultTags(['#a'], ['#a', 'a']), []);
});

test('renaming a preset carries its default along', () => {
  const defaults = ['#log/thinking', '#reflection'];
  assert.equal(D.renameDefaultTag(defaults, '#log/thinking', '#thinking'), true);
  assert.deepEqual(defaults, ['#thinking', '#reflection']);
});

test('renaming matches the stored token with or without #', () => {
  const defaults = ['log/thinking'];
  assert.equal(D.renameDefaultTag(defaults, 'log/thinking', 'thinking'), true);
  assert.deepEqual(defaults, ['#thinking']);
});

test('renaming onto an existing default or to blank drops the entry', () => {
  const onto = ['#a', '#b'];
  assert.equal(D.renameDefaultTag(onto, '#a', '#b'), true);
  assert.deepEqual(onto, ['#b']);

  const toBlank = ['#a', '#b'];
  assert.equal(D.renameDefaultTag(toBlank, '#a', '   '), true);
  assert.deepEqual(toBlank, ['#b']);
});

test('renaming a tag that is not a default changes nothing', () => {
  const defaults = ['#a'];
  assert.equal(D.renameDefaultTag(defaults, '#zzz', '#b'), false);
  assert.deepEqual(defaults, ['#a']);
});

test('removing a default tolerates both stored forms and reports change', () => {
  const defaults = ['#log/thinking', 'reflection', '#reflection'];
  assert.equal(D.removeDefaultTag(defaults, 'reflection'), true);
  assert.deepEqual(defaults, ['#log/thinking']);
  assert.equal(D.removeDefaultTag(defaults, '#reflection'), false);
  assert.equal(D.removeDefaultTag(defaults, ''), false);
});
