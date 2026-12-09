/** Pure habit helpers, including the card visibility rule behind auto-hide. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const outfile = path.join(tmpdir(), `jp-habits-test-${process.pid}.mjs`);
await build({
  entryPoints: [new URL('../src/habits.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
  logLevel: 'silent',
});
const H = await import(pathToFileURL(outfile).href);

test('without an explicit choice the card follows the auto-hide setting', () => {
  assert.equal(H.resolveHabitCardVisibility(null, false, true), true, 'setting off: stays visible');
  assert.equal(H.resolveHabitCardVisibility(null, true, false), true, 'setting on, work left: visible');
  assert.equal(H.resolveHabitCardVisibility(null, true, true), false, 'setting on, all done: hidden');
});

test('an explicit toolbar choice wins over auto-hide in both directions', () => {
  assert.equal(H.resolveHabitCardVisibility(true, true, true), true, 'forced show survives all done');
  assert.equal(H.resolveHabitCardVisibility(true, false, false), true);
  assert.equal(H.resolveHabitCardVisibility(false, true, false), false, 'forced hide survives work left');
  assert.equal(H.resolveHabitCardVisibility(false, false, true), false);
});
