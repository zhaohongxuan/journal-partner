/**
 * Card notes (Zettelkasten-style): one Markdown file per idea.
 *
 * A card is deliberately NOT a journal entry. The journal is a timeline of
 * what happened; a card is an atomic, reusable unit of thought that can be
 * linked to other cards and re-read years later. Both stay plain Markdown, so
 * nothing here depends on Obsidian's own metadata cache for correctness — the
 * parser reads the same subset of YAML the writer produces, and the view layer
 * may still prefer `metadataCache` when it is warm.
 *
 * File layout (see `buildCardMarkdown`):
 *
 *   Cards/20261216-1042 关键词.md
 *   ---
 *   type: insight
 *   tags: [log/code]
 *   source: 《思考，快与慢》p.32
 *   created: 2026-12-16T10:42
 *   daily: "[[2026-12-16]]"
 *   ---
 *   内容…
 *
 *   ## 关联
 *   - [[20261120-0931 知道与做到]]
 *
 * The link section heading is cosmetic: links are read from the whole body, so
 * hand-edited cards (any heading, links inline in the text) still resolve.
 */

export { DEFAULT_CARD_TYPES } from './core/section';

/** Frontmatter keys the plugin writes; anything else in a card is left alone. */
export const CARD_FRONTMATTER_KEYS = ['type', 'tags', 'source', 'created', 'daily'] as const;

export interface CardInput {
  type: string;
  /** Tag chips, with or without the leading `#`. */
  tags: string[];
  source: string;
  /** Link targets (file base names, without `[[ ]]`). */
  links: string[];
  content: string;
  created: Date;
  /** `YYYY-MM-DD` of the journal this card came from. */
  daily?: string;
}

export interface CardNote {
  /** Vault path of the card file. */
  path: string;
  /** `YYYYMMDD-HHmm` — the stable part of the file name. */
  id: string;
  /** Keyword part of the file name; empty when the card has none. */
  title: string;
  type: string;
  /** Tags without the leading `#`. */
  tags: string[];
  source: string;
  /** `YYYY-MM-DDTHH:mm`, as written. */
  created: string;
  /** `YYYY-MM-DD`, or null when the card is not tied to a journal day. */
  daily: string | null;
  /** Body text, frontmatter and link list excluded. */
  content: string;
  /** Outgoing `[[…]]` targets found in the body. */
  links: string[];
}

export interface ParsedCardFile {
  frontmatter: Record<string, string | string[]>;
  body: string;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYYMMDD-HHmm` — sortable, unique to the minute, and human-readable. */
export function cardId(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** `YYYY-MM-DD` for a date. */
export function cardDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `YYYY-MM-DDTHH:mm` — what goes into the `created` property. */
export function cardTimestamp(date: Date): string {
  return `${cardDay(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * A short, filename-safe keyword taken from the card's own words, so a card
 * can be found by its file name alone. Falls back to an empty string.
 */
export function sanitizeCardKeyword(text: string, max = 24): string {
  const firstLine = text
    // Drop embeds / images / link syntax, keep their text.
    .replace(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias?: string) => alias ?? target)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*+]\s+|#{1,6}\s+|>\s*)/, '').trim())
    .find(line => line.length > 0) ?? '';
  // Stop at the first sentence end so the keyword is one thought, not a paragraph.
  // (No lookbehind: iOS WebKit before 16.4 does not support it.)
  const sentence = firstLine.split(/[。！？!?；;]|\.\s/)[0] ?? firstLine;
  const cleaned = sentence
    // Obsidian / OS-forbidden characters in file names.
    .replace(/[\\/:*?"<>|#^[\]{}`*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // A keyword is a label, not a sentence: drop the punctuation it ended on.
    .replace(/[。！？!?；;，,、.：:]+$/, '')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  return Array.from(cleaned).slice(0, max).join('').trim();
}

/** File name for a card: `<id>` plus the keyword when there is one. */
export function cardFileName(id: string, keyword: string): string {
  const clean = keyword.trim();
  return clean.length > 0 ? `${id} ${clean}.md` : `${id}.md`;
}

/** File name with a numeric suffix for a second card in the same minute. */
export function cardFileNameWithSuffix(id: string, keyword: string, suffix: number): string {
  const clean = keyword.trim();
  return clean.length > 0 ? `${id} ${clean}-${suffix}.md` : `${id}-${suffix}.md`;
}

/**
 * Split `20261216-1042 关键词.md` into its id and keyword.
 *
 * A second card written in the same minute carries a `-2` suffix on its
 * keyword. `hasSibling` says whether the un-suffixed name exists next to this
 * one; the suffix is hidden only then, so a keyword that really ends in
 * `-<digits>` (`GPT-2`) is not cut. Without `hasSibling` the name is kept as is.
 */
export function parseCardBaseName(
  baseName: string,
  hasSibling?: (baseName: string) => boolean,
): { id: string; title: string } {
  const name = baseName.replace(/\.md$/i, '');
  const match = /^(\d{8}-\d{4})(?:[ -](.*))?$/.exec(name);
  if (!match) return { id: name, title: '' };
  const title = (match[2] ?? '').trim();
  const dashed = /^(.*)-\d+$/.exec(title);
  const plain = dashed ? dashed[1].trim() : /^\d+$/.test(title) ? '' : null;
  if (plain === null || !hasSibling) return { id: match[1], title };
  const sibling = plain.length > 0 ? `${match[1]} ${plain}.md` : `${match[1]}.md`;
  return { id: match[1], title: hasSibling(sibling) ? plain : title };
}

/** Every `[[target]]` in `text`, in order, without duplicates. */
export function extractWikilinks(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const target = match[1].trim();
    if (target.length === 0 || seen.has(target)) continue;
    seen.add(target);
    found.push(target);
  }
  return found;
}

function yamlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** Tag chips (`#log/code`) → frontmatter tags (`log/code`), deduplicated. */
export function normalizeCardTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().replace(/^#+/, '');
    if (tag.length === 0 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/** A tag with exactly one leading `#`; empty when nothing is left. */
export function toHashTag(raw: string): string {
  const name = raw.trim().replace(/^#+/, '').trim();
  return name.length > 0 ? `#${name}` : '';
}

/** `#a, b  #c` → `['#a', '#b', '#c']`, without duplicates. */
export function parseTagList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[\s,，]+/)) {
    const tag = toHashTag(part);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/**
 * Move from one mode's default tags to the other's: drop the ones the mode
 * being left brought along, add the ones the mode being entered expects.
 * Tags the user picked themselves stay in either case.
 */
export function swapDefaultTags(
  selected: readonly string[],
  leaving: readonly string[],
  entering: readonly string[],
): string[] {
  const gone = new Set(leaving.map(toHashTag).filter(Boolean));
  const kept = selected.map(toHashTag).filter(tag => tag && !gone.has(tag));
  const out: string[] = [];
  for (const tag of [...kept, ...entering.map(toHashTag)]) {
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** What the related-card picker needs to know about one note. */
export interface LinkCandidateSource {
  basename: string;
  /** Extra searchable text: tags and source for a card, the folder for any other note. */
  extra: string;
  /** Newer sorts first. */
  recency: number;
}

/**
 * Notes matching `query`, best first: every space-separated word must appear in
 * the name or the extra text; notes whose *name* contains all of them come
 * before notes that only match through the extra text; newest first within
 * each group. An empty query keeps everything, newest first.
 */
export function matchLinkCandidates<T extends LinkCandidateSource>(items: readonly T[], query: string, limit = 8): T[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: Array<{ item: T; rank: number }> = [];
  for (const item of items) {
    const name = item.basename.toLowerCase();
    if (tokens.length === 0) {
      scored.push({ item, rank: 0 });
      continue;
    }
    const full = `${name} ${item.extra.toLowerCase()}`;
    if (!tokens.every(token => full.includes(token))) continue;
    scored.push({ item, rank: tokens.every(token => name.includes(token)) ? 0 : 1 });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || b.item.recency - a.item.recency)
    .slice(0, limit)
    .map(entry => entry.item);
}

/** The `## 关联` / `## Links` heading used when a card is written. */
export function cardLinksHeading(): string {
  return '关联';
}

/** Full Markdown for a new card file. */
export function buildCardMarkdown(input: CardInput): string {
  const tags = normalizeCardTags(input.tags);
  const lines = [
    '---',
    `type: ${yamlString(input.type)}`,
    `tags: [${tags.map(yamlString).join(', ')}]`,
    `source: ${yamlString(input.source.trim())}`,
    `created: ${cardTimestamp(input.created)}`,
  ];
  if (input.daily) lines.push(`daily: "[[${input.daily}]]"`);
  lines.push('---');

  const body = input.content.replace(/\r\n/g, '\n').trim();
  const links = input.links.map(link => link.trim()).filter(link => link.length > 0);
  const linkSection = links.length > 0
    ? `\n\n## ${cardLinksHeading()}\n\n${links.map(link => `- [[${link}]]`).join('\n')}`
    : '';
  return `${lines.join('\n')}\n\n${body}${linkSection}\n`;
}

/** Split a card file into frontmatter values and body. */
export function parseCardFile(content: string): ParsedCardFile {
  const text = content.replace(/\r\n/g, '\n');
  const frontmatter: Record<string, string | string[]> = {};
  if (!text.startsWith('---')) return { frontmatter, body: text };

  const end = text.indexOf('\n---', 3);
  if (end === -1) return { frontmatter, body: text };
  const block = text.slice(text.indexOf('\n') + 1, end);
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (value.startsWith('[') && value.endsWith(']')) {
      frontmatter[key] = value.slice(1, -1).split(',').map(unquote).filter(item => item.length > 0);
    } else {
      frontmatter[key] = unquote(value);
    }
  }
  const body = text.slice(end + 4).replace(/^\n+/, '');
  return { frontmatter, body };
}

function asString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(', ');
  return value ?? '';
}

function asArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) return value.split(',').map(item => item.trim()).filter(Boolean);
  return [];
}

/**
 * Body without the generated link list — what the card actually says.
 * The list is recognised by its `## ` heading followed only by `- [[…]]` rows.
 */
export function cardContentOnly(body: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+\S/.test(line)) {
      const rest = lines.slice(i + 1);
      const isLinkList = rest.every(row => row.trim().length === 0 || /^-\s*\[\[[^\]]+\]\]\s*$/.test(row));
      if (isLinkList && rest.some(row => row.trim().length > 0)) break;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Build a `CardNote` from a vault path and its file content. */
export function cardFromFile(path: string, content: string): CardNote {
  const { frontmatter, body } = parseCardFile(content);
  const baseName = path.split('/').pop() ?? path;
  const { id, title } = parseCardBaseName(baseName);
  const dailyRaw = asString(frontmatter.daily);
  return {
    path,
    id,
    title,
    type: asString(frontmatter.type),
    tags: normalizeCardTags(asArray(frontmatter.tags)),
    source: asString(frontmatter.source),
    created: asString(frontmatter.created),
    daily: /\d{4}-\d{2}-\d{2}/.exec(dailyRaw)?.[0] ?? null,
    content: cardContentOnly(body),
    links: extractWikilinks(body),
  };
}

/** True when `path` lives inside the card folder. */
export function isCardPath(path: string, folder: string): boolean {
  const clean = folder.replace(/^\/+|\/+$/g, '');
  if (clean.length === 0) return false;
  return path.startsWith(`${clean}/`) && /\.md$/i.test(path);
}

/**
 * Text of the journal entry left behind when a card is created:
 * `#tag 卡片 [[<file name>|<title>]]`. The alias hides the `YYYYMMDD-HHmm`
 * prefix in the timeline while the link still points at the file; tags go
 * first, as in every entry the capture box writes, so the tag filter and stats
 * pick the card up.
 *
 * `title` is the keyword the file was written with — the caller knows it, and
 * a same-minute suffix must not leak into the alias. Without it the title is
 * read back from the file name.
 */
export function cardTraceText(cardBaseName: string, tags: readonly string[] = [], title?: string): string {
  const label = title ?? parseCardBaseName(cardBaseName).title;
  const link = label.length > 0 ? `[[${cardBaseName}|${label}]]` : `[[${cardBaseName}]]`;
  const tagText = tags.map(toHashTag).filter(Boolean).join(' ');
  return `${tagText ? `${tagText} ` : ''}卡片 ${link}`;
}
