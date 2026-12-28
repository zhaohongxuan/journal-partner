/**
 * Unit tests for the pure X (Twitter) sync logic (src/twitter-sync.ts).
 * No network: the timeline fetcher takes an injected `getJson`.
 *
 * Run with: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const outfile = path.join(tmpdir(), `jp-twitter-sync-test-${process.pid}.mjs`);
await build({
  entryPoints: [new URL('../src/twitter-sync.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
  logLevel: 'silent',
});
const T = await import(pathToFileURL(outfile).href);

const settings = {
  targetHeading: 'Journal',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
  timestampFormat: 'HH:mm',
  timestampFormatHistory: [],
  twitterHandle: 'hank_zhao',
  twitterTimezone: 'Asia/Shanghai',
  twitterIncludeQuotes: true,
  twitterAddTag: true,
};

/** Build an FxTwitter-like post from a Shanghai wall-clock time. */
function post(id, shanghai, text, extra = {}) {
  const [date, time] = shanghai.split(' ');
  const created_timestamp = Date.parse(`${date}T${time}:00+08:00`) / 1000;
  return {
    id,
    url: `https://x.com/hank_zhao/status/${id}`,
    text,
    created_timestamp,
    author: { screen_name: 'hank_zhao' },
    replying_to: null,
    ...extra,
  };
}

// ── timezone ────────────────────────────────────────────────────────────────

test('dateKeyOf follows the configured zone, not UTC', () => {
  // 2026-12-26 05:22 Shanghai is still 12-25 in UTC.
  const p = post('1', '2026-12-26 05:22', 'x');
  assert.equal(T.dateKeyOf(p.created_timestamp, 'Asia/Shanghai'), '2026-12-26');
  assert.equal(T.dateKeyOf(p.created_timestamp, 'UTC'), '2026-12-25');
});

test('stampOf formats wall-clock time in the zone using the plugin format', () => {
  const p = post('1', '2026-12-26 05:22', 'x');
  assert.equal(T.stampOf(p.created_timestamp, 'Asia/Shanghai', 'HH:mm'), '05:22');
  assert.equal(T.stampOf(p.created_timestamp, 'UTC', 'HH:mm'), '21:22');
  assert.equal(T.stampOf(p.created_timestamp, 'Asia/Shanghai', 'h:mm A'), '5:22 AM');
});

test('midnight is hour 00, never 24', () => {
  const p = post('1', '2026-12-26 00:05', 'x');
  assert.equal(T.stampOf(p.created_timestamp, 'Asia/Shanghai', 'HH:mm'), '00:05');
  assert.equal(T.dateKeyOf(p.created_timestamp, 'Asia/Shanghai'), '2026-12-26');
});

test('isValidTimezone accepts system and IANA names only', () => {
  assert.equal(T.isValidTimezone('system'), true);
  assert.equal(T.isValidTimezone(''), true);
  assert.equal(T.isValidTimezone('Asia/Shanghai'), true);
  assert.equal(T.isValidTimezone('Mars/Olympus'), false);
});

// ── filtering ───────────────────────────────────────────────────────────────

test('only own original posts are kept; replies, reposts and @-leading posts are dropped', () => {
  const own = post('1', '2026-12-26 10:00', 'hello');
  const reply = post('2', '2026-12-26 10:01', '@a hi', { replying_to: { screen_name: 'a' } });
  const atLeading = post('3', '2026-12-26 10:02', '@xbanboo 肉眼可见的好了'); // replying_to missing
  const repost = post('4', '2026-12-26 10:03', 'RT', { author: { screen_name: 'other' }, reposted_by: { screen_name: 'hank_zhao' } });
  const others = post('5', '2026-12-26 10:04', 'from someone else', { author: { screen_name: 'other' } });
  const dup = post('1', '2026-12-26 10:00', 'hello');
  const got = T.selectPostsForDate([reply, atLeading, repost, others, own, dup], '2026-12-26', settings);
  assert.deepEqual(got.map(p => p.id), ['1']);
});

test('selectPostsForDate sorts oldest first and respects the day boundary', () => {
  const a = post('1', '2026-12-26 23:59', 'late');
  const b = post('2', '2026-12-26 00:00', 'early');
  const c = post('3', '2026-12-27 00:01', 'next day');
  const got = T.selectPostsForDate([a, c, b], '2026-12-26', settings);
  assert.deepEqual(got.map(p => p.id), ['2', '1']);
});

test('quote posts are skipped when twitterIncludeQuotes is off', () => {
  const q = post('1', '2026-12-26 10:00', 'comment', {
    quote: { url: 'https://x.com/a/status/9', text: 'orig', author: { screen_name: 'a' } },
  });
  assert.equal(T.selectPostsForDate([q], '2026-12-26', settings).length, 1);
  assert.equal(T.selectPostsForDate([q], '2026-12-26', { ...settings, twitterIncludeQuotes: false }).length, 0);
});

// ── rendering ───────────────────────────────────────────────────────────────

test('renderPost: tag right after timestamp, link at the end of the text', () => {
  const r = T.renderPost(post('1', '2026-12-26 10:53', '爬山中'), settings);
  assert.equal(r.stamp, '10:53');
  assert.deepEqual(r.lines, ['- 10:53 #twitter 爬山中 [↗](https://x.com/hank_zhao/status/1)']);
});

test('renderPost: tag can be turned off', () => {
  const r = T.renderPost(post('1', '2026-12-26 10:53', 'hi'), { ...settings, twitterAddTag: false });
  assert.equal(r.lines[0], '- 10:53 hi [↗](https://x.com/hank_zhao/status/1)');
});

test('renderPost: multi-line text is tab-indented and the link closes the last line', () => {
  const r = T.renderPost(post('1', '2026-12-26 10:00', 'line1\n\nline3'), settings);
  assert.deepEqual(r.lines, [
    '- 10:00 #twitter line1',
    '\t',
    '\tline3 [↗](https://x.com/hank_zhao/status/1)',
  ]);
});

test('renderPost: images before the quote, one line; widths shrink for several images', () => {
  const one = T.renderPost(post('1', '2026-12-26 10:00', 't', {
    media: { all: [{ type: 'photo', url: 'https://p/1.jpg' }] },
  }), settings);
  assert.equal(one.lines[1], '\t![|300](https://p/1.jpg)');

  const two = T.renderPost(post('2', '2026-12-26 10:00', 't', {
    media: { all: [{ type: 'photo', url: 'https://p/1.jpg' }, { type: 'photo', url: 'https://p/2.jpg' }] },
    quote: { url: 'https://x.com/a/status/9', text: 'orig', author: { screen_name: 'a' } },
  }), settings);
  assert.equal(two.lines[1], '\t![|200](https://p/1.jpg) ![|200](https://p/2.jpg)');
  assert.equal(two.lines[2], '\t> orig — [@a](https://x.com/a/status/9)');
});

test('renderPost: multi-line quote puts the author on its last line; empty quote keeps only the link', () => {
  const q = T.renderPost(post('1', '2026-12-26 10:00', 't', {
    quote: { url: 'https://x.com/a/status/9', text: 'a\n\nb\n', author: { screen_name: 'a' } },
  }), settings);
  assert.deepEqual(q.lines.slice(1), ['\t> a', '\t>', '\t> b — [@a](https://x.com/a/status/9)']);

  const empty = T.renderPost(post('2', '2026-12-26 10:00', 't', {
    quote: { url: 'https://x.com/a/status/9', text: '', author: { screen_name: 'a' } },
  }), settings);
  assert.deepEqual(empty.lines.slice(1), ['\t> [@a](https://x.com/a/status/9)']);
});

test('renderPost: a long quote is cut at the limit', () => {
  const r = T.renderPost(post('1', '2026-12-26 10:00', 't', {
    quote: { url: 'u', text: 'x'.repeat(500), author: { screen_name: 'a' } },
  }), settings);
  assert.match(r.lines[1], new RegExp(`^\\t> x{${T.QUOTE_MAX_CHARS}}… — `));
});

test('renderPost: video becomes a link back to the post', () => {
  const r = T.renderPost(post('1', '2026-12-26 10:00', 't', {
    media: { all: [{ type: 'video', url: 'https://v/1.mp4' }] },
  }), settings);
  assert.equal(r.lines[1], '\t[▶ video](https://x.com/hank_zhao/status/1)');
});

// ── insertion ───────────────────────────────────────────────────────────────

const NOTE = [
  '---',
  'written_by: human',
  '---',
  '## Planning',
  '- [ ] ',
  '## Journal',
  '--- ',
  '- 07:36 early thought',
  '- 15:00 #reflection afternoon',
  '\t- indented child',
  '- 21:00 night',
  '',
].join('\n');

test('applyPostsToContent inserts by time, between existing entries', () => {
  const res = T.applyPostsToContent(NOTE, settings, [post('1', '2026-12-26 10:00', 'morning post')]);
  assert.equal(res.added, 1);
  const lines = res.content.split('\n');
  const at = lines.findIndex(l => l.includes('morning post'));
  assert.ok(lines[at - 1].startsWith('- 07:36'));
  assert.ok(lines[at + 1].startsWith('- 15:00'));
});

test('a post earlier than everything goes first in the section, after the separator', () => {
  const res = T.applyPostsToContent(NOTE, settings, [post('1', '2026-12-26 05:22', 'dawn')]);
  const lines = res.content.split('\n');
  const at = lines.findIndex(l => l.includes('dawn'));
  assert.equal(lines[at - 1], '--- ');
  assert.ok(lines[at + 1].startsWith('- 07:36'));
});

test('a post later than everything is appended at the end of the section', () => {
  const res = T.applyPostsToContent(NOTE, settings, [post('1', '2026-12-26 23:30', 'late')]);
  const lines = res.content.split('\n').filter(l => l.trim());
  assert.ok(lines[lines.length - 1].includes('late'));
});

test('insertion before an entry with children keeps those children attached to their parent', () => {
  const res = T.applyPostsToContent(NOTE, settings, [post('1', '2026-12-26 18:00', 'evening')]);
  const lines = res.content.split('\n');
  const parent = lines.findIndex(l => l.startsWith('- 15:00'));
  assert.equal(lines[parent + 1], '\t- indented child');
});

test('several posts keep chronological order regardless of input order', () => {
  const res = T.applyPostsToContent(NOTE, settings, [
    post('2', '2026-12-26 20:00', 'p-20'),
    post('1', '2026-12-26 09:00', 'p-09'),
    post('3', '2026-12-26 16:00', 'p-16'),
  ]);
  const order = res.content.split('\n').filter(l => /^- \d{2}:\d{2}/.test(l)).map(l => l.slice(2, 7));
  assert.deepEqual(order, ['07:36', '09:00', '15:00', '16:00', '20:00', '21:00']);
});

test('posts already in the note (by link) are skipped, so re-running is a no-op', () => {
  const posts = [post('1', '2026-12-26 10:00', 'once')];
  const first = T.applyPostsToContent(NOTE, settings, posts);
  const second = T.applyPostsToContent(first.content, settings, posts);
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  assert.equal(second.content, first.content);
});

test('an empty placeholder entry like "- 07:36 " is left alone', () => {
  const note = NOTE.replace('- 07:36 early thought', '- 07:36 ');
  const res = T.applyPostsToContent(note, settings, [post('1', '2026-12-26 10:00', 'x')]);
  assert.ok(res.content.includes('- 07:36 \n'));
});

test('a note without the journal heading gets one', () => {
  const res = T.applyPostsToContent('---\nwritten_by: human\n---\n', settings, [post('1', '2026-12-26 10:00', 'x')]);
  assert.match(res.content, /## Journal\n- 10:00 #twitter x /);
});

test('CRLF notes keep their line endings for inserted lines', () => {
  const crlf = NOTE.replace(/\n/g, '\r\n');
  const res = T.applyPostsToContent(crlf, settings, [post('1', '2026-12-26 10:00', 'x')]);
  assert.ok(!/[^\r]\n/.test(res.content), 'no bare LF should appear');
});

// ── fetching ────────────────────────────────────────────────────────────────

const noSleep = async () => {};

test('timelineUrl asks for the plain timeline (no with_replies) and encodes the cursor', () => {
  assert.equal(T.timelineUrl('hank_zhao'), 'https://api.fxtwitter.com/2/profile/hank_zhao/statuses');
  assert.match(T.timelineUrl('hank_zhao', 'a b+'), /statuses\?cursor=a%20b%2B$/);
  assert.doesNotMatch(T.timelineUrl('hank_zhao', 'c'), /with_replies/);
});

test('fetchTimeline retries transient errors', async () => {
  let calls = 0;
  const getJson = async () => {
    calls++;
    if (calls < 3) throw new Error('HTTP 500');
    return { results: [post('1', '2026-12-26 10:00', 'x')], cursor: {} };
  };
  const out = await T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep });
  assert.equal(calls, 3);
  assert.equal(out.posts.length, 1);
  assert.equal(out.complete, true);
});

test('fetchTimeline gives up after repeated failures', async () => {
  const getJson = async () => { throw new Error('HTTP 404'); };
  await assert.rejects(T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep }), /HTTP 404/);
});

test('fetchTimeline stops as soon as a page holds a post older than the target', async () => {
  const day = (d, id) => post(id, `2026-12-${d} 12:00`, 't');
  const pages = {
    first: { results: [day('27', 'a'), day('26', 'b')], cursor: { bottom: 'c1' } },
    c1: { results: [day('25', 'c'), day('24', 'd')], cursor: { bottom: 'c2' } },
    c2: { results: [day('20', 'e')], cursor: { bottom: 'c3' } },
  };
  const urls = [];
  const getJson = async url => {
    urls.push(url);
    const m = /cursor=([^&]+)/.exec(url);
    return pages[m ? m[1] : 'first'];
  };
  const oldest = Date.parse('2026-12-25T00:00:00+08:00') / 1000;
  const out = await T.fetchTimeline('hank_zhao', oldest, { getJson, sleep: noSleep });
  assert.equal(out.complete, true);
  assert.equal(urls.length, 2); // page c1 already holds 12-24, so c2 is never requested
  assert.deepEqual(out.posts.map(p => p.id), ['a', 'b', 'c', 'd']);
});

test('one page is enough when it already reaches back past the target day', async () => {
  let n = 0;
  const getJson = async () => {
    n++;
    return { results: [post('1', '2026-12-27 12:00', 'today'), post('2', '2026-12-23 12:00', 'older')], cursor: { bottom: 'next' } };
  };
  const out = await T.fetchTimeline('hank_zhao', T.dayStartLowerBound('2026-12-27'), { getJson, sleep: noSleep });
  assert.equal(n, 1);
  assert.equal(out.complete, true);
});

test('a repost carrying an old timestamp does not end paging early', () => {
  const oldest = Date.parse('2026-12-25T00:00:00+08:00') / 1000;
  const repost = post('9', '2026-12-01 10:00', 'old original', { author: { screen_name: 'other' }, reposted_by: { screen_name: 'hank_zhao' } });
  const page = [post('1', '2026-12-27 12:00', 'a'), repost, post('2', '2026-12-26 12:00', 'b')];
  assert.equal(T.pageReachesBefore(page, oldest), false);
});

test('an old pinned post at the top does not end paging early', () => {
  const oldest = Date.parse('2026-12-25T00:00:00+08:00') / 1000;
  const pinned = post('9', '2026-11-01 10:00', 'pinned');
  const page = [pinned, post('1', '2026-12-27 12:00', 'a'), post('2', '2026-12-26 12:00', 'b')];
  assert.equal(T.pageReachesBefore(page, oldest), false);
  assert.equal(T.pageReachesBefore([...page, post('3', '2026-12-24 12:00', 'c')], oldest), true);
});

test('fetchTimeline reports incomplete when the page limit is hit before reaching the date', async () => {
  const getJson = async () => ({ results: [post('1', '2026-12-27 12:00', 't')], cursor: { bottom: 'next' } });
  const out = await T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep });
  assert.equal(out.complete, false);
});

test('task entries (`- [x] HH:mm`) take part in the time ordering', () => {
  const note = '## Journal\n--- \n- [x] 07:37 #log/habit 冷水澡\n- 09:44 morning\n';
  const res = T.applyPostsToContent(note, settings, [post('1', '2026-12-23 07:21', 'before the task')]);
  const lines = res.content.split('\n');
  assert.ok(lines[2].includes('before the task'));
  assert.ok(lines[3].startsWith('- [x] 07:37'));
});

test('dayStartLowerBound is never after the real start of the day in any zone', () => {
  const bound = T.dayStartLowerBound('2026-12-26');
  for (const [zone, offsetHours] of [['Pacific/Kiritimati', 14], ['Asia/Shanghai', 8], ['UTC', 0], ['Pacific/Pago_Pago', -11]]) {
    const startOfDay = Date.UTC(2026, 11, 26) / 1000 - offsetHours * 3600;
    assert.ok(bound <= startOfDay, `${zone}: bound ${bound} should be <= ${startOfDay}`);
  }
});

test('addDaysToKey crosses month and year boundaries', () => {
  assert.equal(T.addDaysToKey('2026-12-27', -1), '2026-12-26');
  assert.equal(T.addDaysToKey('2026-03-01', -1), '2026-02-28');
  assert.equal(T.addDaysToKey('2026-01-01', -1), '2025-12-31');
  assert.equal(T.addDaysToKey('2028-03-01', -1), '2028-02-29');
  assert.equal(T.addDaysToKey('2026-12-31', 1), '2027-01-01');
});

test('recentDateKeys lists the days ending today, oldest first; 1 means today only', () => {
  assert.deepEqual(T.recentDateKeys('2026-12-27', 1), ['2026-12-27']);
  assert.deepEqual(T.recentDateKeys('2026-12-27', 3), ['2026-12-25', '2026-12-26', '2026-12-27']);
  assert.deepEqual(T.recentDateKeys('2027-01-01', 2), ['2026-12-31', '2027-01-01']);
});

test('clampSyncDays keeps the count within 1..14 and rejects junk', () => {
  assert.equal(T.clampSyncDays(3), 3);
  assert.equal(T.clampSyncDays(0), 1);
  assert.equal(T.clampSyncDays(-5), 1);
  assert.equal(T.clampSyncDays(99), 14);
  assert.equal(T.clampSyncDays(2.6), 3);
  assert.equal(T.clampSyncDays('abc'), 1);
  assert.equal(T.clampSyncDays(undefined), 1);
});

test('fetchTimeline keeps the posts already loaded when a later page keeps failing', async () => {
  let n = 0;
  const getJson = async () => {
    n++;
    if (n === 1) return { results: [post('1', '2026-12-27 12:00', 'a')], cursor: { bottom: 'c1' } };
    throw new Error('HTTP 500');
  };
  const out = await T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep });
  assert.deepEqual(out.posts.map(p => p.id), ['1']);
  assert.equal(out.complete, false);
  assert.match(out.error.message, /HTTP 500/);
  assert.equal(n, 1 + 3); // first page once, then three attempts on the failing page
});

test('a first page that keeps failing still throws', async () => {
  let n = 0;
  const getJson = async () => { n++; throw new Error('HTTP 404'); };
  await assert.rejects(T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep }), /HTTP 404/);
  assert.equal(n, 3);
});

test('onRetry is told which attempt is about to run', async () => {
  let n = 0;
  const seen = [];
  const getJson = async () => {
    n++;
    if (n < 3) throw new Error('HTTP 500');
    return { results: [], cursor: {} };
  };
  await T.fetchTimeline('hank_zhao', 0, {
    getJson, sleep: noSleep, onRetry: (attempt, max) => seen.push([attempt, max]),
  });
  assert.deepEqual(seen, [[2, 3], [3, 3]]);
});

// ── failure handling ────────────────────────────────────────────────────────

test('profileUrl and profileMatches recognise a real account', () => {
  assert.equal(T.profileUrl('hank_zhao'), 'https://api.fxtwitter.com/hank_zhao');
  assert.equal(T.profileMatches({ code: 200, user: { screen_name: 'hank_zhao' } }, 'hank_zhao'), true);
  assert.equal(T.profileMatches({ user: { screen_name: 'Hank_Zhao' } }, '@hank_zhao'), true);
  // An unknown handle is redirected to GitHub, so there is no user object.
  assert.equal(T.profileMatches(undefined, 'hank_zhao'), false);
  assert.equal(T.profileMatches({ code: 404 }, 'hank_zhao'), false);
  assert.equal(T.profileMatches({ user: { screen_name: 'someone_else' } }, 'hank_zhao'), false);
});

test('FxRequestError carries the failure kind and status', () => {
  const err = new T.FxRequestError('HTTP 500', 'http', 500);
  assert.ok(err instanceof Error);
  assert.equal(err.kind, 'http');
  assert.equal(err.status, 500);
  assert.equal(new T.FxRequestError('timeout', 'timeout').status, undefined);
});

test('no retry is started when the wait would pass the deadline', async () => {
  let n = 0;
  const seen = [];
  const getJson = async () => { n++; throw new Error('HTTP 500'); };
  await assert.rejects(
    T.fetchTimeline('hank_zhao', 0, {
      getJson,
      sleep: noSleep,
      now: () => 0,
      deadline: 1000, // the first wait is exactly 1000 ms
      onRetry: (attempt, max) => seen.push([attempt, max]),
    }),
    /HTTP 500/,
  );
  assert.equal(n, 1);
  assert.deepEqual(seen, []);
});

test('a deadline already passed before the first page fails the fetch', async () => {
  const getJson = async () => { throw new Error('should not be called'); };
  await assert.rejects(
    T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep, now: () => 10, deadline: 5 }),
    /timeout/,
  );
});

test('a deadline hit while paging keeps the posts and reports incomplete', async () => {
  let n = 0;
  const getJson = async () => {
    n++;
    return { results: [post('1', '2026-12-27 12:00', 'a')], cursor: { bottom: 'c1' } };
  };
  const ticks = [0, 10_000];
  const out = await T.fetchTimeline('hank_zhao', 0, {
    getJson,
    sleep: noSleep,
    now: () => ticks[Math.min(n, ticks.length - 1)],
    deadline: 5_000,
  });
  assert.deepEqual(out.posts.map(p => p.id), ['1']);
  assert.equal(out.complete, false);
  assert.equal(n, 1); // the second page was never requested
});

test('an empty first page proves nothing, so it is not complete', async () => {
  const out = await T.fetchTimeline('hank_zhao', 0, {
    getJson: async () => ({ results: [], cursor: {} }),
    sleep: noSleep,
  });
  assert.deepEqual(out.posts, []);
  assert.equal(out.complete, false);
});

test('an empty page after real posts still ends the timeline', async () => {
  let n = 0;
  const getJson = async () => {
    n++;
    return n === 1
      ? { results: [post('1', '2026-12-27 12:00', 'a')], cursor: { bottom: 'c1' } }
      : { results: [], cursor: {} };
  };
  const out = await T.fetchTimeline('hank_zhao', 0, { getJson, sleep: noSleep });
  assert.equal(out.posts.length, 1);
  assert.equal(out.complete, true);
  assert.equal(n, 2);
});
