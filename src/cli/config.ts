/** Config resolution for the terminal client. Zero runtime dependencies. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_SETTINGS, type JournalPartnerSettings } from '../core/section';

/** Terminal-UI preferences from the `tui` block of config.json; independent of the Obsidian plugin's settings. */
export interface TuiConfig {
  /** `asc`: oldest first, newest at the bottom (default). `desc`: newest first. */
  sortOrder?: 'asc' | 'desc';
  /** TODO tray placement: `auto` = right when wide enough, else above; `right`, `top`, or `off`. */
  todo?: 'auto' | 'right' | 'top' | 'off';
  /** Terminal width (columns) from which `auto` puts the tray on the right. */
  todoMinColumns?: number;
  /** Show completed TODOs in the tray. Falls back to the plugin's `todoShowCompleted`. */
  showCompleted?: boolean;
  /** Maximum wrapped rows one timeline entry may take. */
  maxEntryRows?: number;
  /** vim keys in the compose box: Esc enters a normal mode (default on). */
  vimInput?: boolean;
  /** Typing `jk` quickly in insert mode acts as Esc (default on; needs vimInput). */
  jkEscape?: boolean;
  /** TODOs the tray shows before folding the rest behind "z 展开". */
  todoCollapsedRows?: number;
  /** Status bar look: `capsule` (rounded, needs a Nerd Font) or `plain`. */
  statusStyle?: 'capsule' | 'plain';
}

export interface CliConfig {
  vault?: string;
  dailyFolder?: string;
  dailyFormat?: string;
  heading?: string;
  headingLevel?: number;
  quiet?: boolean;
  color?: boolean;
  tui?: TuiConfig;
  /** Journal format settings for people without the Obsidian plugin (same keys as the plugin's data.json). */
  journal?: Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseTui(value: unknown): TuiConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const tui: TuiConfig = {};
  if (raw.sortOrder === 'asc' || raw.sortOrder === 'desc') tui.sortOrder = raw.sortOrder;
  if (raw.todo === 'auto' || raw.todo === 'right' || raw.todo === 'top' || raw.todo === 'off') tui.todo = raw.todo;
  const minColumns = asNumber(raw.todoMinColumns);
  if (minColumns !== undefined && minColumns >= 20) tui.todoMinColumns = Math.floor(minColumns);
  const showCompleted = asBool(raw.showCompleted);
  if (showCompleted !== undefined) tui.showCompleted = showCompleted;
  const maxRows = asNumber(raw.maxEntryRows);
  if (maxRows !== undefined && maxRows >= 1) tui.maxEntryRows = Math.floor(maxRows);
  const vimInput = asBool(raw.vimInput);
  if (vimInput !== undefined) tui.vimInput = vimInput;
  const jkEscape = asBool(raw.jkEscape);
  if (jkEscape !== undefined) tui.jkEscape = jkEscape;
  const collapsed = asNumber(raw.todoCollapsedRows);
  if (collapsed !== undefined && collapsed >= 1) tui.todoCollapsedRows = Math.floor(collapsed);
  if (raw.statusStyle === 'capsule' || raw.statusStyle === 'plain') tui.statusStyle = raw.statusStyle;
  return tui;
}

export function configPath(): string {
  return process.env.JP_CONFIG || path.join(os.homedir(), '.config', 'journal-partner', 'config.json');
}

/** Load ~/.config/journal-partner/config.json. Missing/invalid files are ignored. */
export function loadCliConfig(): CliConfig {
  const file = configPath();
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const config: CliConfig = {};
    const vault = asString(raw.vault);
    const folder = asString(raw.dailyFolder);
    const format = asString(raw.dailyFormat);
    const heading = asString(raw.heading);
    const level = asNumber(raw.headingLevel);
    const quiet = asBool(raw.quiet);
    const color = asBool(raw.color);
    if (vault) config.vault = vault;
    // An empty value means "follow Obsidian's Daily Notes setting".
    if (folder) config.dailyFolder = folder;
    if (format) config.dailyFormat = format;
    if (heading) config.heading = heading;
    if (level && level >= 1 && level <= 6) config.headingLevel = level;
    if (quiet !== undefined) config.quiet = quiet;
    if (color !== undefined) config.color = color;
    if (raw.journal && typeof raw.journal === 'object' && !Array.isArray(raw.journal)) {
      config.journal = raw.journal as Record<string, unknown>;
    }
    const tui = parseTui(raw.tui);
    if (tui) config.tui = tui;
    return config;
  } catch {
    return {};
  }
}

/** Expand a leading ~ without pulling in a shell. */
function expandHome(value: string): string {
  return value === '~' ? os.homedir()
    : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2))
      : value;
}

/** Files that mark a directory as a journal root besides Obsidian's own `.obsidian` folder. */
export const VAULT_MARKERS = ['.obsidian', '.journal-partner.json'];

function findVaultFrom(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (VAULT_MARKERS.some(marker => existsSync(path.join(dir, marker)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** True when the journal lives in an Obsidian vault (an `.obsidian` folder exists). */
export function isObsidianVault(vault: string): boolean {
  return existsSync(path.join(vault, '.obsidian'));
}

/**
 * --vault > JP_VAULT > config.json > walk up from cwd looking for `.obsidian` or `.journal-partner.json`.
 * An explicit path may be any existing folder: Obsidian is optional.
 */
export function resolveVault(explicit?: string): string {
  const candidate = explicit || process.env.JP_VAULT || loadCliConfig().vault;
  if (candidate) {
    const resolved = path.resolve(expandHome(candidate));
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`日记目录不存在：${resolved}（可以先用 jp init 创建，或手动 mkdir）`);
    }
    return resolved;
  }
  const found = findVaultFrom(process.cwd());
  if (!found) {
    throw new Error('找不到日记目录。请用 --vault、JP_VAULT 或配置 ~/.config/journal-partner/config.json 指定（可先运行 jp init）。');
  }
  return found;
}

/** Copy the recognised keys of a loosely-typed settings object onto `settings`; wrong types are skipped. */
export function applyJournalSettings(settings: JournalPartnerSettings, saved: Record<string, unknown>): void {
  const str = (key: keyof JournalPartnerSettings): void => {
    if (typeof saved[key] === 'string') (settings as unknown as Record<string, unknown>)[key] = saved[key];
  };
  const bool = (key: keyof JournalPartnerSettings): void => {
    if (typeof saved[key] === 'boolean') (settings as unknown as Record<string, unknown>)[key] = saved[key];
  };
  str('targetHeading');
  if (typeof saved.headingLevel === 'number' && saved.headingLevel >= 1 && saved.headingLevel <= 6) {
    settings.headingLevel = saved.headingLevel;
  }
  str('timestampPattern');
  str('timestampFormat');
  if (Array.isArray(saved.timestampFormatHistory)) {
    settings.timestampFormatHistory = saved.timestampFormatHistory.filter(
      (item): item is string => typeof item === 'string',
    );
  }
  if (saved.sortOrder === 'asc' || saved.sortOrder === 'desc') settings.sortOrder = saved.sortOrder;
  str('timestampColor');
  str('timestampBgColor');
  str('timestampColorDark');
  str('timestampBgColorDark');
  bool('todoEnabled');
  str('todoStartHeading');
  str('todoEndHeading');
  bool('todoShowCompleted');
  bool('todoIncludeTimelineTasks');
}

function readSettingsFile(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null; // malformed settings fall through to the next layer
  }
}

/**
 * Journal settings, later layers win:
 *   defaults < Obsidian plugin data.json < <vault>/.journal-partner.json < config.json "journal" < config.json heading/headingLevel
 * Only the first layer needs Obsidian; without it the rest still work.
 */
export function loadJournalSettings(vault: string, config: CliConfig): JournalPartnerSettings {
  const settings: JournalPartnerSettings = { ...DEFAULT_SETTINGS };
  const layers = [
    readSettingsFile(path.join(vault, '.obsidian', 'plugins', 'journal-partner', 'data.json')),
    readSettingsFile(path.join(vault, '.journal-partner.json')),
    config.journal ?? null,
  ];
  for (const layer of layers) if (layer) applyJournalSettings(settings, layer);
  if (config.heading) settings.targetHeading = config.heading;
  if (config.headingLevel) settings.headingLevel = config.headingLevel;
  return settings;
}
