/** Pure helpers for the TUI: display text, tag highlighting, tag completion. */
import type { TagCount } from '../journal-store';

const AUDIO_RE = /\.(m4a|mp3|wav|ogg|flac|opus|aac|webm)$/i;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;

/**
 * Shorten Markdown that is noise in a one-line timeline: embeds become
 * `[图片]` / `[录音]`, external images drop the URL. Wiki links keep their `[[ ]]` so they still
 * read as links (an aliased `[[note|alias]]` shows the alias), and the TUI colors them blue.
 */
export function displayText(text: string): string {
  return text
    .replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, (_m, target: string) =>
      AUDIO_RE.test(target.trim()) ? '[录音]' : IMAGE_RE.test(target.trim()) ? '[图片]' : `[${target.trim()}]`)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '[[$2]]')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1');
}

export interface Segment { text: string; tag: boolean; /** A `[[wiki link]]`. */ link?: boolean }

/** Split text into plain / hashtag / wiki-link segments for coloring. */
export function splitTags(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /\[\[[^\]\n]+\]\]|(^|\s)(#[\p{L}\p{N}_/-]+)/gu;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const isLink = match[0].startsWith('[[');
    const start = isLink ? match.index : match.index + match[1].length;
    const piece = isLink ? match[0] : match[2];
    if (start > last) out.push({ text: text.slice(last, start), tag: false });
    out.push(isLink ? { text: piece, tag: false, link: true } : { text: piece, tag: true });
    last = start + piece.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), tag: false });
  return out;
}

const WIDE_RE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/** Approximate terminal columns (CJK and full-width count as two). */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += WIDE_RE.test(char) ? 2 : 1;
  return width;
}

/** Estimated wrapped line count for `text` at `width` columns. */
export function wrappedLines(text: string, width: number): number {
  if (width <= 0) return 1;
  return text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line) / width)), 0);
}

const TOKEN_RE = /(^|\s)(#[\p{L}\p{N}_/-]*)$/u;

/** The `#partial` token at the end of the draft, if the user is typing one. */
export function trailingTagToken(draft: string): string | null {
  const match = TOKEN_RE.exec(draft);
  return match ? match[2] : null;
}

/** Ranked completion candidates for the trailing tag token. */
export function tagCandidates(draft: string, tags: readonly TagCount[], limit = 6): TagCount[] {
  const token = trailingTagToken(draft);
  if (token === null) return [];
  const needle = token.slice(1).toLowerCase();
  const present = new Set(draft.split(/\s+/).filter(word => word.startsWith('#')).map(word => word.toLowerCase()));
  const pool = tags.filter(item => !present.has(item.tag.toLowerCase()) || item.tag.toLowerCase() === token.toLowerCase());
  const prefix = pool.filter(item => item.tag.slice(1).toLowerCase().startsWith(needle));
  const inner = needle
    ? pool.filter(item => !item.tag.slice(1).toLowerCase().startsWith(needle) && item.tag.toLowerCase().includes(needle))
    : [];
  return [...prefix, ...inner]
    .filter(item => item.tag.toLowerCase() !== token.toLowerCase())
    .slice(0, limit);
}

/** Replace the trailing tag token with `tag` followed by a space. */
export function acceptTag(draft: string, tag: string): string {
  return draft.replace(TOKEN_RE, (_m, lead: string) => `${lead}${tag} `);
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** `2026-12-20 周日 · 今天` style label relative to `today`. */
export function dayLabel(dateKey: string, date: Date, today: Date): string {
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startOf(date) - startOf(today)) / 86400000);
  const relative = diff === 0 ? '今天' : diff === -1 ? '昨天' : diff === 1 ? '明天'
    : diff < 0 ? `${-diff} 天前` : `${diff} 天后`;
  return `${dateKey} ${WEEKDAYS[date.getDay()]} · ${relative}`;
}

/** Case-insensitive match on timestamp and body. */
export function matchesFilter(entry: { timestamp: string; text: string }, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  return `${entry.timestamp} ${entry.text}`.toLowerCase().includes(needle);
}
