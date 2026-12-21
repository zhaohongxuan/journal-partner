/** Pure parsing and guarded checkbox updates for the planning task list. */
// Import the zero-dependency core directly so the terminal client can bundle this without CodeMirror.
import { parseJournalEntries } from './core/section';
import type { JournalPartnerSettings } from './core/section';
import { getTimestampPattern } from './core/time-format';

export interface DailyTodo extends PlanningTodo {
  source: 'planning' | 'journal';
  timestamp?: string;
}

type DailyTodoSettings = Pick<JournalPartnerSettings,
  'todoStartHeading' | 'todoEndHeading' | 'todoIncludeTimelineTasks'
  | 'targetHeading' | 'headingLevel' | 'timestampPattern'>
  & Partial<Pick<JournalPartnerSettings, 'timestampFormat' | 'timestampFormatHistory'>>;

export interface PlanningTodo {
  /** Zero-based line index in the entire document. */
  lineIndex: number;
  text: string;
  completed: boolean;
  /** Original line, including whitespace but excluding its line terminator. */
  sourceLine: string;
}

interface SourceLine {
  text: string;
  offset: number;
  visible: boolean;
}

const TASK_RE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])\](?:[ \t]+(.*))?$/;
const HEADING_RE = /^(#{1,6})(?:[ \t]+\S.*|[ \t]*)$/;

/** Keep original character offsets so updates never normalise line endings. */
function sourceLines(content: string): SourceLine[] {
  const lines: SourceLine[] = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let frontmatter = false;
  let fence = '';
  let fenceLength = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(content)) !== null) {
    if (match[0].length === 0) break;
    const text = match[1];
    const trimmed = text.trim();
    const line = { text, offset: match.index, visible: false };
    lines.push(line);

    if (lines.length === 1 && trimmed === '---') {
      frontmatter = true;
      continue;
    }
    if (frontmatter) {
      if (trimmed === '---' || trimmed === '...') frontmatter = false;
      continue;
    }
    if (fence) {
      const close = /^(`+|~+)[ \t]*$/.exec(trimmed);
      if (close && close[1][0] === fence && close[1].length >= fenceLength) {
        fence = '';
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      fence = open[1][0];
      fenceLength = open[1].length;
      continue;
    }
    line.visible = true;
  }
  return lines;
}

function planningBounds(lines: SourceLine[], startHeading: string, endHeading: string): [number, number] | null {
  const start = startHeading.trim();
  const end = endHeading.trim();
  const heading = HEADING_RE.exec(start);
  if (!heading || !HEADING_RE.test(end)) return null;
  const first = lines.findIndex(line => line.visible && line.text.trim() === start);
  if (first < 0) return null;

  // An explicit end after the start takes precedence over intervening headings.
  // Only absent end markers fall back to the start heading's section boundary.
  let fallback = lines.length;
  for (let i = first + 1; i < lines.length; i++) {
    if (!lines[i].visible) continue;
    const trimmed = lines[i].text.trim();
    if (trimmed === end) return [first + 1, i];
    const next = HEADING_RE.exec(trimmed);
    if (fallback === lines.length && next && next[1].length <= heading[1].length) {
      fallback = i;
    }
  }
  return [first + 1, fallback];
}

function parseLines(lines: SourceLine[], startHeading: string, endHeading: string): PlanningTodo[] {
  const bounds = planningBounds(lines, startHeading, endHeading);
  if (!bounds) return [];
  const todos: PlanningTodo[] = [];
  for (let i = bounds[0]; i < bounds[1]; i++) {
    if (!lines[i].visible) continue;
    const match = TASK_RE.exec(lines[i].text);
    if (!match) continue;
    todos.push({
      lineIndex: i,
      text: (match[3] ?? '').trim(),
      completed: match[2] !== ' ',
      sourceLine: lines[i].text,
    });
  }
  return todos;
}

/** Parse journal tasks through the shared entry parser, retaining absolute source locations. */
function journalTodos(lines: SourceLine[], settings: DailyTodoSettings): DailyTodo[] {
  const { headingLevel, targetHeading } = settings;
  const timestampPattern = getTimestampPattern(settings);
  if (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6) return [];
  const heading = '#'.repeat(headingLevel) + ' ' + targetHeading;
  const start = lines.findIndex(line => line.visible && line.text.trim() === heading);
  if (start < 0) return [];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i].visible && HEADING_RE.exec(lines[i].text.trim());
    if (next && next[1].length <= headingLevel) {
      end = i;
      break;
    }
  }

  // Blank hidden rows instead of removing them: parser indices must still map
  // exactly to source lines, and fenced examples must never become task entries.
  const body = lines.slice(start + 1, end).map(line => line.visible ? line.text : '').join('\n');
  return parseJournalEntries(body, timestampPattern)
    .filter(entry => entry.type === 'task')
    .map(entry => {
      const lineIndex = start + 1 + entry.lineIndex;
      return {
        lineIndex,
        text: entry.text,
        completed: entry.completed === true,
        sourceLine: lines[lineIndex].text,
        source: 'journal',
        timestamp: entry.timestamp,
      };
    });
}

/** Planning tasks first, followed by journal-only tasks in document order. */
export function parseDailyTodos(content: string, settings: DailyTodoSettings): DailyTodo[] {
  const lines = sourceLines(content);
  const planning: DailyTodo[] = parseLines(lines, settings.todoStartHeading, settings.todoEndHeading)
    .map(todo => ({ ...todo, source: 'planning' }));
  if (!settings.todoIncludeTimelineTasks) return planning;

  const journal = journalTodos(lines, settings);
  const byLine = new Map(journal.map(todo => [todo.lineIndex, todo]));
  const planningLines = new Set(planning.map(todo => todo.lineIndex));
  return [
    ...planning.map(todo => byLine.get(todo.lineIndex) ?? todo),
    ...journal.filter(todo => !planningLines.has(todo.lineIndex)),
  ];
}

/** Reparse the current scopes before changing a single checkbox character. */
export function setDailyTodoCompleted(
  content: string,
  todo: DailyTodo,
  completed: boolean,
  settings: DailyTodoSettings,
): string {
  const current = parseDailyTodos(content, settings).find(candidate =>
    candidate.lineIndex === todo.lineIndex
    && candidate.sourceLine === todo.sourceLine
    && candidate.source === todo.source);
  if (!current) throw new Error('Daily task changed or is no longer in its configured section.');
  if (current.completed === completed) return content;

  let checkboxOffset: number;
  if (current.source === 'planning') {
    checkboxOffset = TASK_RE.exec(current.sourceLine)[1].length;
  } else {
    const modern = /^([-*+]\s+\[)[ xX]\]/.exec(current.sourceLine);
    if (modern) {
      checkboxOffset = modern[1].length;
    } else {
      const markerLength = /^[-*+]\s+/.exec(current.sourceLine)[0].length;
      const timestampEnd = markerLength + current.timestamp.length;
      const legacy = /^(\s+\[)[ xX]\]/.exec(current.sourceLine.slice(timestampEnd));
      checkboxOffset = timestampEnd + legacy[1].length;
    }
  }
  const offset = sourceLines(content)[current.lineIndex].offset + checkboxOffset;
  return content.slice(0, offset) + (completed ? 'x' : ' ') + content.slice(offset + 1);
}

/** Replace only a task's descriptive text, keeping its marker, checkbox and timestamp bytes. */
export function setDailyTodoText(
  content: string,
  todo: DailyTodo,
  text: string,
  settings: DailyTodoSettings,
): string {
  const firstLine = /[^\r\n\u2028\u2029]*/.exec(text.trim())[0].trim();
  if (!firstLine) throw new Error('Task text must be a nonblank single line.');
  const current = parseDailyTodos(content, settings).find(candidate =>
    candidate &&
    candidate.lineIndex === todo.lineIndex
    && candidate.sourceLine === todo.sourceLine
    && candidate.source === todo.source);
  if (!current) throw new Error('Daily task changed or is no longer in its configured section.');
  const sourceLine = current.sourceLine;

  // Locate the exact text span so bare URLs and other prefix-identical cases stay intact.
  let textStart: number;
  if (current.source === 'planning') {
    textStart = TASK_RE.exec(sourceLine)[1].length + 2;
    const after = /^[ \t]+/.exec(sourceLine.slice(textStart));
    if (after) textStart += after[0].length;
  } else {
    const modern = /^([-*+]\s+)(\[[ xX]\][ \t]*)((?:\d{2}:\d{2})[ \t]*)?/.exec(sourceLine);
    if (modern && modern[3]) {
      // Modern format: - [ ] HH:MM text
      textStart = modern[1].length + modern[2].length + modern[3].length;
    } else {
      // Legacy format: - HH:MM [ ] text
      const markerLength = /^[-*+]\s+/.exec(sourceLine)[0].length;
      textStart = markerLength + current.timestamp.length;
      const legacy = /^(\s+\[[ xX]\][ \t]*)/.exec(sourceLine.slice(textStart));
      textStart += legacy[1].length;
    }
  }
  const remainder = sourceLine.slice(textStart);
  const head = current.text.split(/\r\n|\r|\n/, 1)[0].trim();
  if (!remainder.startsWith(head) || remainder.slice(head.length).trim() !== '') {
    throw new Error('Task text span could not be located safely.');
  }
  if (current.text === firstLine) return content;
  const offset = sourceLines(content)[current.lineIndex].offset + textStart;
  return content.slice(0, offset) + firstLine + content.slice(offset + head.length);
}

/**
 * Delete one parsed daily todo (planning or journal task) from `content`,
 * removing the whole task line and, for journal entries, any immediately
 * following continuation lines so multi-line tasks are removed atomically.
 *
 * The target is revalidated against a fresh parse (same guard as
 * `setDailyTodoCompleted`): if the line moved, changed, or left its configured
 * scope, this throws instead of touching an unrelated line. Returns the new
 * content; deleting never leaves an orphaned blank line behind.
 */
export function deleteDailyTodo(
  content: string,
  todo: DailyTodo,
  settings: DailyTodoSettings,
): string {
  const lines = sourceLines(content);
  const current = parseDailyTodos(content, settings).find(candidate =>
    candidate.lineIndex === todo.lineIndex
    && candidate.sourceLine === todo.sourceLine
    && candidate.source === todo.source);
  if (!current) throw new Error('Daily task changed or is no longer in its configured section.');

  const target = lines[current.lineIndex];
  if (!target) throw new Error('Daily task changed or is no longer in its configured section.');

  // Head line plus any continuation lines (journal entries may span several).
  let endIndex = current.lineIndex + 1;
  if (current.source === 'journal') {
    while (endIndex < lines.length && /^\s+\S/.test(lines[endIndex].text)) endIndex++;
  }

  // Character span: from the head line's offset through the end of the last
  // removed line, including its terminator so no blank line is left behind.
  const startOffset = target.offset;
  let endOffset = startOffset;
  for (let i = current.lineIndex; i < endIndex; i++) {
    const src = lines[i + 1];
    endOffset = src ? src.offset : content.length;
  }
  return content.slice(0, startOffset) + content.slice(endOffset);
}

/** Parse tasks between full Markdown headings (normally ## Planning / ## Journal). */
export function parsePlanningTodos(content: string, startHeading: string, endHeading: string): PlanningTodo[] {
  return parseLines(sourceLines(content), startHeading, endHeading);
}

/** Insert a plain task without changing existing source bytes or line endings. */
export function addPlanningTodo(content: string, text: string, startHeading: string, endHeading: string): string {
  const multiline = /[\r\n\u2028\u2029]/;
  const start = startHeading.trim();
  const end = endHeading.trim();
  if (!text.trim() || multiline.test(text)) {
    throw new Error('Planning task text must be a nonblank single line.');
  }
  if (multiline.test(startHeading) || multiline.test(endHeading)
    || !HEADING_RE.test(start) || !HEADING_RE.test(end) || start === end) {
    throw new Error('Planning headings must be valid, distinct Markdown headings.');
  }

  const newline = /\r\n|\r|\n/.exec(content)?.[0] ?? '\n';
  const task = `- [ ] ${text.trim()}${newline}`;
  const lines = sourceLines(content);
  const bounds = planningBounds(lines, start, end);
  if (bounds) {
    // Inserting immediately after the heading avoids nested sections and open fences.
    const offset = lines[bounds[0]]?.offset ?? content.length;
    const separator = offset > 0 && !/[\r\n]$/.test(content.slice(0, offset)) ? newline : '';
    return content.slice(0, offset) + separator + task + content.slice(offset);
  }

  const endLine = lines.find(line => line.visible && line.text.trim() === end);
  if (endLine) {
    return content.slice(0, endLine.offset) + start + newline + task + content.slice(endLine.offset);
  }

  const separator = !content ? '' : content.endsWith(newline + newline) ? ''
    : /[\r\n]$/.test(content) ? newline : newline + newline;
  const prefix = content + separator;
  // Probe through the same scanner: a heading appended inside unclosed YAML or a
  // code fence would be hidden, so refuse to silently create an invisible task.
  const probe = sourceLines(prefix + start);
  if (!probe[probe.length - 1]?.visible) {
    throw new Error('Cannot add a planning heading inside unclosed frontmatter or a code fence.');
  }
  return prefix + start + newline + task;
}

/** Revalidate a snapshot against the current section, then replace at most one character. */
export function setPlanningTodoCompleted(
  content: string,
  todo: PlanningTodo,
  completed: boolean,
  startHeading: string,
  endHeading: string,
): string {
  const lines = sourceLines(content);
  const current = parseLines(lines, startHeading, endHeading).find(
    candidate => candidate.lineIndex === todo.lineIndex && candidate.sourceLine === todo.sourceLine,
  );
  if (!current) throw new Error('Planning task changed or is no longer in the planning section.');
  if (current.completed === completed) return content;

  const match = TASK_RE.exec(current.sourceLine);
  const offset = lines[current.lineIndex].offset + match[1].length;
  return content.slice(0, offset) + (completed ? 'x' : ' ') + content.slice(offset + 1);
}
