import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/cards.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
});
const {
  DEFAULT_CARD_TYPES,
  buildCardMarkdown,
  cardContentOnly,
  cardDay,
  cardFileName,
  cardFileNameWithSuffix,
  cardFromFile,
  cardId,
  cardTimestamp,
  cardTraceText,
  extractWikilinks,
  isCardPath,
  normalizeCardTags,
  parseCardBaseName,
  parseCardFile,
  sanitizeCardKeyword,
  swapDefaultTags,
  parseTagList,
  matchLinkCandidates,
  toHashTag,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

const created = new Date(2026, 11, 16, 10, 42);

test('ids and timestamps are sortable and stable', () => {
  assert.equal(cardId(created), '20261216-1042');
  assert.equal(cardDay(created), '2026-12-16');
  assert.equal(cardTimestamp(created), '2026-12-16T10:42');
});

test('the keyword is the card\'s first thought, and safe in a file name', () => {
  assert.equal(sanitizeCardKeyword('为什么我们总把知道当成做到'), '为什么我们总把知道当成做到');
  assert.equal(sanitizeCardKeyword('- 先记下来。再想质量'), '先记下来');
  assert.equal(sanitizeCardKeyword('## 标题\n正文第一句。正文第二句'), '标题');
  assert.equal(sanitizeCardKeyword('  \n\n  '), '');
  // Path separators, wildcards and link syntax must never reach the file name.
  assert.equal(sanitizeCardKeyword('a/b\\c:d*e"g<h>i|j'), 'a b c d e g h i j');
  // A question mark ends the sentence, so only the first thought is kept.
  assert.equal(sanitizeCardKeyword('为什么？后面还有'), '为什么');
  assert.equal(sanitizeCardKeyword('见 [[某书|别名]] 有感'), '见 别名 有感');
  assert.equal(sanitizeCardKeyword('![图](a.png) 想法'), '想法');
  assert.equal(sanitizeCardKeyword('长'.repeat(30)), '长'.repeat(24));
  assert.equal(sanitizeCardKeyword('长'.repeat(30), 5), '长'.repeat(5));
});

test('file names carry the id and the keyword', () => {
  assert.equal(cardFileName('20261216-1042', '关键词'), '20261216-1042 关键词.md');
  assert.equal(cardFileName('20261216-1042', '   '), '20261216-1042.md');
  assert.equal(cardFileNameWithSuffix('20261216-1042', '关键词', 2), '20261216-1042 关键词-2.md');
  assert.equal(cardFileNameWithSuffix('20261216-1042', '', 2), '20261216-1042-2.md');
});

test('a card file name splits back into id and keyword', () => {
  assert.deepEqual(parseCardBaseName('20261216-1042 关键词.md'), { id: '20261216-1042', title: '关键词' });
  assert.deepEqual(parseCardBaseName('20261216-1042.md'), { id: '20261216-1042', title: '' });
  // Anything the plugin did not name is still usable, just without an id.
  assert.deepEqual(parseCardBaseName('随手记.md'), { id: '随手记', title: '' });
  // The `-2` of a second card in the same minute is hidden only while the first one is there.
  assert.deepEqual(
    parseCardBaseName('20261216-1042 关键词-2.md', name => name === '20261216-1042 关键词.md'),
    { id: '20261216-1042', title: '关键词' },
  );
  assert.deepEqual(
    parseCardBaseName('20261216-1042-2.md', name => name === '20261216-1042.md'),
    { id: '20261216-1042', title: '' },
  );
  // A keyword that really ends in `-<digits>` is not cut.
  assert.deepEqual(parseCardBaseName('20261216-1042 GPT-2.md', () => false), { id: '20261216-1042', title: 'GPT-2' });
  assert.deepEqual(parseCardBaseName('20261216-1042 GPT-2.md'), { id: '20261216-1042', title: 'GPT-2' });
  assert.deepEqual(
    parseCardBaseName('20261216-1042 GPT-2.md', name => name === '20261216-1042 GPT.md'),
    { id: '20261216-1042', title: 'GPT' },
  );
});

test('wikilinks are read from anywhere in the body', () => {
  assert.deepEqual(extractWikilinks('见 [[A]] 与 [[B|别名]]，还有 [[A]]'), ['A', 'B']);
  assert.deepEqual(extractWikilinks('![[图.png]] 不算关联'), ['图.png']);
  assert.deepEqual(extractWikilinks('没有链接'), []);
  assert.deepEqual(extractWikilinks('[[]] [[ ]]'), []);
});

test('tags lose their # and duplicates', () => {
  assert.deepEqual(normalizeCardTags(['#log/code', 'reading', '#log/code', '', '  ']), ['log/code', 'reading']);
});

test('a written card round-trips', () => {
  const markdown = buildCardMarkdown({
    type: 'insight',
    tags: ['#log/code', 'reading'],
    source: '《思考，快与慢》p.32',
    links: ['20261120-0931 知道与做到'],
    content: '为什么我们总把"知道"当成"做到"。\n\n第二段。',
    created,
    daily: '2026-12-16',
  });
  assert.match(markdown, /^---\n/);
  const card = cardFromFile('Cards/20261216-1042 为什么我们总把知道当成做到.md', markdown);
  assert.equal(card.id, '20261216-1042');
  assert.equal(card.title, '为什么我们总把知道当成做到');
  assert.equal(card.type, 'insight');
  assert.deepEqual(card.tags, ['log/code', 'reading']);
  assert.equal(card.source, '《思考，快与慢》p.32');
  assert.equal(card.created, '2026-12-16T10:42');
  assert.equal(card.daily, '2026-12-16');
  assert.equal(card.content, '为什么我们总把"知道"当成"做到"。\n\n第二段。');
  assert.deepEqual(card.links, ['20261120-0931 知道与做到']);
});

test('quotes and brackets in metadata cannot break the frontmatter', () => {
  const markdown = buildCardMarkdown({
    type: 'story',
    tags: [],
    source: '他说："这不是 [引用]"',
    links: [],
    content: '内容',
    created,
  });
  const parsed = parseCardFile(markdown);
  assert.equal(parsed.frontmatter.source, '他说："这不是 [引用]"');
  assert.deepEqual(parsed.frontmatter.tags, []);
});

test('a card without links or a journal day stays minimal', () => {
  const markdown = buildCardMarkdown({ type: 'life', tags: [], source: '', links: [], content: '内容', created });
  assert.equal(markdown.includes('daily:'), false);
  assert.equal(markdown.includes('## '), false);
  const card = cardFromFile('Cards/20261216-1042.md', markdown);
  assert.equal(card.daily, null);
  assert.equal(card.source, '');
  assert.deepEqual(card.links, []);
});

test('hand-written frontmatter is read too', () => {
  const parsed = parseCardFile([
    '---',
    'type: knowledge',
    'tags: [a, "b c"]',
    'source: 微信读书',
    'created: 2026-01-02T08:00',
    'daily: "[[2026-01-02]]"',
    '---',
    '正文',
  ].join('\n'));
  assert.equal(parsed.frontmatter.type, 'knowledge');
  assert.deepEqual(parsed.frontmatter.tags, ['a', 'b c']);
  assert.equal(parsed.body, '正文');
  // A file without frontmatter is all body.
  assert.deepEqual(parseCardFile('只有正文'), { frontmatter: {}, body: '只有正文' });
});

test('the generated link list is not mistaken for content', () => {
  assert.equal(cardContentOnly('正文\n\n## 关联\n\n- [[A]]\n- [[B]]\n'), '正文');
  // A real section with prose stays part of the card.
  assert.equal(cardContentOnly('正文\n\n## 想法\n\n还有想法'), '正文\n\n## 想法\n\n还有想法');
  assert.equal(cardContentOnly('正文\n\n## 关联\n\n- [[A]]\n\n## 后记\n\n尾巴'), '正文\n\n## 关联\n\n- [[A]]\n\n## 后记\n\n尾巴');
});

test('only Markdown inside the card folder counts as a card', () => {
  assert.equal(isCardPath('Cards/20261216-1042 a.md', 'Cards'), true);
  assert.equal(isCardPath('Cards/2026/20261216-1042 a.md', 'Cards/'), true);
  assert.equal(isCardPath('Cards/pic.png', 'Cards'), false);
  assert.equal(isCardPath('CardsX/a.md', 'Cards'), false);
  assert.equal(isCardPath('Journal/a.md', 'Cards'), false);
  assert.equal(isCardPath('Cards/a.md', ''), false);
});

test('the journal trace points back at the card file', () => {
  // The alias hides the id prefix; the link target stays the file name.
  assert.equal(cardTraceText('20261216-1042 关键词'), '卡片 [[20261216-1042 关键词|关键词]]');
  // A card without a keyword has nothing to alias.
  assert.equal(cardTraceText('20261216-1042'), '卡片 [[20261216-1042]]');
  // Tags go first, `#` added or deduplicated as needed.
  assert.equal(cardTraceText('20261216-1042 关键词', ['card', '#灵感']), '#card #灵感 卡片 [[20261216-1042 关键词|关键词]]');
  // A same-minute suffix is not part of the title: the writer passes the keyword it used.
  assert.equal(cardTraceText('20261216-1042 关键词-2', [], '关键词'), '卡片 [[20261216-1042 关键词-2|关键词]]');
});

test('the default types match the five kinds of card', () => {
  assert.deepEqual(DEFAULT_CARD_TYPES, ['knowledge', 'insight', 'problem', 'story', 'life']);
});

test('tag lists are read from free text', () => {
  assert.equal(toHashTag(' ##idea '), '#idea');
  assert.equal(toHashTag('#'), '');
  assert.deepEqual(parseTagList('#idea, 灵感  #idea，读书'), ['#idea', '#灵感', '#读书']);
  assert.deepEqual(parseTagList('  '), []);
});

test('entering card mode swaps the default tags and keeps the user\'s own', () => {
  // Untouched: journal defaults give way to the card defaults.
  assert.deepEqual(swapDefaultTags(['#reflection'], ['#reflection'], ['#card']), ['#card']);
  // A tag the user added stays; the journal default goes.
  assert.deepEqual(swapDefaultTags(['#reflection', '#log/code'], ['reflection'], ['#card']), ['#log/code', '#card']);
  // And back again.
  assert.deepEqual(swapDefaultTags(['#log/code', '#card'], ['#card'], ['#reflection']), ['#log/code', '#reflection']);
  // A tag both modes share is not dropped and not doubled.
  assert.deepEqual(swapDefaultTags(['#shared'], ['#shared'], ['#shared', '#card']), ['#shared', '#card']);
  // No defaults on either side changes nothing.
  assert.deepEqual(swapDefaultTags(['#a'], [], []), ['#a']);
});

test('link candidates: every word must match, name hits first, newest first', () => {
  const items = [
    { basename: '20261201-0900 读书', extra: 'insight 思考快与慢', recency: 1 },
    { basename: '20261210-0900 思考的方法', extra: 'knowledge', recency: 2 },
    { basename: '20261215-0900 无关', extra: 'life', recency: 3 },
  ];
  const names = (query, limit) => matchLinkCandidates(items, query, limit).map(item => item.basename);
  // Nothing typed: everything, newest first.
  assert.deepEqual(names(''), ['20261215-0900 无关', '20261210-0900 思考的方法', '20261201-0900 读书']);
  // Found by name before found by tags/source.
  assert.deepEqual(names('思考'), ['20261210-0900 思考的方法', '20261201-0900 读书']);
  // All words must match, in any order, across name and extra text.
  assert.deepEqual(names('读书 insight'), ['20261201-0900 读书']);
  assert.deepEqual(names('读书 life'), []);
  assert.deepEqual(names('', 2), ['20261215-0900 无关', '20261210-0900 思考的方法']);
  // Case-insensitive.
  assert.deepEqual(names('KNOWLEDGE'), ['20261210-0900 思考的方法']);
});
