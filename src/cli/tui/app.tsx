/**
 * Journal Partner TUI (Ink). A modal, neovim-style day view:
 * header · timeline window · compose line · completion row · status line · key hints.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Spacer, Text, useApp, useInput, useWindowSize, type BoxProps, type Key } from 'ink';
import { sortJournalEntries, type JournalEntry } from '../../core/section';
import { getTimestampFormats } from '../../core/time-format';
import type { DayView, EntryRef, JournalStore, TagCount } from '../journal-store';
import type { DailyTodo } from '../../todos';
import type { TuiConfig } from '../config';
import type { RowColors } from '../terminal-theme';
import { addDays } from '../vault';
import {
  acceptTag, dayLabel, displayText, matchesFilter,
  splitTags, tagCandidates, textWidth, wrappedLines,
} from './format';
import {
  applyKey, clampNormal, enterNormal, jkEscape, jkMark, vimKey, type EditState, type JkMark,
} from './line-edit';

export type Mode = 'normal' | 'insert' | 'filter' | 'confirm' | 'help';
/** Which pane j/k/x act on in normal mode. */
type Focus = 'timeline' | 'todos';
type Tone = 'ok' | 'warn' | 'error' | 'info';

export interface AppProps {
  store: JournalStore;
  date: Date;
  /** Timestamp/badge color shared with the Obsidian plugin. */
  accent: string;
  /** Capsule colors for timestamps, already resolved for the terminal's light/dark theme. */
  stamp?: RowColors;
  /** `tui` block of config.json. */
  ui?: TuiConfig;
  draft?: string;
  task?: boolean;
  startInInsert?: boolean;
  /** Quick-capture: quit after the first saved entry (`jp -i`). */
  once?: boolean;
  dryRun?: boolean;
  /** Receives the number of entries written when the app quits. */
  onExit?: (written: number) => void;
  now?: () => Date;
  /** Round-trip text through $EDITOR; injectable for tests. */
  editText?: (initial: string) => string;
}

/** Rows used by everything except the timeline content. */
const CHROME_ROWS = 9;
/** The compose box grows with its text up to this many text rows; beyond that it shows the tail. */
const MAX_COMPOSE_ROWS = 5;
const DEFAULT_MAX_ENTRY_ROWS = 8;
/** Powerline half circles (Nerd Font) that round the ends of the status bar. */
const CAP_LEFT = '\ue0b6';
const CAP_RIGHT = '\ue0b4';
/** Strip color when the terminal background is unknown. */
const FALLBACK_BAR_COLOR = '#3b4048';
/** Where the cursor rests for a given sort order: the newest entry. */
const newestIndex = (order: 'asc' | 'desc'): number => (order === 'asc' ? Number.MAX_SAFE_INTEGER : 0);
/** Default width from which the TODO tray sits right of the timeline; narrower, it stacks above. */
const DEFAULT_WIDE_COLUMNS = 110;
/** TODOs the tray shows before folding the rest behind "z 展开" (tui.todoCollapsedRows). */
const DEFAULT_TODO_COLLAPSED_ROWS = 5;
/** Input-box hint color: readable on dark terminals, distinct from typed text. */
const HINT_COLOR = '#c4b5fd';

const HELP_BROWSE: Array<[string, string]> = [
  ['j k ↑ ↓', '上下移动'],
  ['g G', '到顶 / 到底'],
  ['h l ← →', '前一天 / 后一天'],
  ['.', '回到今天'],
  ['x 空格', '完成 / 取消待办'],
  ['Tab', '切到 今日 TODO'],
  ['e / E', '编辑 / $EDITOR'],
  ['d', '删除（需确认）'],
  ['/  Esc', '过滤 / 清除过滤'],
  ['s / r', '切换排序 / 刷新'],
  ['q', '退出'],
];
const HELP_WRITE: Array<[string, string]> = [
  ['i / t', '写备忘 / 写待办'],
  ['Enter', '保存'],
  ['Tab ↑ ↓', '补全 #标签'],
  ['Ctrl+T', '切换备忘 / 待办'],
  ['Ctrl+E', '$EDITOR 写多行'],
  ['← →', '左右移动光标'],
  ['Home Ctrl+A', '跳到行首'],
  ['End', '跳到行尾'],
  ['Alt+← →', '按词移动'],
  ['Ctrl+W', '删前一个词'],
  ['Ctrl+K U', '删到行尾 / 行首'],
  ['Esc', '回浏览（留草稿）'],
];
/** Extra rows while the compose box is vim-style (tui.vimInput). */
const helpVim = (jk: boolean): Array<[string, string]> => [
  [jk ? 'Esc / jk' : 'Esc', '进入 CMD（vim）'],
  ['Esc Esc', '回浏览（留草稿）'],
  ['CMD 移动', 'h l w b e 0 ^ $'],
  ['CMD 编辑', 'x dw cw dd yy p u r'],
  ['CMD 输入', 'i a I A s S C'],
];

/** Keys while the TODO tray has focus (Tab). */
const HELP_TODO: Array<[string, string]> = [
  ['Tab Esc', '回到时间线'],
  ['j k x', '移动 / 完成'],
  ['a o', '新增 TODO'],
  ['e d', '编辑 / 删除'],
  ['z Enter', '展开 / 收起'],
  ['c', '显示 / 隐藏已完成'],
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误';
}

function hhmm(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

type VimMode = 'insert' | 'normal';

/**
 * Single-line input with a movable cursor (Home / End / Alt+← → by word / Ctrl+A K U W ...; see line-edit.ts).
 * It owns the cursor; the app owns the text and the keys that are not editing (Enter, Tab, Esc, ↑ ↓, Ctrl+E/T/C).
 * Remount it (change `key`) to put the cursor at the end after the app rewrites the text.
 *
 * With `vim` set, the input is modal: `'insert'` types text, `'normal'` takes vim commands. The app switches
 * insert → normal on Esc; the input switches back (i a I A c s ...) through `onVimMode`.
 */
function LineInput({ value, onChange, onSubmit, vim, onVimMode, jk }: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  vim?: VimMode;
  onVimMode?: (mode: VimMode) => void;
  /** Typing `jk` quickly in insert mode counts as Esc. */
  jk?: boolean;
}): React.ReactElement {
  const state = useRef<EditState>({ value, cursor: value.length });
  const pending = useRef('');
  const register = useRef('');
  const history = useRef<EditState[]>([]);
  /** Where the current insert session began; pushed to `history` on Esc if the text changed. */
  const sessionStart = useRef<EditState | null>({ value, cursor: value.length });
  const previousVim = useRef<VimMode | undefined>(vim);
  const justTypedJ = useRef<JkMark | null>(null);
  const [, redraw] = useState(0);
  // Text changed from outside (e.g. cleared after saving): keep the cursor in range.
  if (state.current.value !== value) state.current = { value, cursor: Math.min(state.current.cursor, value.length) };
  // The app switched insert → normal (Esc): close the undo step and step the cursor back like vim does.
  if (vim === 'normal' && previousVim.current !== 'normal') {
    const start = sessionStart.current;
    if (start && start.value !== state.current.value) history.current.push(start);
    sessionStart.current = null;
    pending.current = '';
    state.current = enterNormal(state.current);
  }
  previousVim.current = vim;

  useInput((input, key) => {
    if (key.return) { onSubmit(state.current.value); return; }
    if (vim === 'normal') {
      if (key.escape) { pending.current = ''; return; }
      const out = vimKey({ state: state.current, pending: pending.current, register: register.current }, input, key);
      if (!out) return;
      let next = out.state;
      if (out.undo) {
        const previous = history.current.pop();
        if (previous) next = clampNormal(previous);
      } else if (out.checkpoint) {
        history.current.push(state.current);
      }
      pending.current = out.pending;
      register.current = out.register;
      const changed = next.value !== state.current.value;
      state.current = next;
      if (out.mode === 'insert') {
        // A change command already checkpointed itself; plain i/a/I/A start a session that Esc may close.
        sessionStart.current = out.checkpoint ? null : next;
        onVimMode?.('insert');
      }
      if (changed) onChange(next.value);
      redraw(count => count + 1);
      return;
    }
    const now = Date.now();
    if (jk && vim === 'insert') {
      // `j` is typed normally; a `k` right behind it removes that `j` and leaves insert mode.
      const left = jkEscape(state.current, justTypedJ.current, now, input, key);
      justTypedJ.current = null;
      if (left) {
        state.current = left;
        onChange(left.value);
        onVimMode?.('normal');
        redraw(count => count + 1);
        return;
      }
    }
    const next = applyKey(state.current, input, key);
    if (!next) return;
    justTypedJ.current = jk && vim === 'insert' ? jkMark(state.current, next, input, key, now) : null;
    const changed = next.value !== state.current.value;
    state.current = next;
    if (changed) onChange(next.value);
    redraw(count => count + 1);
  });

  const { value: text, cursor } = state.current;
  const rest = text.slice(cursor);
  // Show the character under the cursor inverted; at the end that is a blank cell.
  const under = rest ? graphemeSegmenter.segment(rest).containing(0).segment : ' ';
  return (
    <Text>
      {text.slice(0, cursor)}
      <Text inverse>{under}</Text>
      {rest.slice(under.length)}
    </Text>
  );
}

/** Runs before the input's own listener (mounted earlier), so it can handle non-editing keys. */
function Keys({ onKey }: { onKey: (input: string, key: Key) => void }): null {
  useInput(onKey);
  return null;
}

/** Shown after the cursor while the field is empty (TextInput's own placeholder is fixed grey). */
function Hint({ text, show }: { text: string; show: boolean }): React.ReactElement | null {
  return show ? <Text color={HINT_COLOR} italic wrap="truncate-end">{text}</Text> : null;
}

/**
 * A rounded frame with its title sitting on the top border: `╭─ 标题 ─────── 右侧文字 ─╮`.
 * Ink cannot put text in a border, so the top line is drawn by hand and the body is a Box without a top edge.
 * `width` and `height` are the outer size (border included) and must be exact so the two parts line up.
 */
function Panel({ title, right, width, height, color, children, bodyProps }: {
  title: string;
  right?: string;
  width: number;
  height: number;
  color: string;
  children?: React.ReactNode;
  bodyProps?: BoxProps;
}): React.ReactElement {
  const titleWidth = textWidth(title);
  let rightText = right ?? '';
  // ╭─ title ───── right ─╮  =  3 + title + 1 + fill + (1 + right + 2) + 1; drop the right text when it cannot fit.
  if (rightText && width - titleWidth - 5 < textWidth(rightText) + 4) rightText = '';
  const fill = Math.max(0, width - titleWidth - 5 - (rightText ? textWidth(rightText) + 3 : 0));
  return (
    <Box flexDirection="column" width={width} height={height} flexShrink={0}>
      <Box height={1} flexShrink={0}>
        <Text color={color}>╭─ </Text>
        <Text color={color} bold>{title}</Text>
        <Text color={color}>{` ${'─'.repeat(fill)}`}</Text>
        {rightText ? <Text dimColor>{` ${rightText} `}</Text> : null}
        <Text color={color}>{rightText ? '─╮' : '╮'}</Text>
      </Box>
      <Box borderStyle="round" borderTop={false} borderColor={color} flexDirection="column" paddingX={1}
        width={width} height={height - 1} overflow="hidden" {...bodyProps}>
        {children}
      </Box>
    </Box>
  );
}

function Tagged({ text }: { text: string }): React.ReactElement {
  return (
    <>
      {splitTags(text).map((segment, index) => (
        <Text key={index} color={segment.tag ? 'cyan' : segment.link ? 'blue' : undefined}>{segment.text}</Text>
      ))}
    </>
  );
}

interface RowProps {
  entry: JournalEntry;
  selected: boolean;
  accent: string;
  stamp?: RowColors;
  tsWidth: number;
  bodyWidth: number;
  height: number;
  /** Wrapped body lines; rows beyond this are the rail gap below the entry. */
  lines: number;
}

function EntryRow({ entry, selected, accent, stamp, tsWidth, bodyWidth, height, lines }: RowProps): React.ReactElement {
  const isTask = entry.type === 'task';
  const done = isTask && Boolean(entry.completed);
  const body = displayText(entry.text);
  const contentRows = Math.max(1, Math.min(lines, height));
  const gap = height > contentRows;
  const pad = ' '.repeat(tsWidth + 3);
  const rail = (rows: number) => Array.from({ length: rows }, () => '│').join('\n');
  return (
    <Box height={height} flexShrink={0} flexDirection="column" overflow="hidden">
      <Box height={contentRows} flexShrink={0} overflow="hidden" backgroundColor={stamp && selected ? stamp.sel : undefined}>
        <Text color={accent}>{selected ? '▌' : ' '}</Text>
        <Text color={stamp?.fg ?? accent} bold>{` ${entry.timestamp.padEnd(tsWidth)} `}</Text>
        <Box width={2} flexShrink={0} flexDirection="column">
          <Text color={stamp?.fg ?? accent} bold={selected}>{selected ? '◉' : '●'}</Text>
          {contentRows > 1 ? <Text color="gray">{rail(contentRows - 1)}</Text> : null}
        </Box>
        {isTask ? <Text color={done ? 'green' : 'yellow'}>{done ? '[x] ' : '[ ] '}</Text> : null}
        <Box width={Math.max(4, bodyWidth - (isTask ? 4 : 0))}>
          <Text wrap="wrap" dimColor={done} strikethrough={done} bold={selected && !done}>
            <Tagged text={body} />
          </Text>
        </Box>
      </Box>
      {gap ? <Text color="gray">{`${pad}${rail(height - contentRows).split('\n').join(`\n${pad}`)}`}</Text> : null}
    </Box>
  );
}

interface TrayProps {
  todos: DailyTodo[];
  total: number;
  open: number;
  cursor: number;
  focused: boolean;
  enabled: boolean;
  accent: string;
  stamp?: RowColors;
  width: number;
  /** Outer height including the border. */
  height: number;
  showCompleted: boolean;
  expanded: boolean;
  collapsedRows: number;
}

/**
 * How many TODO rows fit in `capacity` body rows. Folded, at most `collapsedRows` show; expanded, as many as fit.
 * When some are hidden (or an expanded list could be folded again) the last body row is a hint.
 */
export function trayLayout(total: number, collapsedRows: number, expanded: boolean, capacity: number): { slots: number; hint: boolean } {
  const room = Math.max(1, capacity);
  const limit = expanded ? room : Math.min(collapsedRows, room);
  if (total <= limit) {
    const canFold = expanded && total > collapsedRows && total + 1 <= room;
    return { slots: Math.max(1, total), hint: canFold };
  }
  return { slots: Math.max(1, Math.min(limit, room - 1)), hint: true };
}

/** Today's TODO tray: planning tasks with a scrolling window around the cursor. */
function TodoTray({ todos, total, open, cursor, focused, enabled, accent, stamp, width, height, showCompleted, expanded, collapsedRows }: TrayProps): React.ReactElement {
  const layout = trayLayout(todos.length, collapsedRows, expanded, height - 2);
  const slots = layout.slots;
  const top = Math.max(0, Math.min(cursor - Math.floor(slots / 2), todos.length - slots));
  const visible = todos.slice(top, top + slots);
  const hidden = total - todos.length;
  const progress = total ? `已完成 ${total - open}/${total}${hidden > 0 && !showCompleted ? ' · c 显示已完成' : ''}` : '';
  return (
    <Panel title="今日 TODO" right={progress} width={width} height={height} color={focused ? accent : 'gray'}>
      {!enabled ? (
        <Text dimColor wrap="truncate-end">TODO 模块已在插件设置中关闭</Text>
      ) : todos.length === 0 ? (
        <Text dimColor wrap="truncate-end">{total ? '全部完成 ✓' : focused ? '还没有待办，按 a 新增' : '还没有待办 · Tab 后按 a 新增'}</Text>
      ) : visible.map((todo, offset) => {
        const index = top + offset;
        const selected = focused && index === cursor;
        return (
          <Box key={`${todo.source}:${todo.lineIndex}`} height={1} flexShrink={0} overflow="hidden"
            backgroundColor={selected && stamp ? stamp.sel : undefined}>
            <Text color={accent}>{selected ? '▌' : ' '}</Text>
            <Text color={todo.completed ? 'green' : 'yellow'}>{todo.completed ? '[x] ' : '[ ] '}</Text>
            {todo.timestamp ? <Text dimColor>{`${todo.timestamp} `}</Text> : null}
            <Text wrap="truncate-end" dimColor={todo.completed} strikethrough={todo.completed} bold={selected && !todo.completed}>
              <Tagged text={todo.text} />
            </Text>
          </Box>
        );
      })}
      {enabled && layout.hint ? (
        <Box height={1} flexShrink={0}>
          <Text dimColor wrap="truncate-end">{trayHint(todos.length - slots, expanded, focused)}</Text>
        </Box>
      ) : null}
    </Panel>
  );
}

/** The folded/expanded hint line at the bottom of the tray. */
function trayHint(hidden: number, expanded: boolean, focused: boolean): string {
  if (!expanded) return `  还有 ${hidden} 条 · ${focused ? 'z 展开' : 'Tab 后按 z 展开'}`;
  return hidden > 0 ? `  还有 ${hidden} 条 · j/k 滚动 · z 收起` : '  z 收起';
}

function HelpColumn({ title, rows, accent, stacked }: { title: string; rows: Array<[string, string]>; accent: string; stacked?: boolean }): React.ReactElement {
  return (
    // Side by side, columns share the width; stacked in one column they keep their natural height.
    <Box flexDirection="column" flexGrow={stacked ? 0 : 1} flexBasis={stacked ? undefined : 0} flexShrink={0}>
      <Box flexShrink={0}><Text color={accent} bold>{title}</Text></Box>
      {rows.map(([keys, label]) => (
        <Box key={keys} flexShrink={0}>
          <Box width={12} flexShrink={0}><Text color="cyan">{keys}</Text></Box>
          <Text>{label}</Text>
        </Box>
      ))}
    </Box>
  );
}

export function App(props: AppProps): React.ReactElement {
  const { store, accent, stamp } = props;
  const ui = props.ui ?? {};
  const maxEntryRows = ui.maxEntryRows ?? DEFAULT_MAX_ENTRY_ROWS;
  const vimEnabled = ui.vimInput ?? true;
  const todoEnabled = store.settings.todoEnabled && ui.todo !== 'off';
  const clock = props.now ?? (() => new Date());
  const runEditor = props.editText;
  const { exit, suspendTerminal } = useApp();
  const size = useWindowSize();
  const width = Math.max(40, size.columns || 80);
  const height = Math.max(CHROME_ROWS + 3, size.rows || 24);

  const [date, setDate] = useState<Date>(props.date);
  const [view, setView] = useState<DayView | null>(null);
  const [mode, setMode] = useState<Mode>(props.startInInsert ? 'insert' : 'normal');
  const [draft, setDraft] = useState(props.draft ?? '');
  const [task, setTask] = useState(Boolean(props.task));
  const [editing, setEditing] = useState<EntryRef | null>(null);
  const [filter, setFilter] = useState('');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(ui.sortOrder ?? 'asc');
  // Cursor starts on the newest entry (clamped to the last row when the newest is at the bottom).
  const [selected, setSelected] = useState(newestIndex(ui.sortOrder ?? 'asc'));
  const [message, setMessage] = useState<{ text: string; tone: Tone } | null>(null);
  const [tags, setTags] = useState<TagCount[]>([]);
  const [completionIndex, setCompletionIndex] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [now, setNow] = useState(clock());
  const [busy, setBusy] = useState(false);
  const [focus, setFocus] = useState<Focus>('timeline');
  const [todoSelected, setTodoSelected] = useState(0);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [showCompleted, setShowCompleted] = useState(ui.showCompleted ?? store.settings.todoShowCompleted);
  /** Insert mode started from the tray writes a planning TODO instead of a timeline entry. */
  const [todoCompose, setTodoCompose] = useState(false);
  /** Set while the compose line rewrites an existing TODO. */
  const [editingTodo, setEditingTodo] = useState<DailyTodo | null>(null);
  /** The delete prompt targets the tray's TODO rather than the timeline entry. */
  const [confirmTodo, setConfirmTodo] = useState(false);
  /** Which half of the vim-style compose box is active (only meaningful when `vimEnabled`). */
  const [vimMode, setVimMode] = useState<VimMode>('insert');

  const prefix = editingTodo ? '✎ TODO ' : todoCompose ? '+ TODO [ ] ' : editing ? `✎ ${editing.timestamp} ` : task ? '[ ] ' : '› ';
  // The input wraps inside the space right of the prefix; +1 cell for the cursor. Grow the box instead of overflowing it.
  const composeTextRows = mode === 'insert'
    ? Math.min(MAX_COMPOSE_ROWS, Math.max(1, wrappedLines(`${draft} `, Math.max(1, width - 4 - textWidth(prefix)))))
    : 1;
  const composeHeight = composeTextRows + 2;
  const timelineRows = Math.max(3, height - CHROME_ROWS - (composeHeight - 3));
  const written = useRef(0);
  const loadSeq = useRef(0);
  const dateRef = useRef(date);
  dateRef.current = date;

  const notify = useCallback((text: string, tone: Tone = 'info') => setMessage({ text, tone }), []);
  const remountInput = () => setInputKey(key => key + 1);

  const reload = useCallback(async (target?: Date): Promise<void> => {
    const seq = ++loadSeq.current;
    try {
      const next = await store.load(target ?? dateRef.current);
      if (seq === loadSeq.current) setView(next);
    } catch (error) {
      if (seq === loadSeq.current) notify(errorText(error), 'error');
    }
  }, [store, notify]);

  useEffect(() => { void reload(date); }, [date, reload]);

  const filePath = view?.filePath;
  useEffect(() => {
    if (!filePath) return undefined;
    return store.watch(filePath, () => { void reload(); });
  }, [filePath, store, reload]);

  useEffect(() => {
    let live = true;
    void store.tags().then(list => { if (live) setTags(list); });
    return () => { live = false; };
  }, [store]);

  useEffect(() => {
    const id = setInterval(() => setNow(clock()), 15000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!message) return undefined;
    const id = setTimeout(() => setMessage(null), message.tone === 'error' ? 6000 : 3500);
    return () => clearTimeout(id);
  }, [message]);

  useEffect(() => { setCompletionIndex(0); }, [draft]);
  useEffect(() => { if (mode !== 'insert') setVimMode('insert'); }, [mode]);

  const formats = useMemo(() => getTimestampFormats(store.settings), [store]);
  const entries = useMemo(
    () => (view ? sortJournalEntries(view.entries, sortOrder, formats).filter(entry => matchesFilter(entry, filter)) : []),
    [view, sortOrder, formats, filter],
  );
  const cursor = Math.min(selected, Math.max(0, entries.length - 1));
  const current: JournalEntry | null = entries[cursor] ?? null;

  const allTodos = view?.todos ?? [];
  const todos = useMemo(
    () => (showCompleted ? [...allTodos.filter(todo => !todo.completed), ...allTodos.filter(todo => todo.completed)]
      : allTodos.filter(todo => !todo.completed)),
    [allTodos, showCompleted],
  );
  const openTodos = allTodos.filter(todo => !todo.completed).length;
  const todoCursor = Math.min(todoSelected, Math.max(0, todos.length - 1));
  const currentTodo: DailyTodo | null = todos[todoCursor] ?? null;

  const inVimNormal = vimEnabled && mode === 'insert' && vimMode === 'normal';
  const candidates = mode === 'insert' && !inVimNormal && dismissedFor !== draft ? tagCandidates(draft, tags) : [];
  const completion = Math.min(completionIndex, Math.max(0, candidates.length - 1));

  const quit = (): void => {
    props.onExit?.(written.current);
    exit();
  };

  /** Run a store action, report failures, then refresh the day. */
  const act = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    try {
      await action();
      return true;
    } catch (error) {
      notify(errorText(error), 'error');
      return false;
    } finally {
      setBusy(false);
      await reload();
    }
  };

  const capture = async (text: string, asTask: boolean): Promise<void> => {
    // Clear immediately so typing during the write is never wiped afterwards.
    setDraft('');
    setTask(false);
    remountInput();
    const ok = await act(async () => {
      const stamp = await store.append(dateRef.current, text, asTask);
      written.current += 1;
      notify(`✓ 已记录 ${stamp}${props.dryRun ? '（dry-run，未写入）' : ''}`, 'ok');
    });
    if (!ok) {
      // Give the unsaved text back unless the user has started a new one.
      setDraft(value => value || text);
      setTask(value => value || asTask);
      remountInput();
      return;
    }
    setSelected(newestIndex(sortOrder));
    if (props.once) quit();
  };

  const saveEdit = async (entry: EntryRef, text: string): Promise<void> => {
    if (text === entry.text) { notify('内容没有变化'); return; }
    await act(async () => {
      const fresh = await store.load(dateRef.current);
      await store.edit(fresh, entry, text);
      notify('✓ 已更新', 'ok');
    });
  };

  const addTodo = async (text: string): Promise<void> => {
    setDraft('');
    setTodoCompose(false);
    setMode('normal');
    remountInput();
    const ok = await act(async () => {
      await store.addTodo(dateRef.current, text);
      written.current += 1;
      notify(`✓ 已加入今日 TODO${props.dryRun ? '（dry-run，未写入）' : ''}`, 'ok');
    });
    if (!ok) { setDraft(value => value || text); setTodoCompose(true); setMode('insert'); remountInput(); return; }
    setTodoSelected(0);
  };

  const saveTodoEdit = async (todo: DailyTodo, text: string): Promise<void> => {
    if (text === todo.text) { notify('内容没有变化'); return; }
    await act(async () => {
      await store.editTodo(view ?? await store.load(dateRef.current), todo, text);
      notify('✓ TODO 已更新', 'ok');
    });
  };

  const editTodo = (): void => {
    if (!currentTodo) return;
    if (currentTodo.text.includes('\n')) { notify('多行任务请在 Obsidian 里编辑', 'warn'); return; }
    setEditingTodo(currentTodo);
    setTodoCompose(true);
    setEditing(null);
    setDraft(currentTodo.text);
    setMode('insert');
    remountInput();
  };

  const removeTodo = (): void => {
    if (!currentTodo || !view) return;
    const target = currentTodo;
    void act(async () => {
      await store.removeTodo(view, target);
      notify('已删除 TODO', 'ok');
    });
  };

  const toggleTodo = (): void => {
    if (!currentTodo || !view) return;
    const target = currentTodo;
    const done = !target.completed;
    void act(async () => {
      await store.setTodoCompleted(view, target, done);
      notify(done ? '✓ 已完成' : '已改回未完成', 'ok');
    });
  };

  const submit = (value: string): void => {
    const text = value.trim();
    if (!text) { notify('内容为空', 'warn'); return; }
    setVimMode('insert'); // saving from the command half returns to typing, ready for the next entry
    if (todoCompose) {
      if (text.includes('\n')) { notify('TODO 只能是一行', 'warn'); return; }
      if (editingTodo) {
        const todo = editingTodo;
        setEditingTodo(null);
        setTodoCompose(false);
        setDraft('');
        setMode('normal');
        remountInput();
        void saveTodoEdit(todo, text);
        return;
      }
      void addTodo(text);
      return;
    }
    if (editing) {
      const entry = editing;
      setEditing(null);
      setDraft('');
      setMode('normal');
      remountInput();
      void saveEdit(entry, text);
      return;
    }
    void capture(text, task);
  };

  const withEditor = async (initial: string): Promise<string | null> => {
    if (!runEditor) { notify('未配置 $EDITOR', 'warn'); return null; }
    let result = '';
    try {
      await suspendTerminal(() => { result = runEditor(initial); });
    } catch (error) {
      notify(errorText(error), 'error');
      return null;
    }
    return result;
  };

  const composeInEditor = async (): Promise<void> => {
    if (todoCompose) { notify('TODO 只能是一行，不支持 $EDITOR', 'warn'); return; }
    const entry = editing;
    const asTask = task;
    const text = await withEditor(draft);
    if (text === null) return;
    setEditing(null);
    setDraft('');
    setMode('normal');
    remountInput();
    if (!text) {
      notify('编辑器内容为空，已取消', 'warn');
      if (props.once) quit();
      return;
    }
    if (entry) await saveEdit(entry, text);
    else await capture(text, asTask);
  };

  const editSelected = async (external: boolean): Promise<void> => {
    if (!current) return;
    const ref: EntryRef = { lineIndex: current.lineIndex, timestamp: current.timestamp, text: current.text };
    if (external || current.text.includes('\n')) {
      const text = await withEditor(current.text);
      if (text === null) return;
      if (!text) { notify('编辑器内容为空，未修改', 'warn'); return; }
      await saveEdit(ref, text);
      return;
    }
    setEditing(ref);
    setDraft(current.text);
    setMode('insert');
    remountInput();
  };

  const toggleSelected = (): void => {
    if (!current || !view) return;
    if (current.type !== 'task') { notify('这条是备忘，不是待办', 'warn'); return; }
    const done = !current.completed;
    const target = current;
    void act(async () => {
      await store.setCompleted(view, target, done);
      notify(done ? '✓ 已完成' : '已改回未完成', 'ok');
    });
  };

  const removeSelected = (): void => {
    if (!current || !view) return;
    const target = current;
    void act(async () => {
      await store.remove(view, target);
      notify('已删除', 'ok');
    });
  };

  const shiftDay = (days: number): void => {
    setDate(day => addDays(day, days));
    setSelected(newestIndex(sortOrder));
    setTodoSelected(0);
  };

  const leaveInsert = (): void => {
    setTodoCompose(false);
    if (editingTodo) {
      setEditingTodo(null);
      setDraft('');
      remountInput();
      setMode('normal');
      return;
    }
    if (editing) {
      setEditing(null);
      setDraft('');
      remountInput();
    }
    if (props.once && !editing && !draft.trim()) { quit(); return; }
    setMode('normal');
  };

  const move = (delta: number): void => {
    if (entries.length === 0) return;
    setSelected(Math.max(0, Math.min(entries.length - 1, cursor + delta)));
  };

  const onKey = (input: string, key: Key): void => {
    if (mode === 'insert' || mode === 'filter') {
      if (key.escape || (key.ctrl && input === 'c')) {
        if (mode === 'filter') { setFilter(''); setMode('normal'); return; }
        // vim: the first Esc leaves typing for the command half; the next one leaves the box.
        if (key.escape && vimEnabled && vimMode === 'insert') { setVimMode('normal'); return; }
        if (key.escape && candidates.length > 0) { setDismissedFor(draft); return; }
        leaveInsert();
        return;
      }
      if (mode === 'filter') return;
      if (key.tab) {
        if (candidates.length > 0) {
          setDraft(acceptTag(draft, candidates[completion].tag));
          remountInput();
        }
        return;
      }
      if ((key.upArrow || key.downArrow) && candidates.length > 0) {
        const step = key.downArrow ? 1 : -1;
        setCompletionIndex((completion + step + candidates.length) % candidates.length);
        return;
      }
      if (key.ctrl && input === 'e') { void composeInEditor(); return; }
      if (key.ctrl && input === 't') {
        if (todoCompose) notify('正在新增 TODO，不用切换', 'warn');
        else if (editing) notify('编辑已有条目时不能切换类型', 'warn');
        else setTask(value => !value);
      }
      return;
    }

    if (mode === 'help') { setMode('normal'); return; }

    if (mode === 'confirm') {
      setMode('normal');
      const onTodo = confirmTodo;
      setConfirmTodo(false);
      if (input === 'y' || input === 'Y') { if (onTodo) removeTodo(); else removeSelected(); }
      else notify('已取消删除');
      return;
    }

    // ── normal mode ──
    if (input === 'q' || (key.ctrl && input === 'c')) { quit(); return; }
    if (key.tab) {
      if (!todoEnabled) { notify('TODO 面板已关闭（插件设置或 config.json 的 tui.todo）', 'warn'); return; }
      setFocus(value => (value === 'todos' ? 'timeline' : 'todos'));
      return;
    }
    if (input === 'h' || key.leftArrow || input === '[') { shiftDay(-1); return; }
    if (input === 'l' || key.rightArrow || input === ']') { shiftDay(1); return; }
    if (input === '.') { setDate(clock()); setSelected(newestIndex(sortOrder)); setTodoSelected(0); return; }
    if (focus === 'todos') {
      const moveTodo = (delta: number) => setTodoSelected(Math.max(0, Math.min(todos.length - 1, todoCursor + delta)));
      if (key.escape) { setFocus('timeline'); return; }
      if (input === 'j' || key.downArrow) { moveTodo(1); return; }
      if (input === 'k' || key.upArrow) { moveTodo(-1); return; }
      if (input === 'g' || key.home) { setTodoSelected(0); return; }
      if (input === 'G' || key.end) { setTodoSelected(Math.max(0, todos.length - 1)); return; }
      if (input === 'x' || input === ' ') { toggleTodo(); return; }
      if (input === 'z' || key.return) { setTodoExpanded(value => !value); return; }
      if (input === 'a' || input === 'i' || input === 'o' || input === 't') {
        setTodoCompose(true); setEditing(null); setMode('insert'); remountInput(); return;
      }
      if (input === 'c') {
        setShowCompleted(value => !value);
        notify(showCompleted ? '已隐藏已完成的 TODO' : '已显示已完成的 TODO');
        return;
      }
      if (input === 'e' || input === 'E') { editTodo(); return; }
      if (input === 'd') { if (currentTodo) { setConfirmTodo(true); setMode('confirm'); } return; }
      if (input === 'r') { void reload(); notify('已刷新'); return; }
      if (input === '?') { setMode('help'); }
      return;
    }
    if (input === 'j' || key.downArrow) { move(1); return; }
    if (input === 'k' || key.upArrow) { move(-1); return; }
    if (input === 'g' || key.home) { setSelected(0); return; }
    if (input === 'G' || key.end) { setSelected(Math.max(0, entries.length - 1)); return; }
    if (key.pageDown || (key.ctrl && input === 'd')) { move(Math.max(1, timelineRows - 1)); return; }
    if (key.pageUp || (key.ctrl && input === 'u')) { move(-Math.max(1, timelineRows - 1)); return; }
    if (input === 'i' || input === 'a' || input === 'o') { setMode('insert'); remountInput(); return; }
    if (input === 't') { setTask(true); setMode('insert'); remountInput(); return; }
    if (input === 'x' || input === ' ') { toggleSelected(); return; }
    if (input === 'e') { void editSelected(false); return; }
    if (input === 'E') { void editSelected(true); return; }
    if (input === 'd') { if (current) setMode('confirm'); return; }
    if (input === '/') { setMode('filter'); remountInput(); return; }
    if (key.escape) { if (filter) { setFilter(''); notify('已清除过滤'); } return; }
    if (input === 's') {
      const next = sortOrder === 'desc' ? 'asc' : 'desc';
      setSortOrder(next);
      setSelected(newestIndex(next));
      notify(next === 'desc' ? '排序：新 → 旧' : '排序：旧 → 新');
      return;
    }
    if (input === 'r') { void reload(); notify('已刷新'); return; }
    if (input === '?') { setMode('help'); }
  };

  // ── layout ──
  const wide = todoEnabled && (ui.todo === 'right' || (ui.todo !== 'top' && width >= (ui.todoMinColumns ?? DEFAULT_WIDE_COLUMNS)));
  const trayWidth = wide ? Math.min(48, Math.floor(width * 0.36)) : 0;
  // Stacked tray: header + a few rows + border; hidden when there is nothing to show and it isn't focused.
  const stackedTray = !wide && todoEnabled && (allTodos.length > 0 || focus === 'todos');
  const collapsedRows = ui.todoCollapsedRows ?? DEFAULT_TODO_COLLAPSED_ROWS;
  // Body rows the stacked tray may use: keep three rows for the timeline, minus the tray's two border rows.
  const stackedCapacity = timelineRows - 3 - 2;
  const stackedLayout = trayLayout(todos.length, collapsedRows, todoExpanded, stackedCapacity);
  const stackedHeight = stackedTray ? stackedLayout.slots + (stackedLayout.hint ? 1 : 0) + 2 : 0;
  const trayHeight = stackedTray && stackedCapacity >= 1 && timelineRows - stackedHeight >= 3 ? stackedHeight : 0;
  const listRows = timelineRows - trayHeight;
  const inner = (wide && trayWidth ? width - trayWidth : width) - 4;
  const tsWidth = entries.reduce((max, entry) => Math.max(max, textWidth(entry.timestamp)), 5);
  const bodyWidth = inner - tsWidth - 5;
  const linesOf = (index: number): number =>
    Math.min(maxEntryRows, wrappedLines(displayText(entries[index].text), bodyWidth - (entries[index].type === 'task' ? 4 : 0)));
  // Each entry but the last gets one rail-only row below it, so the timeline line stays continuous.
  const heightOf = (index: number): number => linesOf(index) + (index < entries.length - 1 ? 1 : 0);
  let top = Math.max(0, Math.min(cursor - Math.floor(listRows / 2), entries.length - listRows));
  const span = (from: number): number => {
    let used = 0;
    for (let index = from; index <= cursor; index++) used += index === cursor ? linesOf(index) : heightOf(index);
    return used;
  };
  while (top < cursor && span(top) > listRows) top++;
  const rows: Array<{ index: number; height: number; lines: number }> = [];
  for (let index = top, used = 0; index < entries.length && used < listRows; index++) {
    const rowHeight = Math.min(heightOf(index), listRows - used);
    rows.push({ index, height: rowHeight, lines: linesOf(index) });
    used += rowHeight;
  }

  const openTasks = view ? view.entries.filter(entry => entry.type === 'task' && !entry.completed).length : 0;
  const allTasks = view ? view.entries.filter(entry => entry.type === 'task').length : 0;

  const modeLabel = inVimNormal ? 'CMD' : mode === 'insert' ? (editing || editingTodo ? 'EDIT' : todoCompose ? 'TODO' : 'INSERT')
    : mode === 'normal' && focus === 'todos' ? 'TODO' : mode.toUpperCase();
  const modeColor = inVimNormal ? 'yellow' : mode === 'insert' ? 'green' : mode === 'filter' ? 'yellow' : mode === 'confirm' ? 'red' : mode === 'help' ? 'blue' : accent;
  const toneColor: Record<Tone, string> = { ok: 'green', warn: 'yellow', error: 'red', info: 'gray' };
  const helpWrite = vimEnabled
    ? [...HELP_WRITE.filter(([keys]) => keys !== 'Esc'), ...helpVim(ui.jkEscape !== false)]
    : HELP_WRITE;
  const composeTitle = mode === 'confirm' ? '确认删除'
    : mode === 'filter' ? '过滤'
      : mode === 'insert'
        ? (editingTodo ? '编辑 TODO' : todoCompose ? '新增 TODO' : editing ? `编辑 ${editing.timestamp}` : task ? '待办' : '备忘') + (inVimNormal ? ' · CMD' : '')
        : '输入';
  const composeBorder = inVimNormal ? 'yellow' : mode === 'insert' ? 'green' : mode === 'filter' ? 'yellow' : mode === 'confirm' ? 'red' : 'gray';

  let emptyText = '加载中…';
  if (view) {
    if (filter) emptyText = `没有匹配“${filter}”的记录 · Esc 清除过滤`;
    else if (!view.exists) emptyText = '这一天还没有日记文件，写下第一条时会自动创建';
    else emptyText = '还没有记录，按 i 写下第一条';
  }

  const capsule = (ui.statusStyle ?? 'capsule') === 'capsule';
  const barColor = stamp?.bar ?? FALLBACK_BAR_COLOR;
  // Right-hand status: filter, task progress and the cursor position, then the clock.
  const position = focus === 'todos'
    ? (todos.length ? `TODO ${todoCursor + 1}/${todos.length}` : '')
    : (entries.length ? `${cursor + 1}/${entries.length}` : '');
  const taskProgress = allTasks ? `待办 ${openTasks}/${allTasks}` : '';
  const statusBody = (
    <>
      <Box flexShrink={1}>
        <Text wrap="truncate-middle">{` ${view ? view.relativePath : '…'}${view && !view.exists ? ' [新]' : ''}${props.dryRun ? ' [dry-run]' : ''}`}</Text>
      </Box>
      <Spacer />
      {busy ? <Text color="yellow">{'… '}</Text> : null}
      {message ? <Text color={toneColor[message.tone]} wrap="truncate-end">{`${message.text}  `}</Text> : null}
      {filter ? <Text color="yellow">{`/${filter}  `}</Text> : null}
      {taskProgress ? <Text dimColor>{`${taskProgress}  `}</Text> : null}
      {position ? <Text>{`${position} `}</Text> : null}
      {capsule ? null : <Text color={accent}>{` ${hhmm(now)} `}</Text>}
    </>
  );

  return (
    <Box flexDirection="column" width={width} height={height - 1}>
      <Keys onKey={onKey} />

      <Box paddingX={1}>
        <Text color={accent} bold>Journal Partner</Text>
        <Spacer />
        <Text dimColor>? 帮助 · h ‹ 换天 › l</Text>
      </Box>

      {mode === 'help' ? (
        // Help borrows the compose and completion rows so it fits small terminals.
        <Panel title="按键帮助" right="按任意键返回" width={width} height={timelineRows + 6} color="blue" bodyProps={{ flexDirection: 'row' }}>
          {width >= 100 ? (
            <>
              <HelpColumn title="浏览（NORMAL）" rows={HELP_BROWSE} accent={accent} />
              <HelpColumn title="写作（INSERT）" rows={helpWrite} accent={accent} />
              <HelpColumn title="今日 TODO（Tab 切换）" rows={HELP_TODO} accent={accent} />
            </>
          ) : (
            <>
              <Box flexDirection="column" flexGrow={1} flexBasis={0}>
                <HelpColumn title="浏览（NORMAL）" rows={HELP_BROWSE} accent={accent} stacked />
                <HelpColumn title="今日 TODO（Tab 切换）" rows={HELP_TODO} accent={accent} stacked />
              </Box>
              <HelpColumn title="写作（INSERT）" rows={helpWrite} accent={accent} />
            </>
          )}
        </Panel>
      ) : (
        <>
      {(() => {
        const tray = todoEnabled && (wide || trayHeight > 0) ? (
          <TodoTray
            todos={todos}
            total={allTodos.length}
            open={openTodos}
            cursor={todoCursor}
            focused={focus === 'todos' && (mode === 'normal' || todoCompose)}
            enabled={todoEnabled}
            accent={accent}
            stamp={stamp}
            width={wide ? trayWidth : width}
            height={wide ? timelineRows + 2 : trayHeight}
            showCompleted={showCompleted}
            expanded={todoExpanded}
            collapsedRows={collapsedRows}
          />
        ) : null;
        const timeline = (
          <Panel title={view ? dayLabel(view.dateKey, date, now) : '时间线'} right={view ? (filter ? `过滤 ${entries.length}/${view.entries.length}` : `${entries.length} 条`) : ''}
            width={wide ? width - trayWidth : width} height={listRows + 2}
            color={mode === 'normal' && focus === 'timeline' ? accent : 'gray'}>
            {rows.length === 0 ? (
              <Text dimColor>{emptyText}</Text>
            ) : rows.map(row => (
              <EntryRow
                key={`${entries[row.index].lineIndex}`}
                entry={entries[row.index]}
                selected={row.index === cursor && mode !== 'insert' && focus === 'timeline'}
                accent={accent}
                stamp={stamp}
                tsWidth={tsWidth}
                bodyWidth={bodyWidth}
                height={row.height}
                lines={row.lines}
              />
            ))}
          </Panel>
        );
        return wide
          ? <Box height={timelineRows + 2} flexShrink={0}>{timeline}{tray}</Box>
          : <>{tray}{timeline}</>;
      })()}

      <Panel title={composeTitle} width={width} height={composeHeight} color={composeBorder}
        bodyProps={{ flexDirection: mode === 'insert' ? 'column' : 'row', justifyContent: mode === 'insert' ? 'flex-end' : undefined }}>
        {mode === 'confirm' && confirmTodo && currentTodo ? (
          <Text color="red" wrap="truncate-end">{`删除 TODO「${currentTodo.text.split('\n')[0]}」？按 y 确认，其他键取消`}</Text>
        ) : mode === 'confirm' && current ? (
          <Text color="red" wrap="truncate-end">{`删除 ${current.timestamp}「${displayText(current.text).split('\n')[0]}」？按 y 确认，其他键取消`}</Text>
        ) : mode === 'filter' ? (
          <>
            <Box marginRight={1} flexShrink={0}><Text color="yellow">/</Text></Box>
            <LineInput
              key={`f${inputKey}`}
              value={filter}
              onChange={value => { setFilter(value); setSelected(newestIndex(sortOrder)); }}
              onSubmit={() => setMode('normal')}
            />
            <Hint show={!filter} text="关键词或 #标签" />
          </>
        ) : mode === 'insert' ? (
          // Bottom-anchored: past the row cap the head scrolls away and the cursor stays visible.
          <Box flexShrink={0}>
            {/* Ink trims trailing spaces inside <Text>, so the gap is a margin. */}
            <Box marginRight={1} flexShrink={0}><Text color={editing ? 'yellow' : task ? 'yellow' : accent}>{prefix.trimEnd()}</Text></Box>
            <LineInput
              key={`i${inputKey}`}
              value={draft}
              onChange={value => { setDraft(value); setDismissedFor(null); }}
              onSubmit={submit}
              vim={vimEnabled ? vimMode : undefined}
              onVimMode={setVimMode}
              jk={vimEnabled && ui.jkEscape !== false}
            />
            <Hint show={!draft} text={editingTodo ? '修改这条 TODO…' : todoCompose ? '加入今日 TODO（写入 Planning 段）…' : task ? '写一条待办…' : '写点什么…  输入 # 补全标签'} />
          </Box>
        ) : (
          draft
            ? <Text dimColor wrap="truncate-end">{`${prefix}${draft}`}</Text>
            : <Hint show text="按 i 写一条备忘，t 写一条待办，? 查看全部按键" />
        )}
      </Panel>

      <Box paddingX={2} height={1} overflow="hidden">
        {candidates.map((item, index) => (
          <Text key={item.tag} inverse={index === completion} color={index === completion ? undefined : 'cyan'}>
            {` ${item.tag} `}<Text dimColor>{String(item.count)}</Text>{' '}
          </Text>
        ))}
      </Box>
        </>
      )}

      {capsule ? (
        // lualine-style: a rounded mode block, then a lifted strip with the details, closed by a round cap.
        <Box height={1}>
          <Text color={modeColor}>{CAP_LEFT}</Text>
          <Text backgroundColor={modeColor} color="black" bold>{` ${modeLabel} `}</Text>
          <Box flexGrow={1} backgroundColor={barColor}>
            {statusBody}
          </Box>
          <Text backgroundColor={accent} color="black" bold>{` ${hhmm(now)} `}</Text>
          <Text color={accent}>{CAP_RIGHT}</Text>
        </Box>
      ) : (
        <Box height={1}>
          <Text backgroundColor={modeColor} color="black" bold>{` ${modeLabel} `}</Text>
          {statusBody}
        </Box>
      )}
    </Box>
  );
}
