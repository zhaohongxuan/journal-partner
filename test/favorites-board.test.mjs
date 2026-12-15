import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/favorites-board.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-obsidian',
    setup(build) {
      build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'host' }));
      build.onLoad({ filter: /.*/, namespace: 'host' }, () => ({ contents: 'export const setIcon = () => {};', loader: 'js' }));
    },
  }],
});
const { favoriteHue, favoriteKey, filterFavoriteCards, sortFavoriteCards } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

const card = (date, timestamp, text, favoritedAt, lineIndex = 0) => ({
  favorite: { filePath: `Daily/${date}.md`, date, lineIndex, timestamp, text, favoritedAt },
  entry: { timestamp, text, lineIndex },
});
const cards = [
  card('2026-12-14', '21:40', '女儿读完一本绘本 #家庭', 300),
  card('2026-12-11', '12:20', '先做出来，再做对 #想法', 100),
  card('2026-12-15', '09:12', '《纳瓦尔宝典》第三章 #读书/摘录', 200),
  card('2026-11-02', '08:00', '读书会在周末 #读书会', 100, 3),
];
const texts = list => list.map(c => c.entry.text.slice(0, 4));

test('a favorite keeps the same tint, and different favorites usually differ', () => {
  const key = favoriteKey(cards[0].favorite);
  assert.equal(key, 'Daily/2026-12-14.md#0');
  assert.equal(favoriteHue(key), favoriteHue(key));
  const hues = new Set(cards.map(c => favoriteHue(favoriteKey(c.favorite))));
  assert.ok(hues.size >= 3);
  for (const hue of hues) assert.ok(hue >= 0 && hue < 360);
});

test('search matches text and dates, and every term must match', () => {
  assert.deepEqual(texts(filterFavoriteCards(cards, '  ')), texts(cards));
  assert.deepEqual(texts(filterFavoriteCards(cards, '绘本')), ['女儿读完']);
  assert.deepEqual(texts(filterFavoriteCards(cards, '2026-12')), ['女儿读完', '先做出来', '《纳瓦尔']);
  assert.deepEqual(texts(filterFavoriteCards(cards, '2026-12 宝典')), ['《纳瓦尔']);
  assert.deepEqual(filterFavoriteCards(cards, '宝典 绘本'), []);
});

test('a #tag term matches the tag and its nested tags only', () => {
  // #读书 finds #读书/摘录 but not #读书会, which only shares a prefix.
  assert.deepEqual(texts(filterFavoriteCards(cards, '#读书')), ['《纳瓦尔']);
  assert.deepEqual(texts(filterFavoriteCards(cards, '#读书会')), ['读书会在']);
  // A bare word still matches inside tag text.
  assert.deepEqual(texts(filterFavoriteCards(cards, '读书')), ['《纳瓦尔', '读书会在']);
});

test('sorting follows save time, then the entry date and time', () => {
  assert.deepEqual(texts(sortFavoriteCards(cards, false)), ['女儿读完', '《纳瓦尔', '先做出来', '读书会在']);
  assert.deepEqual(texts(sortFavoriteCards(cards, true)), ['读书会在', '先做出来', '《纳瓦尔', '女儿读完']);
  assert.equal(cards[0].entry.text.slice(0, 4), '女儿读完', 'sorting must not mutate the input');
});
