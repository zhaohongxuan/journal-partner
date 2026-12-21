/**
 * Single-line editing with a cursor, kept pure so it can be tested without a terminal.
 * The cursor is a UTF-16 index that always sits on a grapheme boundary, so emoji and
 * combined characters move and delete as one unit.
 */

export interface EditState {
  value: string;
  cursor: number;
}

/** The subset of Ink's `Key` the editor reads. */
export interface EditKey {
  leftArrow?: boolean;
  rightArrow?: boolean;
  home?: boolean;
  end?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

/** Grapheme start offsets of `value`, plus its length as the final boundary. */
function boundaries(value: string): number[] {
  const out: number[] = [];
  for (const part of graphemes.segment(value)) out.push(part.index);
  out.push(value.length);
  return out;
}

function clamp(state: EditState): EditState {
  const cursor = Math.max(0, Math.min(state.cursor, state.value.length));
  return cursor === state.cursor ? state : { value: state.value, cursor };
}

export function charLeft(state: EditState): number {
  const before = boundaries(state.value).filter(offset => offset < state.cursor);
  return before.length ? before[before.length - 1] : 0;
}

export function charRight(state: EditState): number {
  return boundaries(state.value).find(offset => offset > state.cursor) ?? state.value.length;
}

/** Start of the word at or before the cursor (CJK text is split into words too). */
export function wordLeft(state: EditState): number {
  let target = 0;
  for (const part of words.segment(state.value)) {
    if (part.index >= state.cursor) break;
    if (part.isWordLike) target = part.index;
  }
  return target;
}

/** End of the word at or after the cursor. */
export function wordRight(state: EditState): number {
  for (const part of words.segment(state.value)) {
    const end = part.index + part.segment.length;
    if (part.isWordLike && end > state.cursor) return end;
  }
  return state.value.length;
}

/** Readline's unix-word-rubout: back over spaces, then over the non-space run. */
export function spaceWordLeft(state: EditState): number {
  const head = state.value.slice(0, state.cursor);
  return head.replace(/\S*\s*$/u, '').length;
}

function remove(state: EditState, from: number, to: number): EditState {
  if (from >= to) return state;
  return { value: state.value.slice(0, from) + state.value.slice(to), cursor: from };
}

export function insertText(state: EditState, text: string): EditState {
  return {
    value: state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    cursor: state.cursor + text.length,
  };
}

/**
 * Apply one keypress. Returns the new state, or null when the key is not an editing key
 * (so the caller can leave it to the surrounding app: Enter, Tab, Esc, ↑ ↓, Ctrl+E/T/C, ...).
 */
export function applyKey(raw: EditState, input: string, key: EditKey): EditState | null {
  const state = clamp(raw);
  const withCtrl = key.ctrl === true;
  const withMeta = key.meta === true;

  if (key.leftArrow) {
    return { value: state.value, cursor: withCtrl || withMeta ? wordLeft(state) : charLeft(state) };
  }
  if (key.rightArrow) {
    return { value: state.value, cursor: withCtrl || withMeta ? wordRight(state) : charRight(state) };
  }
  if (key.home) return { value: state.value, cursor: 0 };
  if (key.end) return { value: state.value, cursor: state.value.length };

  if (key.backspace || key.delete) {
    // Terminals send DEL for Backspace, which Ink reports as `delete`; both erase to the left.
    if (withMeta) return remove(state, wordLeft(state), state.cursor);
    return remove(state, charLeft(state), state.cursor);
  }

  if (withCtrl) {
    switch (input) {
      case 'a': return { value: state.value, cursor: 0 };
      case 'b': return { value: state.value, cursor: charLeft(state) };
      case 'f': return { value: state.value, cursor: charRight(state) };
      case 'd': return remove(state, state.cursor, charRight(state));
      case 'h': return remove(state, charLeft(state), state.cursor);
      case 'k': return remove(state, state.cursor, state.value.length);
      case 'u': return remove(state, 0, state.cursor);
      case 'w': return remove(state, spaceWordLeft(state), state.cursor);
      default: return null;
    }
  }

  if (withMeta) {
    switch (input) {
      case 'b': return { value: state.value, cursor: wordLeft(state) };
      case 'f': return { value: state.value, cursor: wordRight(state) };
      case 'd': return remove(state, state.cursor, wordRight(state));
      default: return null;
    }
  }

  if (key.return || key.escape || key.tab || key.upArrow || key.downArrow || key.pageUp || key.pageDown) return null;
  if (!input) return null;
  return insertText(state, input);
}

// ── vim normal mode ────────────────────────────────────────────────────────

export interface VimSession {
  state: EditState;
  /** An operator or `r` waiting for its target: '', 'd', 'c', 'y' or 'r'. */
  pending: string;
  /** The unnamed register: what the last delete or yank removed. */
  register: string;
}

export interface VimOutcome extends VimSession {
  mode: 'normal' | 'insert';
  /** The caller should push the pre-command state onto its undo stack. */
  checkpoint: boolean;
  /** `u`: the caller restores the previous undo entry instead of using `state`. */
  undo: boolean;
}

/** Start offset of the last grapheme (the rightmost position normal mode may rest on). */
function lastCharStart(value: string): number {
  const bounds = boundaries(value);
  return bounds.length >= 2 ? bounds[bounds.length - 2] : 0;
}

/** Normal mode never rests past the last character. */
export function clampNormal(state: EditState): EditState {
  const cursor = Math.min(state.cursor, lastCharStart(state.value));
  return cursor === state.cursor ? state : { value: state.value, cursor };
}

/** Where `h` lands when entering normal mode from insert (vim moves one to the left). */
export function enterNormal(state: EditState): EditState {
  return clampNormal({ value: state.value, cursor: state.cursor > 0 ? charLeft(state) : 0 });
}

function nextWordStart(state: EditState): number {
  for (const part of words.segment(state.value)) {
    if (part.isWordLike && part.index > state.cursor) return part.index;
  }
  return state.value.length;
}

/** Start of the last grapheme of the word the cursor is in or the next one (vim `e`). */
function wordEnd(state: EditState): number {
  const bounds = boundaries(state.value);
  for (const part of words.segment(state.value)) {
    if (!part.isWordLike) continue;
    const end = part.index + part.segment.length;
    const last = bounds.filter(offset => offset < end).pop() ?? 0;
    if (last > state.cursor) return last;
  }
  return lastCharStart(state.value);
}

function firstNonBlank(value: string): number {
  const index = value.search(/\S/u);
  return index < 0 ? 0 : index;
}

const MOTIONS = new Set(['h', 'l', 'w', 'b', 'e', '0', '^', '$']);

/** Where a plain motion moves the cursor in normal mode. */
function moveTarget(state: EditState, motion: string): number {
  switch (motion) {
    case 'h': return charLeft(state);
    case 'l': return charRight(state);
    case 'w': return nextWordStart(state);
    case 'b': return wordLeft(state);
    case 'e': return wordEnd(state);
    case '0': return 0;
    case '^': return firstNonBlank(state.value);
    default: return lastCharStart(state.value); // '$'
  }
}

/** The text span an operator (`d`, `c`, `y`) covers for a motion, as [from, to). */
function operatorRange(state: EditState, operator: string, motion: string): [number, number] | null {
  const { value, cursor } = state;
  if (!value) return null;
  // `cw` on a non-blank behaves like `ce`.
  const m = operator === 'c' && motion === 'w' && /\S/u.test(value.slice(cursor, charRight(state))) ? 'e' : motion;
  switch (m) {
    case 'w': return [cursor, nextWordStart(state)];
    case 'e': return [cursor, charRight({ value, cursor: wordEnd(state) })];
    case 'b': return [wordLeft(state), cursor];
    case '0': return [0, cursor];
    case '^': {
      const start = firstNonBlank(value);
      return start <= cursor ? [start, cursor] : [cursor, start];
    }
    case '$': return [cursor, value.length];
    case 'h': return [charLeft(state), cursor];
    default: return [cursor, charRight(state)]; // 'l'
  }
}

/** Apply `operator` over [from, to). Yanks, and for d/c also removes the span. */
function applyOperator(session: VimSession, operator: string, from: number, to: number): VimOutcome {
  const { state } = session;
  const text = state.value.slice(from, to);
  const register = text || session.register;
  if (operator === 'y') {
    return { state: { value: state.value, cursor: from }, pending: '', register, mode: 'normal', checkpoint: false, undo: false };
  }
  const next = { value: state.value.slice(0, from) + state.value.slice(to), cursor: from };
  if (operator === 'c') return { state: next, pending: '', register, mode: 'insert', checkpoint: true, undo: false };
  return { state: clampNormal(next), pending: '', register, mode: 'normal', checkpoint: text !== '', undo: false };
}

function paste(session: VimSession, after: boolean): VimOutcome {
  const { state, register } = session;
  if (!register) return { ...session, pending: '', mode: 'normal', checkpoint: false, undo: false };
  const at = after && state.value ? charRight(state) : state.cursor;
  const value = state.value.slice(0, at) + register + state.value.slice(at);
  const cursor = at + lastCharStart(register);
  return { state: { value, cursor }, pending: '', register, mode: 'normal', checkpoint: true, undo: false };
}

/**
 * One keypress in the input's vim normal mode. Returns null for keys the app owns
 * (Enter, Esc, Tab, ↑ ↓, Ctrl+E/T/C). Unknown plain letters are swallowed so they never insert text.
 * Counts (`3w`) and visual mode are not supported.
 */
export function vimKey(session: VimSession, input: string, key: EditKey): VimOutcome | null {
  const state = clampNormal(session.state);
  const idle = (patch: Partial<VimOutcome> = {}): VimOutcome => ({
    state, pending: '', register: session.register, mode: 'normal', checkpoint: false, undo: false, ...patch,
  });

  if (key.return || key.escape || key.tab || key.upArrow || key.downArrow || key.pageUp || key.pageDown) return null;

  // Arrows, Home/End and Ctrl/Alt shortcuts behave as in the plain editor, then stay inside the text.
  if (key.leftArrow || key.rightArrow || key.home || key.end || key.backspace || key.delete || key.ctrl || key.meta) {
    const result = applyKey(state, input, key);
    if (!result) return null;
    const changed = result.value !== state.value;
    return idle({ state: clampNormal(result), checkpoint: changed });
  }
  if (!input) return null;
  // A paste arrives as several characters; commands are single keys.
  if (graphemes.segment(input).containing(0)?.segment !== input) return idle();

  const { pending } = session;
  if (pending === 'r') {
    if (!state.value) return idle();
    const end = charRight(state);
    const value = state.value.slice(0, state.cursor) + input + state.value.slice(end);
    return idle({ state: { value, cursor: state.cursor }, checkpoint: true });
  }
  if (pending === 'd' || pending === 'c' || pending === 'y') {
    const current = { ...session, state };
    if (input === pending) return state.value ? applyOperator(current, pending, 0, state.value.length) : idle();
    if (MOTIONS.has(input)) {
      const range = operatorRange(state, pending, input);
      return range && range[0] < range[1] ? applyOperator(current, pending, range[0], range[1]) : idle();
    }
    return idle(); // anything else cancels the operator
  }

  const current = { ...session, state };
  if (MOTIONS.has(input)) return idle({ state: clampNormal({ value: state.value, cursor: moveTarget(state, input) }) });
  switch (input) {
    case 'x': return state.value ? applyOperator(current, 'd', state.cursor, charRight(state)) : idle();
    case 'X': return state.cursor > 0 ? applyOperator(current, 'd', charLeft(state), state.cursor) : idle();
    case 'D': return state.value ? applyOperator(current, 'd', state.cursor, state.value.length) : idle();
    case 'C': return applyOperator(current, 'c', state.cursor, state.value.length);
    case 's': return state.value ? applyOperator(current, 'c', state.cursor, charRight(state)) : idle({ mode: 'insert' });
    case 'S': return applyOperator(current, 'c', 0, state.value.length);
    case 'i': return idle({ mode: 'insert' });
    case 'a': return idle({ state: { value: state.value, cursor: state.value ? charRight(state) : 0 }, mode: 'insert' });
    case 'I': return idle({ state: { value: state.value, cursor: firstNonBlank(state.value) }, mode: 'insert' });
    case 'A': return idle({ state: { value: state.value, cursor: state.value.length }, mode: 'insert' });
    case 'p': return paste(current, true);
    case 'P': return paste(current, false);
    case 'u': return idle({ undo: true });
    case 'd': case 'c': case 'y': case 'r': return idle({ pending: input });
    default: return idle();
  }
}

// ── jk escape ──────────────────────────────────────────────────────────────

/** `jk` counts as the escape chord only when `k` follows `j` within this many milliseconds. */
export const JK_TIMEOUT_MS = 300;

/** Where and when a plain `j` was just typed in insert mode. */
export interface JkMark {
  /** Cursor offset right after the typed `j`. */
  cursor: number;
  at: number;
}

function plain(key: EditKey): boolean {
  return !key.ctrl && !key.meta;
}

/** Remember a just-typed `j` so a quick `k` can turn the pair into Esc. */
export function jkMark(before: EditState, after: EditState, input: string, key: EditKey, now: number): JkMark | null {
  if (input !== 'j' || !plain(key)) return null;
  if (after.value.length !== before.value.length + 1 || after.cursor !== before.cursor + 1) return null;
  return { cursor: after.cursor, at: now };
}

/**
 * `k` typed right after `j`: returns the text with that `j` removed (cursor where it was), meaning
 * "leave insert mode". Returns null when the pair was typed slowly or something moved the cursor,
 * so the `k` is ordinary text and `jk` can still be written by typing it deliberately.
 */
export function jkEscape(state: EditState, mark: JkMark | null, now: number, input: string, key: EditKey): EditState | null {
  if (!mark || input !== 'k' || !plain(key)) return null;
  if (now - mark.at > JK_TIMEOUT_MS || state.cursor !== mark.cursor) return null;
  if (state.value.slice(state.cursor - 1, state.cursor) !== 'j') return null;
  return { value: state.value.slice(0, state.cursor - 1) + state.value.slice(state.cursor), cursor: state.cursor - 1 };
}
