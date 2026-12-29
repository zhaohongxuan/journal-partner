/**
 * Zero-dependency core: section detection, timestamp parsing and journal
 * entry mutation. Shared by the Obsidian plugin and the CLI; must never
 * import Obsidian or CodeMirror.
 */

import { formatTimestamp, getTimestampPattern, timestampToSeconds } from './time-format';

// ── Types & defaults ────────────────────────────────────────────────────────

/** Card types offered by default; the first one is preselected. */
export const DEFAULT_CARD_TYPES = ['knowledge', 'insight', 'problem', 'story', 'life'];

export interface JournalPartnerSettings {
  /** The heading text that activates the plugin (without # symbols) */
  targetHeading: string;
  /** Heading level: 1 → #, 2 → ##, … */
  headingLevel: number;
  /** Regex pattern whose first match (or capture group 1) is the timestamp */
  timestampPattern: string;
  /** Format used when inserting a timestamp. */
  timestampFormat: string;
  /** Previously used formats retained for detecting existing entries. */
  timestampFormatHistory: string[];
  /** Open the capture view after the workspace finishes loading. */
  openOnStartup: boolean;
  /** Foreground color of the timestamp badge (light theme) */
  timestampColor: string;
  /** Background color of the timestamp badge (light theme) */
  timestampBgColor: string;
  /** Foreground color of the timestamp badge (dark theme) */
  timestampColorDark: string;
  /** Background color of the timestamp badge (dark theme) */
  timestampBgColorDark: string;
  /** When true, editing a timestamp in the editor is blocked */
  readonlyTimestamps: boolean;
  /** When true, pressing Enter inside the journal section auto-inserts a timestamp on the new line */
  autoTimestamp: boolean;
  /** Enable transcription while keeping ordinary audio recording available. */
  sttEnabled: boolean;
  /** OpenAI-compatible audio transcription endpoint (e.g. https://api.openai.com/v1/audio/transcriptions). Empty disables STT. */
  sttEndpoint: string;
  /** Bearer API key sent to the STT endpoint. */
  sttApiKey: string;
  /** Model name passed in the multipart `model` field (e.g. whisper-1, whisper-large-v3). */
  sttModel: string;
  /** ISO-639-1 language hint passed as `language` (e.g. zh, en). Empty lets the model auto-detect. */
  sttLanguage: string;
  /** When true, transcription runs live in ~1.5s chunks while recording (dictation-style). */
  sttRealtime: boolean;
  /** Vault-relative folder for saving audio recordings. Empty uses Obsidian's attachment folder. */
  recordingFolder: string;
  /** Vault-relative folder for saving pasted/uploaded images. Empty uses Obsidian's attachment folder. */
  imageFolder: string;
  /** Keyboard shortcut to submit entry: 'shift+enter' | 'ctrl+enter' | 'alt+enter' | 'ctrl+shift+enter' */
  submitShortcut: string;
  /** Entry display order in the timeline: 'desc' (newest first, default) | 'asc' (oldest first) */
  sortOrder: 'desc' | 'asc';
  timelineTheme: 'bubble' | 'card';
  hideMobileNavbar: boolean;
  /** Preset tags shown in the capture input's quick-tag picker. Each entry is a raw tag token, e.g. '#log/fitness'. */
  presetTags: string[];
  /** Tags auto-selected (shown as chips) every time the capture input opens. Empty = none. Subset of presetTags. */
  defaultTags: string[];
  /** How many journal-derived tags (ranked by frequency + recency) the tag-filter menu shows. 0 = no limit. */
  maxDiaryTags: number;
  /** UI language; system follows the device locale, falling back to English. */
  language: 'system' | 'en' | 'zh';
  /** On mobile, open the capture view in the right sidebar (slide-out drawer) instead of the full editor area. Desktop always uses the sidebar. */
  mobileOpenInSidebar: boolean;
  /** When a capture view opens/activates, focus the input automatically (and raise the on-screen keyboard on mobile). */
  autoFocusInput: boolean;
  /**
   * When the view is at least 900px wide (desktop), pin a side panel with
   * stats, favorites and a random note to the right of the timeline.
   * Off keeps the single-column layout at any width.
   */
  wideLayoutEnabled: boolean;
  /** Desktop: what the ribbon icon and startup open — the sidebar view or the main-area tab. */
  desktopOpenTarget: 'sidebar' | 'home';
  /** Master switch for card notes: off hides the mode, the tab, commands and menu items. */
  cardsEnabled: boolean;
  /** Vault folder holding card notes — one Markdown file per card. */
  cardFolder: string;
  /** Card types offered in the card editor; the first one is preselected. */
  cardTypes: string[];
  /** Tags preselected in card mode, each with its leading `#` (replace `defaultTags` there). */
  cardDefaultTags: string[];
  /** Append a `#标签 卡片 [[…]]` entry to today's Journal when a card is created. */
  cardTraceInJournal: boolean;
  /** Last selected share-card template and optional global signature. */
  shareCardTemplate: 'paper' | 'calendar' | 'night';
  shareCardAuthor: string;
  /** User-favorited journal entries, newest favorited first. */
  favorites: FavoriteEntry[];
  /** Show the random-quote (WeRead highlight) button in the capture input. */
  quoteEnabled: boolean;
  /** WeRead official agent-gateway API key (`wrk-…`). Empty disables the random-quote button. */
  wereadApiKey: string;
  /** Give my highlights that are also popular highlights a higher sampling weight. Others' highlights are never inserted. */
  quoteBoostPopular: boolean;
  /** Extra sampling weight for a popular line (a plain highlight weighs 1; a popular one weighs 1 + this). */
  quotePopularWeight: number;
  /** Books with fewer highlights than this are skipped when picking a book. */
  quoteMinBookHighlights: number;
  /** Ctrl/Cmd+click the quote button to draw another line from the same book. */
  quoteSameBookReroll: boolean;
  /** Tag auto-selected when a random quote is inserted, e.g. `#log/reading`. Empty = none. */
  quoteTag: string;
  /** Template used when inserting a quote. Placeholders: {quote} {title} {author} {chapter} {date} {time} {link} {count}. */
  quoteTemplate: string;
  /** Show the habit check-in card without changing configured habits or entries. */
  habitsEnabled: boolean;
  /** Fold the habit card away once every habit is checked in today. */
  habitAutoHideWhenDone: boolean;
  /** Show today's planning tasks below the habit card. */
  todoEnabled: boolean;
  /** Full Markdown headings delimiting the planning task range. */
  todoStartHeading: string;
  todoEndHeading: string;
  /** Show today's completed tasks in both the timeline and today's TODO. */
  todoShowCompleted: boolean;
  /** Merge today's Journal task entries into today's TODO without copying them. */
  todoIncludeTimelineTasks: boolean;
  /** Habits pinned to the top of the capture timeline. Empty = the module is hidden. */
  habits: HabitConfig[];
  /**
   * Master switch for the frontmatter mirror. Off (default) = check-ins never
   * touch frontmatter and the per-habit property inputs are hidden.
   */
  habitMirrorFrontmatter: boolean;
  /** Master switch for the X (Twitter) sync: off hides the toolbar button and the commands. */
  twitterEnabled: boolean;
  /** How many days the button and the "sync recent" command cover, counting today (1 = today only). */
  twitterSyncDays: number;
  /** X (Twitter) handle whose own posts are synced into the journal, without `@`. Empty disables the sync commands. */
  twitterHandle: string;
  /** Time zone deciding which day a post belongs to and its timestamp. `system` = device zone. Not exposed in settings. */
  twitterTimezone: string;
  /** Sync quote posts too (with the quoted text). Off skips them. */
  twitterIncludeQuotes: boolean;
  /** Put `#twitter` after the timestamp of each synced post. Off by default and not exposed in settings. */
  twitterAddTag: boolean;
}

export const DEFAULT_SETTINGS: JournalPartnerSettings = {
  targetHeading: 'Journal',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
  timestampFormat: 'HH:mm',
  timestampFormatHistory: [],
  openOnStartup: false,
  timestampColor: '#7c3aed',
  timestampBgColor: '#ede9fe',
  timestampColorDark: '#a78bfa',
  timestampBgColorDark: '#2e1065',
  readonlyTimestamps: true,
  autoTimestamp: true,
  sttEnabled: false,
  sttEndpoint: '',
  sttApiKey: '',
  sttModel: 'whisper-1',
  sttLanguage: 'zh',
  sttRealtime: true,
  recordingFolder: '',
  imageFolder: '',
  submitShortcut: 'shift+enter',
  sortOrder: 'desc',
  timelineTheme: 'bubble',
  hideMobileNavbar: false,
  presetTags: ['#log/fitness', '#log/code'],
  defaultTags: [],
  maxDiaryTags: 15,
  language: 'system',
  mobileOpenInSidebar: false,
  autoFocusInput: true,
  wideLayoutEnabled: true,
  desktopOpenTarget: 'sidebar',
  cardsEnabled: true,
  cardFolder: 'Cards',
  cardTypes: [...DEFAULT_CARD_TYPES],
  cardDefaultTags: [],
  cardTraceInJournal: true,
  shareCardTemplate: 'paper',
  shareCardAuthor: '',
  favorites: [],
  // Opt-in: the button is useless without a WeRead API key.
  quoteEnabled: false,
  wereadApiKey: '',
  quoteBoostPopular: true,
  quotePopularWeight: 3,
  quoteMinBookHighlights: 10,
  quoteSameBookReroll: true,
  // Empty by default: a plugin must not silently tag every user's entries.
  quoteTag: '',
  quoteTemplate: '“{quote}” —— {author}《{link}》 {date}',
  todoEnabled: true,
  todoStartHeading: '## Planning',
  todoEndHeading: '## Journal',
  todoShowCompleted: false,
  todoIncludeTimelineTasks: false,
  // Habits are opt-in — with none configured the module stays hidden. Each
  // habit carries its own optional check-in tag.
  habitsEnabled: true,
  // Off by default: hiding a card the user is used to seeing is opt-in.
  habitAutoHideWhenDone: false,
  habits: [],
  // Off by default: writing to a daily note's frontmatter is opt-in.
  habitMirrorFrontmatter: false,
  // Opt-in: with no handle the sync commands only point the user at settings.
  twitterEnabled: false,
  twitterSyncDays: 1,
  twitterHandle: '',
  twitterTimezone: 'system',
  twitterIncludeQuotes: true,
  // No longer exposed in settings, so it is off by default: synced posts carry
  // no tag. A `true` stored by an older build is still honoured.
  twitterAddTag: false,
};

export type Rng = { from: number; to: number };

/** Tag charset shared by `extractTags` and `normalizeTag`: Obsidian accepts
 *  Unicode letters, digits, `_`, `-` and `/` inside a tag. */
const TAG_CHARSET_RE = /^[\p{L}\p{N}_/-]+$/u;

/**
 * Normalise a user-entered tag into its canonical `#tag` form.
 * Accepts `log/reading`, `#log/reading`, ` #log/reading ` and returns
 * `#log/reading`. Returns `''` when the input cannot be a valid Obsidian tag
 * (empty, spaces, punctuation such as `#log reading`).
 */
export function normalizeTag(raw: string): string {
  const body = raw.trim().replace(/^#+/, '').trim();
  if (body.length === 0 || !TAG_CHARSET_RE.test(body)) return '';
  return `#${body}`;
}

/**
 * Extract Obsidian hashtag tokens from entry text. Matches `#tag`,
 * `#parent/child`, `#中文标签`, `#with_underscore`, `#with-dash` — the
 * characters Obsidian treats as valid inside a tag (Unicode letters, digits,
 * `_`, `-`, `/`). Returns tags WITHOUT the leading `#`, so the result can be
 * used directly in a space-separated `data-tags` attribute.
 *
 * A `#` must be preceded by whitespace or line start to count — this skips
 * "C#", `#section` mid-word URLs, and markdown headings (`# ` at line start
 * doesn't match because a space isn't in the tag charset anyway).
 */
export function extractTags(text: string): string[] {
  const out: string[] = [];
  // Built via string so the `/` and `-` inside the tag charset don't trip up
  // literal-regex parsing. Tag charset mirrors Obsidian: Unicode letters,
  // digits, `_`, `-`, `/`.
  const re = new RegExp('(?:^|\\s)#([\\p{L}\\p{N}_/-]+)', 'gu');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const tag = m[1];
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

/** A single parsed timeline entry from the journal section. */
export interface JournalEntry {
  /** Raw timestamp text, e.g. "16:17" */
  timestamp: string;
  /** Body text after the timestamp, may include continuation from indented child lines */
  text: string;
  /** Source line index inside the section (0-based, for stable ordering) */
  lineIndex: number;
  /** Entry type: 'memo' (default) or 'task' (checkbox-based) */
  type?: 'memo' | 'task';
  /** For task entries: whether the task is completed */
  completed?: boolean;
}

/** A single journal entry the user has favorited. */
export interface FavoriteEntry {
  /** Vault-relative path of the daily note backing the entry. */
  filePath: string;
  /** Local-day the entry lives on, 'YYYY-MM-DD'. Also the lookup key for the file. */
  date: string;
  /** Line index of the entry inside its journal section (live lookup key). */
  lineIndex: number;
  /** Timestamp snapshot at favorite time (staleness check + list display). */
  timestamp: string;
  /** Body snapshot at favorite time (staleness check). */
  text: string;
  /** Epoch ms when favorited — used to order the list (newest first). */
  favoritedAt: number;
}

/**
 * One habit pinned to the top of the capture timeline.
 *
 * Completion state is NOT stored here — it is read from today's journal
 * checkbox task (`- [x] HH:MM #log/habit 早起`). See `habits.ts`.
 */
export interface HabitConfig {
  /** Stable id, used as the DOM key. */
  id: string;
  /** Display name; also the text written into the journal entry. */
  label: string;
  /** Lucide icon name (see `HABIT_ICON_CHOICES`). */
  icon: string;
  /** Optional frontmatter property to mirror the state into. '' = leave frontmatter alone. */
  field: string;
  /** Tag added to this habit's check-in entry, e.g. `#log/habit`. '' = no tag. */
  tag: string;
}

// ── Section detection ──────────────────────────────────────────────────────

/**
 * Find the character range occupied by the body of a heading section.
 * Returns null if the heading is not found.
 */
export function findSection(
  doc: string,
  headingName: string,
  headingLevel: number,
): Rng | null {
  const prefix = '#'.repeat(headingLevel) + ' ';
  const lines = doc.split('\n');
  let charOffset = 0;
  let startOffset = -1;

  for (const line of lines) {
    if (startOffset === -1) {
      if (
        line.startsWith(prefix) &&
        line.slice(prefix.length).trim() === headingName
      ) {
        // Section body starts on the next line
        startOffset = charOffset + line.length + 1;
      }
    } else {
      // A heading of the same level or higher ends the section
      const m = line.match(/^(#+)\s/);
      if (m && m[1].length <= headingLevel) {
        return { from: startOffset, to: charOffset };
      }
    }
    charOffset += line.length + 1;
  }

  return startOffset === -1 ? null : { from: startOffset, to: doc.length };
}

/**
 * Collect the document character ranges that contain timestamp text inside
 * the target section.
 */
export function getTimestampRanges(
  doc: string,
  settings: JournalPartnerSettings,
): Rng[] {
  const section = findSection(
    doc,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return [];

  // Match optional list-marker prefix with optional checkbox, then capture the timestamp
  // Handles both:
  // - Memo: `- HH:MM text`
  // - Task: `- [ ] HH:MM text` or `- [x] HH:MM text`
  const linePattern = new RegExp(
    `^(?:[-*+]\\s+(?:\\[[\\sxX]\\]\\s+)?)?(${getTimestampPattern(settings)})(?=\\s|$)`,
  );

  const sectionText = doc.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  const result: Rng[] = [];
  let offset = section.from;

  for (const line of lines) {
    const m = linePattern.exec(line);
    if (m?.[1] !== undefined) {
      const prefixLen = m[0].length - m[1].length;
      const from = offset + (m.index ?? 0) + prefixLen;
      result.push({ from, to: from + m[1].length });
    }
    offset += line.length + 1; // +1 for the newline character
  }

  return result;
}

/** Generate a timestamp string for the current local time. */
export function generateTimestamp(format = 'HH:mm', date?: Date): string {
  return formatTimestamp(format, date);
}

// ── Capture-view helpers ───────────────────────────────────────────────────

/**
 * Parse the body of a journal section into ordered timeline entries.
 *
 * Rules:
 * - Top-level list items (`- HH:MM ...`, `* HH:MM ...`, `+ HH:MM ...`) become entries
 * - Indented continuation lines (any leading whitespace) are appended to the
 *   previous entry's text, joined with a space — supports markdown soft breaks
 *   produced by `buildEntryLine` for multi-line input
 * - Lines without a timestamp at the top level are skipped
 */
/**
 * Parse the body of a journal section into ordered timeline entries.
 *
 * Rules:
 * - Top-level list items (`- HH:MM ...`, `* HH:MM ...`, `+ HH:MM ...`) become entries
 * - Indented continuation lines (any leading whitespace) are appended to the
 *   previous entry's text, joined with a newline so the markdown renderer
 *   sees the original structure (soft breaks, lists, etc.)
 * - Lines without a timestamp at the top level are skipped
 */
export function parseJournalEntries(
  sectionText: string,
  pattern: string,
): JournalEntry[] {
  // Match list items with optional checkbox: `- [ ] ...`, `- [x] ...`, or `- ...`
  // Format 1 (new): `- [ ] HH:MM text` or `- [x] HH:MM text`
  // Format 2 (legacy): `- HH:MM [ ] text` or `- HH:MM [x] text`
  // Format 3 (memo): `- HH:MM text`
  const taskListRe = /^[-*+]\s+\[([ xX])\]\s+(.*)$/;
  const tsRe = new RegExp(`^[-*+]\\s+(${pattern})\\s+(.*)$`);
  const legacyTaskRe = /^\s*\[([ xX])\]\s*(.*)$/;

  // Normalize line endings (CRLF / lone CR → LF). Otherwise a trailing "\r"
  // breaks the `(.*)$` anchor below — `.` won't match CR and `$` (no `m`
  // flag) won't anchor before it, so every entry silently fails to parse on
  // Windows/iCloud-synced files.
  const lines = sectionText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const entries: JournalEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // Indented line → continuation of previous entry. Strip the 2-space
    // continuation indent that buildEntryLine adds, but preserve the rest
    // (including a trailing soft-break "  ") so MarkdownRenderer sees the
    // original line structure.
    if (entries.length > 0 && /^\s+\S/.test(raw)) {
      const cont = raw.replace(/^\s{0,2}/, '');
      entries[entries.length - 1].text += '\n' + cont;
      continue;
    }

    // Try to match new task format first: `- [ ] HH:MM text`
    const taskMatch = taskListRe.exec(raw);
    if (taskMatch) {
      const checkbox = taskMatch[1];
      const content = taskMatch[2];
      // Extract timestamp from the rest of content
      const tsMatch = new RegExp(`^(${pattern})\\s+(.*)$`).exec(content);
      if (tsMatch) {
        entries.push({
          timestamp: tsMatch[1],
          // The body is the final capture even when the advanced pattern has groups.
          text: tsMatch[tsMatch.length - 1],
          lineIndex: i,
          type: 'task',
          completed: checkbox.toLowerCase() === 'x',
        });
        continue;
      }
    }

    // Try to match memo/legacy task format: `- HH:MM text`
    const m = tsRe.exec(raw);
    if (!m) continue;

    const content = m[m.length - 1];
    // Check for legacy task format: `HH:MM [ ] text` or `HH:MM [x] text`
    const legacyMatch = legacyTaskRe.exec(content);

    if (legacyMatch) {
      // This is a legacy task entry
      const checkbox = legacyMatch[1];
      const taskText = legacyMatch[2];
      entries.push({
        timestamp: m[1],
        text: taskText,
        lineIndex: i,
        type: 'task',
        completed: checkbox.toLowerCase() === 'x',
      });
    } else {
      // Regular memo entry
      entries.push({
        timestamp: m[1],
        text: content,
        lineIndex: i,
        type: 'memo',
      });
    }
  }

  return entries;
}

/**
 * Sort parsed journal entries by timestamp, respecting the configured
 * direction. Ties (identical timestamps) break by source line order scaled
 * to the direction: descending puts the most recently typed entry on top,
 * ascending keeps insertion order.
 *
 * `order === 'desc'` reproduces the previous hard-coded behaviour exactly.
 */
export function sortJournalEntries<T extends { timestamp: string; lineIndex: number }>(
  entries: readonly T[],
  order: 'asc' | 'desc',
  formats: readonly string[] = [],
): T[] {
  const dir = order === 'asc' ? 1 : -1;
  return [...entries].sort((a, b) => {
    const aSeconds = timestampToSeconds(a.timestamp, formats);
    const bSeconds = timestampToSeconds(b.timestamp, formats);
    // Keep unknown manual-regex timestamps after known times in ascending
    // order; compare two unknowns lexically, preserving the legacy fallback.
    const cmp = aSeconds !== null && bSeconds !== null
      ? aSeconds - bSeconds
      : aSeconds !== null ? -1
        : bSeconds !== null ? 1
          : a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;
    if (cmp !== 0) return cmp * dir;
    return (a.lineIndex - b.lineIndex) * dir;
  });
}

/**
 * Construct a task entry line to append to the section.
 *
 * Format: `- [ ] HH:MM text` (incomplete) or `- [x] HH:MM text` (completed)
 * This matches Obsidian's native task checkbox syntax.
 */
export function buildTaskLine(text: string, ts: string, completed: boolean, marker = '-'): string {
  const checkbox = completed ? '[x]' : '[ ]';
  const trimmed = text.trim();
  if (trimmed.length === 0) return `${marker} ${checkbox} ${ts} `;

  const parts = trimmed.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (parts.length === 1) {
    return `${marker} ${checkbox} ${ts} ${parts[0]}`;
  }

  const head = `${marker} ${checkbox} ${ts} ${parts[0]}  `;
  const tail = parts
    .slice(1)
    .map((line, idx) =>
      idx === parts.length - 2 ? `  ${line}` : `  ${line}  `,
    );
  return [head, ...tail].join('\n');
}

/**
 * Construct a journal entry line to append to the section.
 *
 * Single-line input becomes `- HH:MM text`.
 * Multi-line input uses markdown soft-breaks (two trailing spaces) so the
 * entry stays inside the same list item:
 *
 *   - 16:17 first line
 *     second line
 *     third line
 *
 * Each line (except possibly the last) ends with two spaces to render as a
 * soft break in markdown. Continuation lines are indented with two spaces so
 * they belong to the same list item.
 */
export function buildEntryLine(text: string, ts: string, marker = '-'): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return `${marker} ${ts} `;

  const parts = trimmed.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (parts.length === 1) {
    return `${marker} ${ts} ${parts[0]}`;
  }

  const head = `${marker} ${ts} ${parts[0]}  `;
  const tail = parts
    .slice(1)
    .map((line, idx) =>
      idx === parts.length - 2 ? `  ${line}` : `  ${line}  `,
    );
  return [head, ...tail].join('\n');
}

/**
 * The three layouts a journal entry head can take. Kept in one place so the
 * delete / edit / remove-audio functions recognise exactly what
 * `parseJournalEntries` recognises.
 */
interface ParsedEntryHead {
  kind: 'memo' | 'task';
  /** List marker: '-', '*' or '+'. */
  marker: string;
  /** Raw timestamp text (e.g. "08:37"). */
  timestamp: string;
  /** Remaining body text after the timestamp (for a legacy task, after its checkbox). */
  text: string;
  /** Task completion state (only meaningful for `kind === 'task'`). */
  completed: boolean;
  /** True when the checkbox sits AFTER the timestamp (`- 08:37 [ ] …`, legacy layout). */
  legacyTask: boolean;
}

/**
 * Parse a single line as an entry head, or return `null` when it isn't one
 * (continuation line, blank line, unrelated text…).
 *
 * Supported layouts (mirrors `parseJournalEntries`):
 * - `- HH:MM text`               memo
 * - `- [ ] HH:MM text`           current task (also `[x]`)
 * - `- HH:MM [ ] text`           legacy task (also `[x]`)
 */
function parseEntryHeadLine(line: string, pattern: string): ParsedEntryHead | null {
  // Tolerate CRLF files: `$` does not anchor before a lone trailing `\r`, so
  // strip it before matching (the caller keeps the original line for offsets).
  const probe = line.endsWith('\r') ? line.slice(0, -1) : line;

  // Current task layout: marker + checkbox + timestamp + body.
  const newTaskRe = new RegExp(
    `^([-*+])\\s+\\[([ xX])\\]\\s+(${pattern})(?=\\s|$)(?:\\s+(.*))?$`,
  );
  const newTask = newTaskRe.exec(probe);
  if (newTask) {
    return {
      kind: 'task',
      marker: newTask[1],
      completed: newTask[2].toLowerCase() === 'x',
      timestamp: newTask[3],
      text: newTask[newTask.length - 1] ?? '',
      legacyTask: false,
    };
  }

  // Memo layout, or legacy task layout (checkbox after the timestamp).
  const memoRe = new RegExp(
    `^([-*+])\\s+(${pattern})(?=\\s|$)(?:\\s+(.*))?$`,
  );
  const memo = memoRe.exec(probe);
  if (!memo) return null;

  const body = memo[memo.length - 1] ?? '';
  const legacyTask = /^\[([ xX])\]\s*(.*)$/.exec(body);
  if (legacyTask) {
    return {
      kind: 'task',
      marker: memo[1],
      completed: legacyTask[1].toLowerCase() === 'x',
      timestamp: memo[2],
      text: legacyTask[2],
      legacyTask: true,
    };
  }
  return {
    kind: 'memo',
    marker: memo[1],
    timestamp: memo[2],
    text: body,
    completed: false,
    legacyTask: false,
  };
}

/**
 * Build a task entry using the **legacy** layout `- HH:MM [ ] text`, preserving
 * a legacy task's shape when it is edited (otherwise editing would silently
 * convert it to the current `- [ ] HH:MM text` layout).
 */
function buildLegacyTaskLine(
  text: string,
  ts: string,
  completed: boolean,
  marker = '-',
): string {
  const checkbox = completed ? '[x]' : '[ ]';
  const trimmed = text.trim();
  if (trimmed.length === 0) return `${marker} ${ts} ${checkbox}`;

  const parts = trimmed.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (parts.length === 1) return `${marker} ${ts} ${checkbox} ${parts[0]}`;

  const head = `${marker} ${ts} ${checkbox} ${parts[0]}  `;
  const tail = parts
    .slice(1)
    .map((line, idx) =>
      idx === parts.length - 2 ? `  ${line}` : `  ${line}  `,
    );
  return [head, ...tail].join('\n');
}

/**
 * Append a built entry line to the journal section of `content`.
 *
 * - If the section exists, the line is inserted at the section's end (just
 *   before the next heading of the same/higher level, or end-of-file).
 * - If the section does not exist, the heading + line are appended to the
 *   end of the document.
 *
 * Whitespace handling: the result always has exactly one trailing newline
 * after the inserted line, and no duplicated blank lines stacked at the
 * insertion point.
 */
export function appendToJournalSection(
  content: string,
  settings: JournalPartnerSettings,
  line: string,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );

  if (!section) {
    // Section absent — create it at the end of the document
    const prefix = '#'.repeat(settings.headingLevel) + ' ' + settings.targetHeading;
    const sep = content.length === 0 || content.endsWith('\n') ? '' : '\n';
    const headingBlock = `${sep}\n${prefix}\n${line}\n`;
    return content + headingBlock;
  }

  // Section exists — insert just before section.to.
  // Trim any trailing blank-line run at the insertion point so we don't
  // accumulate empty lines on every append.
  const before = content.slice(0, section.to);
  const after = content.slice(section.to);

  const beforeTrimmed = before.replace(/\n+$/, '');
  const insertion = `\n${line}\n`;

  if (after.length === 0) {
    return beforeTrimmed + insertion;
  }
  // `after` starts at the next heading line — prepend a blank-line separator
  return beforeTrimmed + insertion + '\n' + after;
}

// ── Entry mutation helpers (delete / extract embedded audio) ───────────────

/** Recognized audio file extensions for the "delete-with-audio" feature. */
const AUDIO_EXT_RE = /\.(m4a|mp3|wav|ogg|flac|opus|aac|webm)$/i;

/**
 * Extract the vault-relative paths of all audio attachments wiki-embedded in
 * an entry's body text. Picks up `![[Assets/audio/x.m4a]]`, optional
 * `|alias`/`|size` segments are tolerated; the alias is stripped.
 *
 * Non-audio embeds (images, PDFs, other notes) are ignored, so this is safe
 * to call on any entry text.
 */
export function extractAudioEmbeds(text: string): string[] {
  const out: string[] = [];
  const re = /!\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const path = m[1].trim();
    if (path.length > 0 && AUDIO_EXT_RE.test(path)) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Remove one entry (identified by its `lineIndex` within the section body)
 * from the given full document content.
 *
 * Behaviour:
 * - Locates the journal section via `findSection`
 * - Deletes the head line at `lineIndex` *plus* any immediately following
 *   continuation lines (lines that start with whitespace + non-whitespace),
 *   matching the rule in `parseJournalEntries`
 * - Returns the new content. If the section is missing or `lineIndex` is
 *   out of range / not a valid entry head, returns the original content
 *   unchanged.
 *
 * Whitespace handling: we slice on full-line boundaries so the surrounding
 * document is left clean — no orphan blank lines accumulate.
 */
export function deleteEntryFromSection(
  content: string,
  settings: JournalPartnerSettings,
  lineIndex: number,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  // Validate that the target line is an entry head, not a continuation or
  // unrelated line — avoids "deleting from the middle of a multi-line memo".
  // Uses the shared parser so task layouts (`- [ ] HH:MM`, `- HH:MM [ ]`) are
  // recognised exactly like `parseJournalEntries` does.
  if (!parseEntryHeadLine(lines[lineIndex], getTimestampPattern(settings))) return content;

  // Find end (exclusive) of the entry: head + continuation lines.
  let end = lineIndex + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) {
    end++;
  }

  // Compute character offsets within the section body, then translate to
  // full-document offsets.
  let charStart = 0;
  for (let i = 0; i < lineIndex; i++) {
    charStart += lines[i].length + 1; // +1 for newline
  }
  let charEnd = charStart;
  for (let i = lineIndex; i < end; i++) {
    charEnd += lines[i].length + 1;
  }
  // If the entry ran to the very last line (no trailing newline), pull back
  // the +1 we over-counted on that last line.
  if (end === lines.length) {
    charEnd -= 1;
    // And also chew up the newline preceding the entry, if any, so we don't
    // leave a trailing blank line in the section body.
    if (charStart > 0 && sectionText[charStart - 1] === '\n') {
      charStart -= 1;
    }
  }

  const absStart = section.from + charStart;
  const absEnd = section.from + charEnd;
  return content.slice(0, absStart) + content.slice(absEnd);
}

/**
 * Replace the body of one entry (identified by its `lineIndex` within the
 * section body) with `newText`, preserving the original list marker and
 * timestamp.
 *
 * Behaviour mirrors `deleteEntryFromSection` for locating the entry head +
 * continuation lines; instead of dropping them, the whole block is replaced
 * by a rebuilt block produced via `buildEntryLine` (using the original
 * marker). Returns the new content, or the original content unchanged if the
 * section is missing / `lineIndex` is out of range / not a valid entry head
 * (e.g. the file changed under us).
 */
export function editEntryInSection(
  content: string,
  settings: JournalPartnerSettings,
  lineIndex: number,
  newText: string,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  // Extract the original list marker + timestamp + entry kind from the head
  // line so the rebuilt entry keeps the surrounding list style, the task type
  // and its completion state.
  const head = parseEntryHeadLine(lines[lineIndex], getTimestampPattern(settings));
  if (!head) return content;
  const marker = head.marker;
  const ts = head.timestamp;

  // Find end (exclusive) of the entry: head + continuation lines.
  let end = lineIndex + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) {
    end++;
  }

  // Rebuild with the same layout: task → task (checkbox preserved), memo → memo.
  const replacement = head.kind === 'task'
    ? head.legacyTask
      ? buildLegacyTaskLine(newText, ts, head.completed, marker)
      : buildTaskLine(newText, ts, head.completed, marker)
    : buildEntryLine(newText, ts, marker);
  const newLines = [
    ...lines.slice(0, lineIndex),
    ...replacement.split('\n'),
    ...lines.slice(end),
  ];
  const newSectionText = newLines.join('\n');
  return content.slice(0, section.from) + newSectionText + content.slice(section.to);
}

/**
 * Toggle the completion state of a task entry (identified by its `lineIndex`
 * within the section body) by flipping its checkbox marker in place.
 *
 * Handles both entry layouts:
 * - New:    `- [ ] HH:MM text`  ⇄  `- [x] HH:MM text`
 * - Legacy: `- HH:MM [ ] text`  ⇄  `- HH:MM [x] text`
 *
 * Returns the new content, or the original content unchanged if the section is
 * missing / `lineIndex` is out of range / the line isn't a recognised task
 * head (e.g. the file changed under us).
 */
export function toggleTaskInSection(
  content: string,
  settings: JournalPartnerSettings,
  lineIndex: number,
  completed: boolean,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const box = completed ? '[x]' : '[ ]';
  const line = lines[lineIndex];
  const pattern = getTimestampPattern(settings);
  if (parseEntryHeadLine(line, pattern)?.kind !== 'task') return content;

  // New format: `- [ ] HH:MM text` → replace the checkbox right after marker.
  const newRe = /^([-*+]\s+)\[[ xX]\](\s+.*)$/;
  const legacyRe = new RegExp(
    `^([-*+]\\s+(?:${pattern})\\s+)\\[[ xX]\\](\\s*.*)$`,
  );

  let updated: string;
  const newMatch = newRe.exec(line);
  if (newMatch) {
    updated = `${newMatch[1]}${box}${newMatch[2]}`;
  } else {
    const legacyMatch = legacyRe.exec(line);
    if (!legacyMatch) return content;
    updated = `${legacyMatch[1]}${box}${legacyMatch[legacyMatch.length - 1]}`;
  }

  const newLines = [
    ...lines.slice(0, lineIndex),
    updated,
    ...lines.slice(lineIndex + 1),
  ];
  const newSectionText = newLines.join('\n');
  return content.slice(0, section.from) + newSectionText + content.slice(section.to);
}

/**
 * Strip all audio wiki-embeds from one entry, in place inside the section,
 * leaving the rest of the entry's text intact.
 *
 * Used by the "仅删除录音文件" context-menu action: the user wants to keep
 * the typed memo but jettison the recording. The function:
 * 1. Locates the entry head at `lineIndex` (returns content unchanged if
 *    that line isn't a valid entry head, mirroring `deleteEntryFromSection`)
 * 2. Walks head + continuation lines, removing `![[*.m4a]]` etc. tokens
 * 3. Collapses whitespace left behind by removals so the rendered output
 *    doesn't have double spaces or a dangling separator
 *
 * Returns the new document content. Non-audio embeds are preserved.
 */
export function removeAudioEmbedsFromEntry(
  content: string,
  settings: JournalPartnerSettings,
  lineIndex: number,
): string {
  const section = findSection(
    content,
    settings.targetHeading,
    settings.headingLevel,
  );
  if (!section) return content;

  const sectionText = content.slice(section.from, section.to);
  const lines = sectionText.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  // Validate via the shared parser so task layouts are recognised too.
  if (!parseEntryHeadLine(lines[lineIndex], getTimestampPattern(settings))) return content;

  // Find inclusive range of this entry: head + continuation lines.
  let end = lineIndex + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) {
    end++;
  }

  // Audio-embed regex: must match the same shape as extractAudioEmbeds.
  const audioEmbedRe = /!\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  const timestampHeadRe = new RegExp(
    `^[-*+]\\s+(?:\\[[ xX]\\]\\s+)?(${getTimestampPattern(settings)})(?=\\s|$)`,
  );

  let changed = false;
  for (let i = lineIndex; i < end; i++) {
    const before = lines[i];
    const after = before.replace(audioEmbedRe, (full, path: string) => {
      if (AUDIO_EXT_RE.test(path.trim())) {
        changed = true;
        return '';
      }
      return full;
    });
    if (after === before) continue;
    // Tidy up: collapse internal double spaces and trim trailing spaces
    // left where the embed used to sit. Keep markdown soft-break "  "
    // intact at line end (parseJournalEntries relies on it).
    // A custom timestamp can contain literal spaces. Preserve its head,
    // and preserve continuation indentation, while tidying only the body.
    const prefix = i === lineIndex
      ? timestampHeadRe.exec(before)?.[0] ?? ''
      : /^\s*/.exec(before)?.[0] ?? '';
    let tidy = prefix + after.slice(prefix.length).replace(/[^\S\n]{2,}/g, ' ');
    // Restore intentional soft-break (two trailing spaces) if the line
    // was originally a non-final continuation row in a multi-line entry.
    const wasSoftBreak = /[^\S\n] {2}$/.test(before) || / {2}$/.test(before);
    if (wasSoftBreak && !/ {2}$/.test(tidy)) {
      tidy = tidy.replace(/\s+$/, '') + '  ';
    } else {
      tidy = tidy.replace(/[^\S\n]+$/, '');
    }
    lines[i] = tidy;
  }

  if (!changed) return content;

  // Edge case: if the head line is now just `- HH:MM` with no body, that's
  // still a valid (empty) entry — leave it. parseJournalEntries will show
  // it with an empty bubble, which matches the user's expectation: they
  // explicitly asked to keep the memo.

  const newSection = lines.join('\n');
  return content.slice(0, section.from) + newSection + content.slice(section.to);
}
