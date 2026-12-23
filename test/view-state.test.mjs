import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/view-state.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
});
const { parseViewState } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

const daily = { tab: 'capture', mode: 'daily', tag: null, date: null, filter: 'all' };

test('a leaf opened without saved state has nothing to restore', () => {
  for (const raw of [undefined, null, 'tag', 42, {}, { file: 'x.md' }]) {
    assert.equal(parseViewState(raw), null);
  }
});

test('tag, date, favorites and cards modes round-trip', () => {
  assert.deepEqual(parseViewState({ tab: 'capture', mode: 'tag', tag: 'log/reading', date: null, filter: 'task' }),
    { ...daily, mode: 'tag', tag: 'log/reading', filter: 'task' });
  assert.deepEqual(parseViewState({ tab: 'capture', mode: 'date', tag: null, date: '2026-12-12', filter: 'memo' }),
    { ...daily, mode: 'date', date: '2026-12-12', filter: 'memo' });
  assert.deepEqual(parseViewState({ tab: 'stats', mode: 'favorites', filter: 'all' }),
    { ...daily, tab: 'stats', mode: 'favorites' });
  assert.deepEqual(parseViewState({ tab: 'capture', mode: 'cards', filter: 'all' }),
    { ...daily, mode: 'cards' });
});

test('a leading # on a saved tag is dropped', () => {
  assert.equal(parseViewState({ mode: 'tag', tag: ' #工作 ' }).tag, '工作');
});

test('unusable values fall back to the daily stream', () => {
  for (const raw of [
    { mode: 'tag' }, { mode: 'tag', tag: '' }, { mode: 'tag', tag: 7 },
    { mode: 'date', date: '12/12/2026' }, { mode: 'date' },
    { mode: 'search' }, { mode: 'review' }, { tab: 'settings', filter: 'done' },
  ]) {
    assert.deepEqual(parseViewState(raw), daily, JSON.stringify(raw));
  }
});

test('a filter value that belongs to another mode is not carried along', () => {
  assert.deepEqual(parseViewState({ mode: 'date', date: '2026-12-12', tag: '工作' }),
    { ...daily, mode: 'date', date: '2026-12-12' });
  assert.deepEqual(parseViewState({ mode: 'daily', tag: '工作', date: '2026-12-12' }), daily);
});
