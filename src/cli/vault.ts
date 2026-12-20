/** Resolve the daily note path for a vault, mirroring Obsidian's Daily Notes settings. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { CliConfig } from './config';

interface DailySettings { folder: string; format: string }

function readJson(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readDailySettings(vault: string, config: CliConfig): DailySettings {
  let folder = '';
  let format = 'YYYY-MM-DD';

  const core = readJson(path.join(vault, '.obsidian', 'daily-notes.json'));
  if (core) {
    if (typeof core.folder === 'string') folder = core.folder;
    if (typeof core.format === 'string' && core.format.trim()) format = core.format;
  }

  const periodic = readJson(path.join(vault, '.obsidian', 'periodic-notes.json'));
  if (periodic) {
    const daily = periodic.daily as Record<string, unknown> | undefined;
    if (daily && typeof daily === 'object') {
      if (typeof daily.folder === 'string') folder = daily.folder;
      if (typeof daily.format === 'string' && daily.format.trim()) format = daily.format;
    }
  }

  if (config.dailyFolder !== undefined) folder = config.dailyFolder;
  if (config.dailyFormat) format = config.dailyFormat;

  return { folder: folder.replace(/^\/+|\/+$/g, ''), format };
}

const pad = (value: number) => String(value).padStart(2, '0');
const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_SHORT = WEEKDAYS_LONG.map(day => day.slice(0, 3));

function weekNumber(date: Date): number {
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = (target.getDay() + 6) % 7;
  target.setDate(target.getDate() - day + 3);
  const firstThursday = new Date(target.getFullYear(), 0, 4);
  const firstDay = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDay + 3);
  return 1 + Math.round((target.getTime() - firstThursday.getTime()) / 604800000);
}

/** Substitute the moment-style tokens Obsidian uses in daily note filenames. */
export function formatDailyName(format: string, date: Date): string {
  const replacements: Array<[string, string]> = [
    ['YYYY', String(date.getFullYear())],
    ['YY', pad(date.getFullYear() % 100)],
    ['MM', pad(date.getMonth() + 1)],
    ['M', String(date.getMonth() + 1)],
    ['DD', pad(date.getDate())],
    ['D', String(date.getDate())],
    ['dddd', WEEKDAYS_LONG[date.getDay()]],
    ['ddd', WEEKDAYS_SHORT[date.getDay()]],
    ['dd', WEEKDAYS_SHORT[date.getDay()]],
    ['ww', pad(weekNumber(date))],
    ['HH', pad(date.getHours())],
    ['H', String(date.getHours())],
    ['mm', pad(date.getMinutes())],
    ['A', date.getHours() < 12 ? 'AM' : 'PM'],
    ['a', date.getHours() < 12 ? 'am' : 'pm'],
  ];
  const pattern = new RegExp(replacements.map(([token]) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return format.replace(pattern, match => replacements.find(([token]) => token === match)?.[1] ?? match);
}

/** Build the vault-relative path of the daily note for `date`. */
export function dailyNotePath(vault: string, date: Date, config: CliConfig): string {
  const { folder, format } = readDailySettings(vault, config);
  const name = formatDailyName(format, date) + '.md';
  return path.join(vault, folder, name);
}

/** Parse a YYYY-MM-DD override into a local Date at midnight. */
export function parseDate(input: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (!match) throw new Error(`日期格式应为 YYYY-MM-DD：${input}`);
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (date.getFullYear() !== Number(match[1]) || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) {
    throw new Error(`无效日期：${input}`);
  }
  return date;
}

/** Local-day key, `YYYY-MM-DD`. */
export function formatDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  copy.setDate(copy.getDate() + days);
  return copy;
}
