/**
 * File-backed journal operations shared by the TUI and the one-shot commands.
 * Every mutation re-reads the note, verifies the target entry is unchanged,
 * and commits atomically with an mtime check.
 */
import { unwatchFile, watchFile, type Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  appendToJournalSection, buildEntryLine, buildTaskLine, deleteEntryFromSection,
  editEntryInSection, extractTags, findSection, generateTimestamp,
  parseJournalEntries, toggleTaskInSection,
  type JournalEntry, type JournalPartnerSettings,
} from '../core/section';
import { getTimestampPattern } from '../core/time-format';
import {
  addPlanningTodo, deleteDailyTodo, parseDailyTodos, setDailyTodoCompleted, setDailyTodoText, type DailyTodo,
} from '../todos';
import type { CliConfig } from './config';
import { buildObsidianUrl, openUrl } from './obsidian';
import { dailyNotePath, formatDateKey } from './vault';
import { commit, readSnapshot } from './write';

export interface TagCount { tag: string; count: number }

/** The fields that identify an entry on disk. */
export type EntryRef = Pick<JournalEntry, 'lineIndex' | 'timestamp' | 'text'>;

export interface DayView {
  date: Date;
  dateKey: string;
  filePath: string;
  relativePath: string;
  exists: boolean;
  entries: JournalEntry[];
  /** Today's TODO tray: `## Planning` tasks (plus timeline tasks when enabled). Empty when the TODO module is off. */
  todos: DailyTodo[];
}

/** The entry changed on disk between display and mutation. */
export class StaleEntryError extends Error {
  constructor() {
    super('这条记录在别处被改动过，已刷新，请重试');
    this.name = 'StaleEntryError';
  }
}

export interface JournalStore {
  readonly settings: JournalPartnerSettings;
  load(date: Date): Promise<DayView>;
  /** Append a new entry stamped with the current time; returns the timestamp. */
  append(date: Date, text: string, task: boolean): Promise<string>;
  setCompleted(view: DayView, entry: EntryRef, completed: boolean): Promise<void>;
  edit(view: DayView, entry: EntryRef, text: string): Promise<void>;
  remove(view: DayView, entry: EntryRef): Promise<void>;
  /** Add an open task under the planning heading (created if missing). */
  addTodo(date: Date, text: string): Promise<void>;
  setTodoCompleted(view: DayView, todo: DailyTodo, completed: boolean): Promise<void>;
  /** Replace a TODO's text (single line), keeping its checkbox and timestamp. */
  editTodo(view: DayView, todo: DailyTodo, text: string): Promise<void>;
  removeTodo(view: DayView, todo: DailyTodo): Promise<void>;
  tags(): Promise<TagCount[]>;
  /** Call `onChange` when the file's mtime changes; returns an unsubscribe. */
  watch(filePath: string, onChange: () => void): () => void;
}

/** Walk markdown files in a vault, bounded so huge vaults stay fast. */
async function collectMarkdown(root: string, limit = 2000): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (out.length >= limit) return;
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.md')) out.push(full);
    }
  }
  await walk(root);
  return out;
}

/** Hashtags across the vault, most frequent first. */
export async function historicalTags(vault: string): Promise<TagCount[]> {
  const counts = new Map<string, number>();
  for (const file of await collectMarkdown(vault)) {
    let content: string;
    try { content = (await readSnapshot(file)).content; } catch { continue; }
    for (const tag of extractTags(content)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag: `#${tag}`, count }));
}

export interface FileStoreOptions {
  vault: string;
  config: CliConfig;
  settings: JournalPartnerSettings;
  /** Compute changes but never write. */
  dryRun?: boolean;
  /** Send new entries through the running Obsidian instead of writing the file. */
  viaObsidian?: boolean;
  now?: () => Date;
}

export function createFileStore(options: FileStoreOptions): JournalStore {
  const { vault, config, settings } = options;
  const now = options.now ?? (() => new Date());
  const pattern = getTimestampPattern(settings);
  let tagCache: Promise<TagCount[]> | null = null;

  const entriesOf = (content: string): JournalEntry[] => {
    const section = findSection(content, settings.targetHeading, settings.headingLevel);
    return section ? parseJournalEntries(content.slice(section.from, section.to), pattern) : [];
  };

  const stamp = (date: Date): string => {
    try {
      return generateTimestamp(settings.timestampFormat, date);
    } catch {
      return generateTimestamp('HH:mm', date);
    }
  };

  const mutateEntry = async (
    view: DayView,
    entry: EntryRef,
    change: (content: string) => string,
  ): Promise<void> => {
    const snapshot = await readSnapshot(view.filePath);
    const current = entriesOf(snapshot.content).find(item => item.lineIndex === entry.lineIndex);
    if (!current || current.timestamp !== entry.timestamp || current.text !== entry.text) {
      throw new StaleEntryError();
    }
    const next = change(snapshot.content);
    if (next === snapshot.content) throw new StaleEntryError();
    if (!options.dryRun) await commit(view.filePath, next, snapshot.mtimeMs);
  };

  /** The todos.ts helpers re-validate the task against a fresh parse and throw when it moved or changed. */
  const mutateTodo = async (view: DayView, change: (content: string) => string): Promise<void> => {
    const snapshot = await readSnapshot(view.filePath);
    let next: string;
    try {
      next = change(snapshot.content);
    } catch {
      throw new StaleEntryError();
    }
    if (next === snapshot.content) return;
    if (!options.dryRun) await commit(view.filePath, next, snapshot.mtimeMs);
  };

  return {
    settings,

    async load(date) {
      const filePath = dailyNotePath(vault, date, config);
      const snapshot = await readSnapshot(filePath);
      return {
        date,
        dateKey: formatDateKey(date),
        filePath,
        relativePath: path.relative(vault, filePath),
        exists: snapshot.mtimeMs !== null,
        entries: entriesOf(snapshot.content),
        todos: settings.todoEnabled ? parseDailyTodos(snapshot.content, settings) : [],
      };
    },

    async append(date, text, task) {
      const timestamp = stamp(now());
      if (options.viaObsidian) {
        if (formatDateKey(date) !== formatDateKey(now())) {
          throw new Error('--via obsidian 只能写入今天');
        }
        if (!options.dryRun) openUrl(buildObsidianUrl(task ? `[ ] ${text}` : text, timestamp));
        return timestamp;
      }
      const line = task ? buildTaskLine(text, timestamp, false, '-') : buildEntryLine(text, timestamp, '-');
      const filePath = dailyNotePath(vault, date, config);
      const snapshot = await readSnapshot(filePath);
      const next = appendToJournalSection(snapshot.content, settings, line);
      if (!options.dryRun) await commit(filePath, next, snapshot.mtimeMs);
      return timestamp;
    },

    setCompleted(view, entry, completed) {
      return mutateEntry(view, entry,
        content => toggleTaskInSection(content, settings, entry.lineIndex, completed));
    },

    edit(view, entry, text) {
      return mutateEntry(view, entry,
        content => editEntryInSection(content, settings, entry.lineIndex, text));
    },

    remove(view, entry) {
      return mutateEntry(view, entry,
        content => deleteEntryFromSection(content, settings, entry.lineIndex));
    },

    async addTodo(date, text) {
      const filePath = dailyNotePath(vault, date, config);
      const snapshot = await readSnapshot(filePath);
      const next = addPlanningTodo(snapshot.content, text, settings.todoStartHeading, settings.todoEndHeading);
      if (!options.dryRun) await commit(filePath, next, snapshot.mtimeMs);
    },

    setTodoCompleted(view, todo, completed) {
      return mutateTodo(view, content => setDailyTodoCompleted(content, todo, completed, settings));
    },

    editTodo(view, todo, text) {
      return mutateTodo(view, content => setDailyTodoText(content, todo, text, settings));
    },

    removeTodo(view, todo) {
      return mutateTodo(view, content => deleteDailyTodo(content, todo, settings));
    },

    tags() {
      if (tagCache === null) tagCache = historicalTags(vault).catch(() => []);
      return tagCache;
    },

    watch(filePath, onChange) {
      const listener = (current: Stats, previous: Stats): void => {
        if (current.mtimeMs !== previous.mtimeMs) onChange();
      };
      watchFile(filePath, { interval: 1000, persistent: false }, listener);
      return () => unwatchFile(filePath, listener);
    },
  };
}
