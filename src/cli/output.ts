/** Terminal rendering: colored human output or machine-readable JSON. */
import { extractTags, type JournalEntry } from '../core/section';

const C = {
  reset: '\x1b[0m',
  purple: '\x1b[38;2;124;58;237m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  gray: '\x1b[90m',
  strike: '\x1b[9m',
};

export function useColor(noColor: boolean, configColor?: boolean): boolean {
  if (noColor || configColor === false || process.env.NO_COLOR) return false;
  return Boolean(process.stdout.isTTY);
}

function paint(text: string, color: string, enabled: boolean): string {
  return enabled ? `${color}${text}${C.reset}` : text;
}

export function renderEntry(entry: JournalEntry, color: boolean): string {
  const task = entry.type === 'task';
  const box = task ? (entry.completed ? '[x]' : '[ ]') : '';
  let ts = paint(entry.timestamp, C.purple, color);
  if (task && entry.completed) ts = paint(entry.timestamp, C.strike, color);
  const tags = extractTags(entry.text).map(tag => `#${tag}`);
  let text = entry.text;
  for (const tag of tags) {
    text = text.replace(tag, paint(tag, C.cyan, color));
  }
  const prefix = box ? `${box} ` : '';
  return `${ts}  ${prefix}${text}`;
}

export function printCapture(info: {
  timestamp: string;
  tags: string[];
  task: boolean;
  text: string;
  date: string;
  via?: 'obsidian';
  dryRun?: boolean;
  quiet: boolean;
  json: boolean;
  color: boolean;
}): void {
  if (info.quiet) return;
  if (info.json) {
    process.stdout.write(JSON.stringify({
      ok: true, date: info.date, timestamp: info.timestamp,
      type: info.task ? 'task' : 'memo', tags: info.tags, text: info.text,
      via: info.via ?? 'file',
    }) + '\n');
    return;
  }
  const check = paint('✓', C.green, info.color);
  const tags = info.tags.map(tag => paint(tag, C.cyan, info.color)).join(' ');
  const taskMark = info.task ? paint('[ ] ', C.gray, info.color) : '';
  const suffix = info.via ? paint('  (via Obsidian)', C.gray, info.color) : '';
  const drySuffix = info.dryRun ? paint('  (dry-run，未写入)', C.gray, info.color) : '';
  process.stdout.write(`${check} ${paint(info.timestamp, C.purple, info.color)}  ${taskMark}${tags ? tags + ' ' : ''}${info.text}${suffix}${drySuffix}\n`);
}

export function printEntries(entries: JournalEntry[], color: boolean, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(entries) + '\n');
    return;
  }
  for (const entry of entries) process.stdout.write(renderEntry(entry, color) + '\n');
}

export function printError(message: string): void {
  process.stderr.write(`jp: ${message}\n`);
}
