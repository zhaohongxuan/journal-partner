/**
 * X (Twitter) → Journal sync: pure logic.
 *
 * Kept Obsidian-free so it can be unit-tested in isolation. The caller
 * (`twitter-sync-runner.ts`) owns IO: network, daily-note lookup, writes.
 *
 * Data source is the public FxTwitter API
 * (`https://api.fxtwitter.com/2/profile/<handle>/statuses`). It needs no key,
 * but only returns the most recent posts, so this is meant for "today" and
 * recent dates, not a full history import.
 *
 * Entry layout written to the journal (children are tab-indented so
 * `parseJournalEntries` folds them into the same timeline entry):
 *
 *   - HH:mm #twitter post text [↗](post url)
 *   \t![|300](image) ![|300](image)
 *   \t> quoted text — [@author](quoted url)
 */

import {
  JournalPartnerSettings,
  appendToJournalSection,
  findSection,
  parseJournalEntries,
} from './section';
import {
  formatTimestamp,
  getTimestampFormats,
  getTimestampPattern,
  timestampToSeconds,
} from './time-format';

// ── Constants ───────────────────────────────────────────────────────────────

/** Frontmatter key marking a past day as fully synced. */
export const TWITTER_SYNCED_KEY = 'twitter_synced';
/** Tag appended after the timestamp when `twitterAddTag` is on. */
export const TWITTER_TAG = '#twitter';

const IMAGE_WIDTH_SINGLE = 300;
const IMAGE_WIDTH_MULTI = 200;
/** Longest quoted text kept in the journal; longer quotes are cut with an ellipsis. */
export const QUOTE_MAX_CHARS = 200;
const MAX_PAGES = 20;
const MAX_ATTEMPTS = 3;

// ── Types (only the FxTwitter fields we read) ───────────────────────────────

export interface FxMedia {
  type: string;
  url: string;
}

export interface FxQuote {
  url: string;
  text: string;
  author: { screen_name: string };
}

export interface FxPost {
  id: string;
  url: string;
  text: string;
  created_timestamp: number;
  author: { screen_name: string };
  replying_to?: unknown;
  reposted_by?: unknown;
  quote?: FxQuote | null;
  media?: { all?: FxMedia[] } | null;
}

export type TwitterSyncSettings = JournalPartnerSettings;

// ── Timezone & dates ────────────────────────────────────────────────────────

/** `'system'` (or empty) means the device time zone. */
function resolveZone(zone: string): string | undefined {
  const z = (zone ?? '').trim();
  return z === '' || z.toLowerCase() === 'system' ? undefined : z;
}

/** True when `zone` is `system`/empty or an IANA name this runtime accepts. */
export function isValidTimezone(zone: string): boolean {
  const z = resolveZone(zone);
  if (z === undefined) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function wallClock(epochSeconds: number, zone: string): WallClock {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: resolveZone(zone),
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(epochSeconds * 1000))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { y: out.year, mo: out.month, d: out.day, h: out.hour % 24, mi: out.minute, s: out.second };
}

/** `YYYY-MM-DD` of an instant in `zone`. */
export function dateKeyOf(epochSeconds: number, zone: string): string {
  const w = wallClock(epochSeconds, zone);
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/** Today's `YYYY-MM-DD` in `zone`. */
export function todayKey(zone: string, now: Date = new Date()): string {
  return dateKeyOf(Math.floor(now.getTime() / 1000), zone);
}

/** Range allowed for `twitterSyncDays`. */
export const SYNC_DAYS_MIN = 1;
export const SYNC_DAYS_MAX = 14;

/** Clamp a stored/typed day count into the allowed range (non-numbers → 1). */
export function clampSyncDays(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return SYNC_DAYS_MIN;
  return Math.min(SYNC_DAYS_MAX, Math.max(SYNC_DAYS_MIN, n));
}

/** `dateKey` shifted by `days` calendar days (negative = earlier). */
export function addDaysToKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return shifted.toISOString().slice(0, 10);
}

/** The last `days` day keys ending at `endKey`, oldest first. */
export function recentDateKeys(endKey: string, days: number): string[] {
  const n = clampSyncDays(days);
  return Array.from({ length: n }, (_, i) => addDaysToKey(endKey, i - (n - 1)));
}

/**
 * Epoch seconds that is certainly not after the start of `dateKey` in any
 * zone (UTC midnight minus the largest UTC offset, 14h). Used as the "stop
 * paging" bound, so it errs toward fetching one page too many, never too few.
 */
export function dayStartLowerBound(dateKey: string): number {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 1000 - 14 * 3600;
}

/** Timestamp text for an instant, using the plugin's configured format in `zone`. */
export function stampOf(epochSeconds: number, zone: string, format: string): string {
  const w = wallClock(epochSeconds, zone);
  // formatTimestamp reads local getters, so hand it a Date whose local fields
  // equal the wall clock in the target zone.
  return formatTimestamp(format, new Date(w.y, w.mo - 1, w.d, w.h, w.mi, w.s));
}

// ── Fetching ────────────────────────────────────────────────────────────────

/** Why an API call failed, so the UI can say something useful about it. */
export type FxFailureKind = 'http' | 'timeout' | 'network';

/** A failed API call; `status` is set only when `kind` is `http`. */
export class FxRequestError extends Error {
  constructor(
    message: string,
    readonly kind: FxFailureKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FxRequestError';
  }
}

export interface TimelinePage {
  results: FxPost[];
  /** Cursor for the next (older) page; absent/empty when exhausted. */
  bottom?: string;
}

export interface FetchDeps {
  /** Perform a GET and resolve the parsed JSON; reject on a non-200 status. */
  getJson: (url: string) => Promise<unknown>;
  /** Injected so tests do not wait; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry, so the UI can say what is happening. */
  onRetry?: (attempt: number, maxAttempts: number, err: unknown) => void;
  /**
   * Epoch ms after which no further page or retry is started. Whatever was
   * loaded by then is returned as an incomplete result, so a failing API
   * cannot keep the caller waiting or add load to it.
   */
  deadline?: number;
  /** Clock for the deadline; defaults to `Date.now`. */
  now?: () => number;
}

const realSleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

export function timelineUrl(handle: string, cursor?: string): string {
  // No `with_replies`: the plain timeline holds only the user's own posts, so
  // one page reaches back several days instead of about one.
  const base = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/statuses`;
  return cursor ? `${base}?cursor=${encodeURIComponent(cursor)}` : base;
}

/**
 * Profile endpoint. It answers in a fraction of a second and stays up while
 * the timeline endpoint is failing, so it tells "no such account" apart from
 * "the API is having a bad moment". An unknown handle is redirected to
 * GitHub, i.e. the response is not the JSON below.
 */
export function profileUrl(handle: string): string {
  return `https://api.fxtwitter.com/${encodeURIComponent(handle)}`;
}

/** True when a profile response really describes `handle`. */
export function profileMatches(json: unknown, handle: string): boolean {
  const name = (json as { user?: { screen_name?: unknown } } | null | undefined)?.user?.screen_name;
  return typeof name === 'string'
    && name.toLowerCase() === handle.trim().replace(/^@/, '').toLowerCase();
}

function parsePage(json: unknown): TimelinePage {
  const o = (json ?? {}) as { results?: unknown; cursor?: { bottom?: unknown } };
  const results = Array.isArray(o.results) ? (o.results as FxPost[]) : [];
  const bottom = typeof o.cursor?.bottom === 'string' ? o.cursor.bottom : undefined;
  return { results, bottom };
}

async function getPage(url: string, deps: FetchDeps): Promise<TimelinePage> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  let lastErr: unknown;
  // FxTwitter answers 404/500 now and then; a short retry usually clears it.
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return parsePage(await deps.getJson(url));
    } catch (err) {
      lastErr = err;
      if (attempt >= MAX_ATTEMPTS) break;
      const wait = 1000 * attempt;
      // Out of time: another attempt would only add load to an API that is
      // already failing.
      if (deps.deadline !== undefined && now() + wait >= deps.deadline) break;
      deps.onRetry?.(attempt + 1, MAX_ATTEMPTS, err);
      await sleep(wait);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('request failed');
}

/**
 * True when a page already holds a post from before `epoch`, so every later
 * (older) page can be skipped: the timeline is newest-first.
 *
 * Two kinds of entries break the order and must not count: reposts (they
 * carry the original post's old timestamp) and a pinned post at the very top.
 */
export function pageReachesBefore(results: readonly FxPost[], epoch: number): boolean {
  const own = results.filter(p => !p.reposted_by);
  const rest = own.length >= 2 && own[0].created_timestamp < own[1].created_timestamp ? own.slice(1) : own;
  return rest.some(p => p.created_timestamp < epoch);
}

export interface TimelineResult {
  posts: FxPost[];
  /** True when paging provably reached the target date (or the timeline's end). */
  complete: boolean;
  /** Set when a later page failed after retries; `posts` still holds what was loaded. */
  error?: Error;
}

/**
 * Page back through the timeline until a whole page is older than
 * `oldestEpoch` or the timeline ends.
 *
 * The first page failing throws: there is nothing to work with. A later page
 * failing is not fatal: the posts already loaded are returned with
 * `complete: false` and the error, so callers can still write them and must
 * not mark the days as fully synced. The same holds when `deps.deadline`
 * runs out mid-way; running out before anything was loaded throws.
 */
export async function fetchTimeline(
  handle: string,
  oldestEpoch: number,
  deps: FetchDeps,
): Promise<TimelineResult> {
  const posts: FxPost[] = [];
  const now = deps.now ?? Date.now;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (deps.deadline !== undefined && now() >= deps.deadline) {
      if (posts.length === 0) throw new FxRequestError('timeout', 'timeout');
      return { posts, complete: false };
    }
    let res: TimelinePage;
    try {
      res = await getPage(timelineUrl(handle, cursor), deps);
    } catch (err) {
      if (page === 0) throw err;
      return { posts, complete: false, error: err instanceof Error ? err : new Error('request failed') };
    }
    posts.push(...res.results);
    if (res.results.length === 0) {
      // An empty page ends the timeline — but only once something was loaded.
      // An empty first page proves nothing about the days being synced, and
      // marking them would let one hiccup skip them forever.
      return { posts, complete: posts.length > 0 };
    }
    if (!res.bottom) return { posts, complete: true };
    if (pageReachesBefore(res.results, oldestEpoch)) return { posts, complete: true };
    cursor = res.bottom;
  }
  return { posts, complete: false };
}

// ── Filtering ───────────────────────────────────────────────────────────────

/**
 * Posts that are the user's own: no replies, no reposts, and nothing that
 * starts with an @mention (the timeline sometimes omits `replying_to`).
 */
export function isOriginalPost(post: FxPost, handle: string, includeQuotes: boolean): boolean {
  if (post.author?.screen_name?.toLowerCase() !== handle.trim().replace(/^@/, '').toLowerCase()) return false;
  if (post.replying_to || post.reposted_by) return false;
  if (post.text.trimStart().startsWith('@')) return false;
  if (!includeQuotes && post.quote) return false;
  return true;
}

/** Original posts that fall on `dateKey` (in the configured zone), oldest first. */
export function selectPostsForDate(
  posts: readonly FxPost[],
  dateKey: string,
  settings: Pick<TwitterSyncSettings, 'twitterHandle' | 'twitterTimezone' | 'twitterIncludeQuotes'>,
): FxPost[] {
  const seen = new Set<string>();
  return posts
    .filter(p => isOriginalPost(p, settings.twitterHandle, settings.twitterIncludeQuotes))
    .filter(p => dateKeyOf(p.created_timestamp, settings.twitterTimezone) === dateKey)
    .filter(p => (seen.has(p.id) ? false : (seen.add(p.id), true)))
    .sort((a, b) => a.created_timestamp - b.created_timestamp);
}

// ── Rendering ───────────────────────────────────────────────────────────────

/** Marker used to recognise a post that is already in the note. */
export function postLink(post: Pick<FxPost, 'url'>): string {
  return `[↗](${post.url})`;
}

export interface RenderedPost {
  /** Timestamp text in the plugin's format, e.g. `09:55`. */
  stamp: string;
  /** Entry head line followed by tab-indented child lines. */
  lines: string[];
}

export function renderPost(
  post: FxPost,
  settings: Pick<TwitterSyncSettings, 'twitterTimezone' | 'twitterAddTag' | 'timestampFormat'>,
): RenderedPost {
  const stamp = stampOf(post.created_timestamp, settings.twitterTimezone, settings.timestampFormat);
  const textLines = post.text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
  const tag = settings.twitterAddTag ? `${TWITTER_TAG} ` : '';
  const head = `- ${stamp} ${tag}${textLines[0]}`.trimEnd();
  const rest = textLines.slice(1).map(l => (l.trim() ? `\t${l}` : '\t'));
  const lines = [head, ...rest];
  // The source link closes the post text, on its last line.
  const lastIdx = lines.length - 1;
  lines[lastIdx] = `${lines[lastIdx]} ${postLink(post)}`;

  const media = post.media?.all ?? [];
  const photos = media.filter(m => m.type === 'photo').map(m => m.url);
  if (photos.length > 0) {
    const w = photos.length === 1 ? IMAGE_WIDTH_SINGLE : IMAGE_WIDTH_MULTI;
    lines.push('\t' + photos.map(u => `![|${w}](${u})`).join(' '));
  }
  if (media.some(m => m.type === 'video' || m.type === 'gif')) {
    lines.push(`\t[▶ video](${post.url})`);
  }

  // Quote goes last: a `>` line would swallow any plain line that follows it.
  const q = post.quote;
  if (q) {
    let qText = (q.text ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
    if (qText.length > QUOTE_MAX_CHARS) qText = qText.slice(0, QUOTE_MAX_CHARS).trimEnd() + '…';
    const qLines = qText.split('\n').map(l => l.trimEnd());
    while (qLines.length > 0 && !qLines[qLines.length - 1].trim()) qLines.pop();
    const link = `[@${q.author.screen_name}](${q.url})`;
    if (qLines.length > 0) qLines[qLines.length - 1] += ` — ${link}`;
    else qLines.push(link);
    for (const l of qLines) lines.push(l.trim() ? `\t> ${l}` : '\t>');
  }
  return { stamp, lines };
}

// ── Inserting into a note ───────────────────────────────────────────────────

/**
 * Insert one rendered post into the journal section of `content`, before the
 * first existing entry with a later time. With no later entry it goes to the
 * end of the section; with no section at all, the section is created.
 */
export function insertRenderedPost(
  content: string,
  settings: TwitterSyncSettings,
  rendered: RenderedPost,
): string {
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  const formats = getTimestampFormats(settings);
  const newSeconds = timestampToSeconds(rendered.stamp, formats);
  const crlf = content.includes('\r\n');
  const withEol = (ls: string[]) => (crlf ? ls.map(l => l + '\r') : ls);

  if (section && newSeconds !== null) {
    const sectionText = content.slice(section.from, section.to);
    const entries = parseJournalEntries(sectionText, getTimestampPattern(settings));
    const later = entries.find(e => {
      const s = timestampToSeconds(e.timestamp, formats);
      return s !== null && s > newSeconds;
    });
    if (later) {
      const docLines = content.split('\n');
      const sectionStartLine = content.slice(0, section.from).split('\n').length - 1;
      docLines.splice(sectionStartLine + later.lineIndex, 0, ...withEol(rendered.lines));
      return docLines.join('\n');
    }
  }
  return appendToJournalSection(content, settings, rendered.lines.join('\n'));
}

export interface SyncResult {
  content: string;
  /** Posts newly written (already-present ones are skipped). */
  added: number;
  /** Posts that were in range but already in the note. */
  skipped: number;
}

/** Write every post not already in `content`, each at its time position. */
export function applyPostsToContent(
  content: string,
  settings: TwitterSyncSettings,
  posts: readonly FxPost[],
): SyncResult {
  let out = content;
  let added = 0;
  let skipped = 0;
  for (const post of posts) {
    if (out.includes(postLink(post))) {
      skipped++;
      continue;
    }
    out = insertRenderedPost(out, settings, renderPost(post, settings));
    added++;
  }
  return { content: out, added, skipped };
}
