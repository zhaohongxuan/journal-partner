import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/capture-draft.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
const {
  CaptureDraftStore,
  DRAFT_STORAGE_KEY,
  emptyDraftRecord,
  isEmptyDraft,
  isEmptyRecord,
  isRedundantDraft,
  parseDraftRecord,
  pendingDrafts,
  promoteCurrent,
  resolveDraft,
  sanitizeDraft,
  serializeDraftRecord,
  withCurrent,
} = mod;

/** In-memory stand-in for localStorage. */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    get size() { return map.size; },
  };
}

const draft = (over = {}) => ({
  text: '写了一半的记录',
  tags: ['#log/code'],
  taskMode: false,
  images: [],
  droppedImages: 0,
  savedAt: 1_700_000_000_000,
  ...over,
});

test('a draft with nothing in it is not a draft', () => {
  assert.equal(isEmptyDraft(null), true);
  assert.equal(isEmptyDraft(draft({ text: '   ', tags: [], images: [] })), true);
  assert.equal(isEmptyDraft(draft({ text: '', tags: ['#a'] })), false);
  assert.equal(isEmptyDraft(draft({ text: '', images: [{ markdown: '![](a.png)', url: 'a.png', isRemote: false }] })), false);
});

test('unusable storage content degrades to no drafts', () => {
  for (const raw of [null, '', 'not json', '42', '[]', '{"current":7,"recovered":"x"}']) {
    assert.deepEqual(parseDraftRecord(raw), emptyDraftRecord(), JSON.stringify(raw));
  }
});

test('a malformed draft is dropped instead of poisoning the record', () => {
  const record = parseDraftRecord(JSON.stringify({
    current: { text: 42, tags: 'nope', images: [{ url: 'a.png' }, 'x'], savedAt: 'soon' },
    recovered: [null, { text: 'ok', savedAt: 5 }, { text: '  ', tags: [], images: [] }],
  }));
  assert.equal(record.current, null);
  assert.deepEqual(record.recovered.map(d => d.text), ['ok']);
  assert.deepEqual(record.recovered[0].tags, []);
  assert.deepEqual(record.recovered[0].images, []);
});

test('a draft survives a serialize / parse round trip', () => {
  const original = withCurrent(emptyDraftRecord(), draft({
    taskMode: true,
    droppedImages: 2,
    images: [{ markdown: '![[a.png]]', url: 'a.png', isRemote: false, vaultPath: 'a.png' }],
  }));
  assert.deepEqual(parseDraftRecord(serializeDraftRecord(original)), original);
});

test('mounting turns the autosave into an offerable draft', () => {
  const promoted = promoteCurrent(withCurrent(emptyDraftRecord(), draft()));
  assert.equal(promoted.current, null);
  assert.deepEqual(promoted.recovered.map(d => d.text), ['写了一半的记录']);
});

test('typing while a draft is on offer keeps both', () => {
  let record = promoteCurrent(withCurrent(emptyDraftRecord(), draft({ savedAt: 1 })));
  record = withCurrent(record, draft({ text: '新写的内容', savedAt: 2 }));
  assert.deepEqual(record.recovered.map(d => d.text), ['写了一半的记录']);
  assert.equal(record.current.text, '新写的内容');
});

test('restoring or discarding removes exactly one draft', () => {
  const older = draft({ text: '旧草稿', savedAt: 1 });
  const newer = draft({ text: '新草稿', savedAt: 2 });
  const record = { current: null, recovered: [older, newer] };
  assert.deepEqual(pendingDrafts(record).map(d => d.text), ['新草稿', '旧草稿']);
  assert.deepEqual(resolveDraft(record, newer).recovered.map(d => d.text), ['旧草稿']);
  assert.deepEqual(resolveDraft(record, older).recovered.map(d => d.text), ['新草稿']);
});

test('duplicate drafts are not offered twice', () => {
  const record = promoteCurrent({ current: draft(), recovered: [draft()] });
  assert.equal(record.recovered.length, 1);
});

test('the store persists, promotes and clears through its backend', () => {
  const storage = memoryStorage();
  const store = new CaptureDraftStore(storage);

  store.setCurrent(draft());
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY) !== null, true);

  const promoted = store.promote();
  assert.deepEqual(promoted.recovered.map(d => d.text), ['写了一半的记录']);

  store.setCurrent(draft({ text: '又写了一点', savedAt: 99 }));
  const afterResolve = store.resolve(promoted.recovered[0]);
  assert.deepEqual(afterResolve.recovered, []);
  assert.equal(afterResolve.current.text, '又写了一点');

  store.clear();
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
  assert.deepEqual(store.read(), emptyDraftRecord());
});

test('an empty autosave removes the key instead of storing a blank draft', () => {
  const storage = memoryStorage();
  const store = new CaptureDraftStore(storage);
  store.setCurrent(draft());
  store.setCurrent(draft({ text: '   ', tags: [], images: [] }));
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
  assert.equal(isEmptyRecord(store.read()), true);
});

test('a throwing backend never breaks the composer', () => {
  const broken = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('blocked'); },
  };
  const store = new CaptureDraftStore(broken);
  // The store logs the failure; keep the expected noise out of the test output.
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    assert.deepEqual(store.read(), emptyDraftRecord());
    store.setCurrent(draft());
    store.clear();
  } finally {
    console.error = originalError;
  }
  assert.equal(errors.length > 0, true);
});

test('no backend means autosave is simply off', () => {
  const store = new CaptureDraftStore(null);
  assert.equal(store.available, false);
  assert.deepEqual(store.promote(), emptyDraftRecord());
  assert.deepEqual(store.setCurrent(draft()), emptyDraftRecord());
});

test('sanitizeDraft keeps only re-attachable images', () => {  const clean = sanitizeDraft({
    text: 'x',
    tags: ['#a', 7, ''],
    taskMode: true,
    images: [
      { markdown: '![](https://a.png)', url: 'https://a.png', isRemote: true },
      { markdown: '', url: 'b.png' },
      { url: 'c.png' },
    ],
    droppedImages: -3,
    savedAt: 12,
  });
  assert.deepEqual(clean.tags, ['#a']);
  assert.deepEqual(clean.images, [{ markdown: '![](https://a.png)', url: 'https://a.png', isRemote: true }]);
  assert.equal(clean.droppedImages, 0);
  assert.equal(clean.taskMode, true);
});

test('a cleared input holding only the default tags is not a draft', () => {
  // What the composer looks like right after a submit, or after merely opening
  // and closing the view with default tags configured.
  const blank = draft({ text: '', tags: ['#reflection'] });
  assert.equal(isRedundantDraft(blank, ['#reflection']), true);
  // Settings may omit the leading #.
  assert.equal(isRedundantDraft(blank, ['reflection']), true);
  assert.equal(isRedundantDraft(draft({ text: '', tags: [] }), ['#reflection']), true);
});

test('anything the user actually added survives the redundancy check', () => {
  const defaults = ['#reflection'];
  assert.equal(isRedundantDraft(draft({ text: '  写了点东西 ' }), defaults), false);
  assert.equal(isRedundantDraft(draft({ text: '', tags: ['#reflection', '#log/code'] }), defaults), false);
  assert.equal(isRedundantDraft(draft({
    text: '',
    tags: ['#reflection'],
    images: [{ markdown: '![[a.png]]', url: 'a.png', isRemote: false, vaultPath: 'a.png' }],
  }), defaults), false);
  assert.equal(isRedundantDraft(draft({ text: '', tags: ['#reflection'], droppedImages: 1 }), defaults), false);
  // With no default tags configured, any tag is the user's own choice.
  assert.equal(isRedundantDraft(draft({ text: '', tags: ['#reflection'] }), []), false);
});

test('card-mode fields survive a round trip', () => {
  const card = { mode: true, type: 'insight', source: '《思考，快与慢》p.32', links: '[[A]] [[B]]' };
  const restored = parseDraftRecord(serializeDraftRecord(withCurrent(emptyDraftRecord(), draft({ card }))));
  assert.deepEqual(restored.current.card, card);
  // A malformed card block degrades to "not in card mode" instead of throwing.
  const parsed = parseDraftRecord(JSON.stringify({ current: { text: 'x', savedAt: 1, card: 'nope' }, recovered: [] }));
  assert.equal(parsed.current.card, undefined);
  assert.equal(parsed.current.text, 'x');
  // A draft written before cards had titles still loads.
  const old = parseDraftRecord(JSON.stringify({
    current: { text: 'x', savedAt: 1, card: { mode: true, type: 'story', source: '', links: '' } },
    recovered: [],
  }));
  assert.equal(old.current.card.source, '');
});

test('an empty card form is not a draft, but a source or link is', () => {
  const blank = { mode: true, type: 'story', source: '', links: '' };
  const empty = { text: '', tags: [], images: [] };
  assert.equal(isEmptyDraft(draft({ ...empty, card: blank })), true);
  assert.equal(isRedundantDraft(draft({ ...empty, card: blank }), []), true);
  for (const field of [{ source: '某本书' }, { links: '[[A]]' }]) {
    const withField = draft({ ...empty, card: { ...blank, ...field } });
    assert.equal(isEmptyDraft(withField), false);
    assert.equal(isRedundantDraft(withField, []), false);
  }
});
