import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/stats-charts.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-obsidian',
    setup(build) {
      build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'host' }));
      build.onLoad({ filter: /.*/, namespace: 'host' }, () => ({ contents: 'export const moment = () => {}; export const setIcon = () => {};', loader: 'js' }));
    },
  }],
});
const { entryChange, entriesPerDay, monthlyEntryCounts } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

test('change against the previous period is a whole percent, or a raw diff from zero', () => {
  assert.deepEqual(entryChange(13, 21), { diff: -8, percent: -38 });
  assert.deepEqual(entryChange(52, 52), { diff: 0, percent: 0 });
  assert.deepEqual(entryChange(5, 0), { diff: 5, percent: null });
  assert.deepEqual(entryChange(0, 0), { diff: 0, percent: null });
});

test('entries per writing day keeps one decimal', () => {
  assert.equal(entriesPerDay({ totalEntries: 1358, writingDays: 335 }), 4.1);
  assert.equal(entriesPerDay({ totalEntries: 0, writingDays: 0 }), 0);
});

test('monthly counts cover one year only', () => {
  const map = new Map([
    ['2026-01-02', { entryCount: 3 }], ['2026-01-30', { entryCount: 2 }],
    ['2026-12-31', { entryCount: 4 }], ['2025-12-31', { entryCount: 9 }], ['2027-01-01', { entryCount: 9 }],
  ]);
  const counts = monthlyEntryCounts(map, 2026);
  assert.equal(counts.length, 12);
  assert.equal(counts[0], 5);
  assert.equal(counts[11], 4);
  assert.equal(counts.reduce((a, b) => a + b, 0), 9);
});
