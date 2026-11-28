import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/stats.ts', import.meta.url))],
  bundle: true,
  format: 'esm',
  write: false,
});
const { computeYearStats, summarizeStatsPeriod } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

function cachedYear(year, sections) {
  return computeYearStats(year, Object.entries(sections).map(([key, sectionText]) => ({ key, sectionText })), '\\d{2}:\\d{2}');
}

test('includes both year-boundary dates and retains cached empty notes', () => {
  const before = cachedYear(1999, { '1999-12-30': 'outside', '1999-12-31': '- hello\n- ![[clip.mp3]]' });
  const after = cachedYear(2000, { '2000-01-01': 'new year', '2000-01-02': '', '2000-01-03': 'outside' });
  const summary = summarizeStatsPeriod([after, before], '1999-12-31', '2000-01-02');
  assert.deepEqual(summary, {
    totalEntries: 3, totalWords: 3, totalAudios: 1, writingDays: 2, longestStreak: 2,
    dailyMap: new Map([
      ['1999-12-31', before.dailyMap.get('1999-12-31')],
      ['2000-01-01', after.dailyMap.get('2000-01-01')],
      ['2000-01-02', after.dailyMap.get('2000-01-02')],
    ]),
  });
});

test('handles old leap dates, gaps, and a range with no cached days', () => {
  const year = cachedYear(1896, { '1896-02-29': 'a', '1896-03-01': 'b', '1896-03-03': 'c' });
  const summary = summarizeStatsPeriod([year], '1896-02-29', '1896-03-03');
  assert.equal(summary.writingDays, 3);
  assert.equal(summary.longestStreak, 2);
  assert.deepEqual(summarizeStatsPeriod([year], '1896-03-02', '1896-03-02'), {
    totalEntries: 0, totalWords: 0, totalAudios: 0, writingDays: 0, longestStreak: 0, dailyMap: new Map(),
  });
});

test('keeps streaks across both daylight-saving transitions', () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    for (const [start, end] of [['2024-03-10', '2024-03-11'], ['2024-11-03', '2024-11-04']]) {
      const year = cachedYear(2024, { [start]: 'first', [end]: 'second' });
      assert.equal(year.longestStreak, 2);
      assert.equal(summarizeStatsPeriod([year], start, end).longestStreak, 2);
    }
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});
