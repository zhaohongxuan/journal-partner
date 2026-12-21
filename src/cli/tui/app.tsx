/**
 * Journal Partner TUI (Ink). A modal, neovim-style day view:
 * header · timeline window · compose line · completion row · status line · key hints.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Spacer, Text, useApp, useInput, useWindowSize, type Key } from 'ink';
import TextInput from 'ink-text-input';
import { sortJournalEntries, type JournalEntry } from '../../core/section';
import { getTimestampFormats } from '../../core/time-format';
import type { DayView, EntryRef, JournalStore, TagCount } from '../journal-store';
import { addDays } from '../vault';
import {
  acceptTag, dayLabel, deleteLastWord, displayText, matchesFilter,
  splitTags, tagCandidates, textWidth, wrappedLines,
} from './format';

export type Mode = 'normal' | 'insert' | 'filter' | 'confirm' | 'help';
type Tone = 'ok' | 'warn' | 'error' | 'info';

export interface AppProps {
  store: JournalStore;
  date: Date;
  /** Timestamp/badge color shared with the Obsidian plugin. */
  accent: string;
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
const CHROME_ROWS = 10;
const MAX_SELECTED_ROWS = 3;
/** Input-box hint color: readable on dark terminals, distinct from typed text. */
const HINT_COLOR = '#c4b5fd';

const HELP_BROWSE: Array<[string, string]> = [
  ['j k ↑ ↓', '上下移动'],
  ['g G', '到顶 / 到底'],
  ['h l ← →', '前一天 / 后一天'],
  ['.', '回到今天'],
  ['x 空格', '完成 / 取消完成待办'],
  ['e / E', '编辑 / 在 $EDITOR 编辑'],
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
  ['Ctrl+E', '用 $EDITOR 写多行'],
  ['Ctrl+W', '删除上一个词'],
  ['Ctrl+U', '清空输入'],
  ['Esc', '回到浏览（保留草稿）'],
];

const HINTS: Record<Mode, string> = {
  normal: 'i 写 · t 待办 · j/k 移动 · x 完成 · e 编辑 · d 删除 · h/l 换天 · / 过滤 · ? 帮助 · q 退出',
  insert: 'Enter 保存 · Tab 补全标签 · Ctrl+T 备忘/待办 · Ctrl+E $EDITOR · Ctrl+W 删词 · Esc 返回',
  filter: '输入关键词或 #标签实时过滤 · Enter 确认 · Esc 清除',
  confirm: 'y 删除 · 其他任意键取消',
  help: '按任意键返回',
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误';
}

function hhmm(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Runs before TextInput's listener (mounted earlier), so it can veto edits. */
function Keys({ onKey }: { onKey: (input: string, key: Key) => void }): null {
  useInput(onKey);
  return null;
}

/** Shown after the cursor while the field is empty (TextInput's own placeholder is fixed grey). */
function Hint({ text, show }: { text: string; show: boolean }): React.ReactElement | null {
  return show ? <Text color={HINT_COLOR} italic wrap="truncate-end">{text}</Text> : null;
}

function Tagged({ text }: { text: string }): React.ReactElement {
  return (
    <>
      {splitTags(text).map((segment, index) => (
        <Text key={index} color={segment.tag ? 'cyan' : undefined}>{segment.text}</Text>
      ))}
    </>
  );
}

interface RowProps {
  entry: JournalEntry;
  selected: boolean;
  accent: string;
  tsWidth: number;
  bodyWidth: number;
  height: number;
}

function EntryRow({ entry, selected, accent, tsWidth, bodyWidth, height }: RowProps): React.ReactElement {
  const isTask = entry.type === 'task';
  const done = isTask && Boolean(entry.completed);
  const body = displayText(entry.text);
  const shown = selected ? body : body.split('\n')[0] + (body.includes('\n') ? ' ↵' : '');
  return (
    <Box height={height} flexShrink={0} overflow="hidden">
      <Text color={accent}>{selected ? '▌' : ' '}</Text>
      <Text color={accent} bold={selected}>{` ${entry.timestamp.padEnd(tsWidth)} `}</Text>
      {isTask ? <Text color={done ? 'green' : 'yellow'}>{done ? '[x] ' : '[ ] '}</Text> : null}
      <Box width={Math.max(4, bodyWidth - (isTask ? 4 : 0))}>
        <Text wrap={selected ? 'wrap' : 'truncate-end'} dimColor={done} strikethrough={done} bold={selected && !done}>
          <Tagged text={shown} />
        </Text>
      </Box>
    </Box>
  );
}

function HelpColumn({ title, rows, accent }: { title: string; rows: Array<[string, string]>; accent: string }): React.ReactElement {
  return (
    <Box flexDirection="column" flexGrow={1} flexBasis={0}>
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
  const { store, accent } = props;
  const clock = props.now ?? (() => new Date());
  const runEditor = props.editText;
  const { exit, suspendTerminal } = useApp();
  const size = useWindowSize();
  const width = Math.max(40, size.columns || 80);
  const height = Math.max(CHROME_ROWS + 3, size.rows || 24);
  const timelineRows = height - CHROME_ROWS;

  const [date, setDate] = useState<Date>(props.date);
  const [view, setView] = useState<DayView | null>(null);
  const [mode, setMode] = useState<Mode>(props.startInInsert ? 'insert' : 'normal');
  const [draft, setDraft] = useState(props.draft ?? '');
  const [task, setTask] = useState(Boolean(props.task));
  const [editing, setEditing] = useState<EntryRef | null>(null);
  const [filter, setFilter] = useState('');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(store.settings.sortOrder);
  const [selected, setSelected] = useState(0);
  const [message, setMessage] = useState<{ text: string; tone: Tone } | null>(null);
  const [tags, setTags] = useState<TagCount[]>([]);
  const [completionIndex, setCompletionIndex] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [now, setNow] = useState(clock());
  const [busy, setBusy] = useState(false);
  const written = useRef(0);
  const swallow = useRef(false);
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

  const formats = useMemo(() => getTimestampFormats(store.settings), [store]);
  const entries = useMemo(
    () => (view ? sortJournalEntries(view.entries, sortOrder, formats).filter(entry => matchesFilter(entry, filter)) : []),
    [view, sortOrder, formats, filter],
  );
  const cursor = Math.min(selected, Math.max(0, entries.length - 1));
  const current: JournalEntry | null = entries[cursor] ?? null;

  const candidates = mode === 'insert' && dismissedFor !== draft ? tagCandidates(draft, tags) : [];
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
    setSelected(sortOrder === 'desc' ? 0 : Number.MAX_SAFE_INTEGER);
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

  const submit = (value: string): void => {
    const text = value.trim();
    if (!text) { notify('内容为空', 'warn'); return; }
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
    setSelected(0);
  };

  const leaveInsert = (): void => {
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
    swallow.current = false;

    if (mode === 'insert' || mode === 'filter') {
      // Keys the text field must not see as characters.
      if (key.ctrl || key.meta || key.escape || key.tab) swallow.current = true;
      if (key.escape || (key.ctrl && input === 'c')) {
        if (mode === 'filter') { setFilter(''); setMode('normal'); return; }
        if (key.escape && candidates.length > 0) { setDismissedFor(draft); return; }
        leaveInsert();
        return;
      }
      if (mode === 'filter') {
        if (key.ctrl && input === 'u') setFilter('');
        if (key.ctrl || key.meta) remountInput();
        return;
      }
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
        if (editing) notify('编辑已有条目时不能切换类型', 'warn');
        else setTask(value => !value);
      } else if (key.ctrl && input === 'u') {
        setDraft('');
      } else if (key.ctrl && input === 'w') {
        setDraft(deleteLastWord(draft));
      }
      if (key.ctrl || key.meta) remountInput();
      return;
    }

    if (mode === 'help') { setMode('normal'); return; }

    if (mode === 'confirm') {
      setMode('normal');
      if (input === 'y' || input === 'Y') removeSelected();
      else notify('已取消删除');
      return;
    }

    // ── normal mode ──
    if (input === 'q' || (key.ctrl && input === 'c')) { quit(); return; }
    if (input === 'j' || key.downArrow) { move(1); return; }
    if (input === 'k' || key.upArrow) { move(-1); return; }
    if (input === 'g' || key.home) { setSelected(0); return; }
    if (input === 'G' || key.end) { setSelected(Math.max(0, entries.length - 1)); return; }
    if (key.pageDown || (key.ctrl && input === 'd')) { move(Math.max(1, timelineRows - 1)); return; }
    if (key.pageUp || (key.ctrl && input === 'u')) { move(-Math.max(1, timelineRows - 1)); return; }
    if (input === 'h' || key.leftArrow || input === '[') { shiftDay(-1); return; }
    if (input === 'l' || key.rightArrow || input === ']') { shiftDay(1); return; }
    if (input === '.') { setDate(clock()); setSelected(0); return; }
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
      setSelected(0);
      notify(next === 'desc' ? '排序：新 → 旧' : '排序：旧 → 新');
      return;
    }
    if (input === 'r') { void reload(); notify('已刷新'); return; }
    if (input === '?') { setMode('help'); }
  };

  const guard = (set: (value: string) => void) => (value: string): void => {
    if (!swallow.current) set(value);
  };

  // ── layout ──
  const inner = width - 4;
  const tsWidth = entries.reduce((max, entry) => Math.max(max, textWidth(entry.timestamp)), 5);
  const bodyWidth = inner - tsWidth - 3;
  const heightOf = (index: number): number => (index === cursor
    ? Math.min(MAX_SELECTED_ROWS, wrappedLines(displayText(entries[index].text), bodyWidth - (entries[index].type === 'task' ? 4 : 0)))
    : 1);
  let top = Math.max(0, Math.min(cursor - Math.floor(timelineRows / 2), entries.length - timelineRows));
  const span = (from: number): number => {
    let used = 0;
    for (let index = from; index <= cursor; index++) used += heightOf(index);
    return used;
  };
  while (top < cursor && span(top) > timelineRows) top++;
  const rows: Array<{ index: number; height: number }> = [];
  for (let index = top, used = 0; index < entries.length && used < timelineRows; index++) {
    const rowHeight = Math.min(heightOf(index), timelineRows - used);
    rows.push({ index, height: rowHeight });
    used += rowHeight;
  }

  const openTasks = view ? view.entries.filter(entry => entry.type === 'task' && !entry.completed).length : 0;
  const allTasks = view ? view.entries.filter(entry => entry.type === 'task').length : 0;
  const stats = view
    ? ` · ${view.entries.length} 条${allTasks ? ` · 待办 ${openTasks}/${allTasks}` : ''}${filter ? ` · 过滤“${filter}” ${entries.length}` : ''}`
    : '';

  const modeLabel = mode === 'insert' ? (editing ? 'EDIT' : 'INSERT') : mode.toUpperCase();
  const modeColor = mode === 'insert' ? 'green' : mode === 'filter' ? 'yellow' : mode === 'confirm' ? 'red' : mode === 'help' ? 'blue' : accent;
  const toneColor: Record<Tone, string> = { ok: 'green', warn: 'yellow', error: 'red', info: 'gray' };
  const prefix = editing ? `✎ ${editing.timestamp} ` : task ? '[ ] ' : '› ';
  const composeBorder = mode === 'insert' ? 'green' : mode === 'filter' ? 'yellow' : mode === 'confirm' ? 'red' : 'gray';

  let emptyText = '加载中…';
  if (view) {
    if (filter) emptyText = `没有匹配“${filter}”的记录 · Esc 清除过滤`;
    else if (!view.exists) emptyText = '这一天还没有日记文件，写下第一条时会自动创建';
    else emptyText = '还没有记录，按 i 写下第一条';
  }

  return (
    <Box flexDirection="column" width={width} height={height - 1}>
      <Keys onKey={onKey} />

      <Box paddingX={1}>
        <Text color={accent} bold>Journal Partner</Text>
        <Text>{`  ${view ? dayLabel(view.dateKey, date, now) : ''}`}</Text>
        <Spacer />
        <Text dimColor>h ‹ 换天 › l</Text>
      </Box>

      {mode === 'help' ? (
        // Help borrows the compose and completion rows so it fits small terminals.
        <Box borderStyle="round" borderColor="blue" paddingX={1} height={timelineRows + 6} overflow="hidden">
          <HelpColumn title="浏览（NORMAL）" rows={HELP_BROWSE} accent={accent} />
          <HelpColumn title="写作（INSERT）" rows={HELP_WRITE} accent={accent} />
        </Box>
      ) : (
        <>
      <Box borderStyle="round" borderColor={mode === 'normal' ? accent : 'gray'} flexDirection="column" paddingX={1} height={timelineRows + 2} overflow="hidden">
        {rows.length === 0 ? (
          <Text dimColor>{emptyText}</Text>
        ) : rows.map(row => (
          <EntryRow
            key={`${entries[row.index].lineIndex}`}
            entry={entries[row.index]}
            selected={row.index === cursor && mode !== 'insert'}
            accent={accent}
            tsWidth={tsWidth}
            bodyWidth={bodyWidth}
            height={row.height}
          />
        ))}
      </Box>

      <Box borderStyle="round" borderColor={composeBorder} paddingX={1} height={3}>
        {mode === 'confirm' && current ? (
          <Text color="red" wrap="truncate-end">{`删除 ${current.timestamp}「${displayText(current.text).split('\n')[0]}」？按 y 确认，其他键取消`}</Text>
        ) : mode === 'filter' ? (
          <>
            <Text color="yellow">/ </Text>
            <TextInput
              key={`f${inputKey}`}
              value={filter}
              onChange={guard(value => { setFilter(value); setSelected(0); })}
              onSubmit={() => setMode('normal')}
            />
            <Hint show={!filter} text="关键词或 #标签" />
          </>
        ) : mode === 'insert' ? (
          <>
            <Text color={editing ? 'yellow' : task ? 'yellow' : accent}>{prefix}</Text>
            <TextInput
              key={`i${inputKey}`}
              value={draft}
              onChange={guard(value => { setDraft(value); setDismissedFor(null); })}
              onSubmit={submit}
            />
            <Hint show={!draft} text={task ? '写一条待办…' : '写点什么…  输入 # 补全标签'} />
          </>
        ) : (
          draft
            ? <Text dimColor wrap="truncate-end">{`${prefix}${draft}`}</Text>
            : <Hint show text="按 i 写一条备忘，t 写一条待办，? 查看全部按键" />
        )}
      </Box>

      <Box paddingX={2} height={1} overflow="hidden">
        {candidates.map((item, index) => (
          <Text key={item.tag} inverse={index === completion} color={index === completion ? undefined : 'cyan'}>
            {` ${item.tag} `}<Text dimColor>{String(item.count)}</Text>{' '}
          </Text>
        ))}
      </Box>
        </>
      )}

      <Box height={1}>
        <Text backgroundColor={modeColor} color="black" bold>{` ${modeLabel} `}</Text>
        <Box flexShrink={1}>
          <Text wrap="truncate-middle">{` ${view ? view.relativePath : '…'}${view && !view.exists ? ' [新]' : ''}${props.dryRun ? ' [dry-run]' : ''}`}</Text>
        </Box>
        <Text dimColor wrap="truncate-end">{stats}</Text>
        <Spacer />
        {busy ? <Text color="yellow">{'… '}</Text> : null}
        {message ? <Text color={toneColor[message.tone]} wrap="truncate-end">{`${message.text} `}</Text> : null}
        <Text color={accent}>{` ${hhmm(now)} `}</Text>
      </Box>

      <Box paddingX={1} height={1}>
        <Text dimColor wrap="truncate-end">{HINTS[mode]}</Text>
      </Box>
    </Box>
  );
}
