/** `jp init`: create config.json (and the journal folder) with or without Obsidian. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { configPath, isObsidianVault } from './config';
import { dailyNotePath } from './vault';

export interface InitOptions {
  vault?: string;
  dailyFolder?: string;
  dailyFormat?: string;
  heading?: string;
  headingLevel?: number;
}

const DEFAULT_HEADING = 'Journal';
const DEFAULT_LEVEL = 2;
const DEFAULT_FORMAT = 'YYYY-MM-DD';

function expandHome(value: string): string {
  return value === '~' ? os.homedir()
    : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2))
      : value;
}

/** The config.json written by init. Empty daily* values mean "follow Obsidian's Daily Notes setting". */
export function buildInitConfig(options: InitOptions): Record<string, unknown> {
  const config: Record<string, unknown> = {
    vault: options.vault ?? '',
    heading: options.heading || DEFAULT_HEADING,
    headingLevel: options.headingLevel || DEFAULT_LEVEL,
  };
  if (options.dailyFolder) config.dailyFolder = options.dailyFolder;
  if (options.dailyFormat) config.dailyFormat = options.dailyFormat;
  config.quiet = false;
  config.color = true;
  config.tui = { sortOrder: 'asc', todo: 'auto', todoMinColumns: 110, showCompleted: false, maxEntryRows: 8, vimInput: true, jkEscape: true, todoCollapsedRows: 5, statusStyle: 'capsule' };
  return config;
}

type Ask = (question: string, fallback: string) => Promise<string>;

async function withPrompt<T>(run: (ask: Ask) => Promise<T>): Promise<T> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask: Ask = async (question, fallback) => {
    const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim();
    return answer || fallback;
  };
  try {
    return await run(ask);
  } finally {
    rl.close();
  }
}

/** Fill in whatever the flags left out, by asking. Obsidian vaults keep following Obsidian's daily-note settings. */
async function promptMissing(options: InitOptions, ask: Ask): Promise<InitOptions> {
  const result = { ...options };
  if (!result.vault) result.vault = await ask('日记目录（所有日记文件放在这里）', path.join(os.homedir(), 'Journal'));
  const vault = path.resolve(expandHome(result.vault));
  if (isObsidianVault(vault)) {
    process.stdout.write('检测到 Obsidian vault：日记文件夹和文件名格式沿用 Obsidian「日记」插件的设置。\n');
  } else {
    if (result.dailyFolder === undefined) result.dailyFolder = await ask('日记子文件夹（留空 = 直接放在日记目录里）', '');
    if (!result.dailyFormat) result.dailyFormat = await ask('文件名格式（YYYY MM DD 等，不含 .md）', DEFAULT_FORMAT);
  }
  if (!result.heading) result.heading = await ask('记录所在的标题', DEFAULT_HEADING);
  if (!result.headingLevel) {
    const level = Number(await ask('标题级别（1-6，2 即 ##）', String(DEFAULT_LEVEL)));
    result.headingLevel = Number.isInteger(level) && level >= 1 && level <= 6 ? level : DEFAULT_LEVEL;
  }
  return result;
}

export async function runInit(options: InitOptions): Promise<void> {
  const file = configPath();
  if (existsSync(file)) {
    process.stdout.write(`配置已存在：${file}\n要重新配置请先删除或直接编辑它。\n`);
    return;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const answers = interactive ? await withPrompt(ask => promptMissing(options, ask)) : options;

  let created = false;
  if (answers.vault) {
    const vault = path.resolve(expandHome(answers.vault));
    if (!existsSync(vault)) { mkdirSync(vault, { recursive: true }); created = true; }
    answers.vault = vault;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(buildInitConfig(answers), null, 2) + '\n', 'utf8');

  const lines = [`已创建配置：${file}`];
  if (answers.vault) {
    if (created) lines.push(`已创建日记目录：${answers.vault}`);
    lines.push(`今天的日记：${dailyNotePath(answers.vault, new Date(), buildInitConfig(answers))}`);
    lines.push('现在可以试试：jp "第一条记录"');
  } else {
    lines.push('请把 vault 填成日记目录的绝对路径，或重新运行 jp init --vault 路径。');
  }
  process.stdout.write(lines.join('\n') + '\n');
}
