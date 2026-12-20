/** Config resolution for the terminal client. Zero runtime dependencies. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_SETTINGS, type JournalPartnerSettings } from '../core/section';

export interface CliConfig {
  vault?: string;
  dailyFolder?: string;
  dailyFormat?: string;
  heading?: string;
  headingLevel?: number;
  quiet?: boolean;
  color?: boolean;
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

function findVaultFrom(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, '.obsidian'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** --vault > JP_VAULT > config.json > walk up from cwd looking for .obsidian. */
export function resolveVault(explicit?: string): string {
  const candidate = explicit || process.env.JP_VAULT || loadCliConfig().vault;
  if (candidate) {
    const resolved = path.resolve(expandHome(candidate));
    if (!existsSync(path.join(resolved, '.obsidian'))) {
      throw new Error(`不是有效的 Obsidian vault（缺少 .obsidian）：${resolved}`);
    }
    return resolved;
  }
  const found = findVaultFrom(process.cwd());
  if (!found) {
    throw new Error('找不到 vault。请用 --vault、JP_VAULT 或配置 ~/.config/journal-partner/config.json 指定。');
  }
  return found;
}

/**
 * Journal settings: Obsidian plugin data.json is the source of truth for the
 * few keys that affect file format; CLI config can override heading.
 */
export function loadJournalSettings(vault: string, config: CliConfig): JournalPartnerSettings {
  const settings: JournalPartnerSettings = { ...DEFAULT_SETTINGS };
  const dataFile = path.join(vault, '.obsidian', 'plugins', 'journal-partner', 'data.json');
  if (existsSync(dataFile)) {
    try {
      const saved = JSON.parse(readFileSync(dataFile, 'utf8')) as Record<string, unknown>;
      if (typeof saved.targetHeading === 'string') settings.targetHeading = saved.targetHeading;
      if (typeof saved.headingLevel === 'number') settings.headingLevel = saved.headingLevel;
      if (typeof saved.timestampPattern === 'string') settings.timestampPattern = saved.timestampPattern;
      if (typeof saved.timestampFormat === 'string') settings.timestampFormat = saved.timestampFormat;
      if (Array.isArray(saved.timestampFormatHistory)) {
        settings.timestampFormatHistory = saved.timestampFormatHistory.filter(
          (item): item is string => typeof item === 'string',
        );
      }
      if (typeof saved.sortOrder === 'string') settings.sortOrder = saved.sortOrder as 'asc' | 'desc';
      if (typeof saved.timestampColor === 'string') settings.timestampColor = saved.timestampColor;
      if (typeof saved.timestampColorDark === 'string') settings.timestampColorDark = saved.timestampColorDark;
    } catch {
      // Ignore malformed plugin data and use defaults.
    }
  }
  if (config.heading) settings.targetHeading = config.heading;
  if (config.headingLevel) settings.headingLevel = config.headingLevel;
  return settings;
}
