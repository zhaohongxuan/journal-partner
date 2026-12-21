#!/usr/bin/env node
/**
 * journal-partner terminal client.
 *
 * Design goal: writing one journal entry from a terminal must be cheaper than
 * opening Obsidian. `jp "text"` is the default path; everything else is opt-in.
 */
import { readFileSync } from 'node:fs';
import {
  appendToJournalSection, buildEntryLine, buildTaskLine, extractTags,
  findSection, generateTimestamp, normalizeTag, parseJournalEntries,
  sortJournalEntries, type JournalEntry,
} from '../core/section';
import { getTimestampFormats, getTimestampPattern } from '../core/time-format';
import {
  configPath, isObsidianVault, loadCliConfig, loadJournalSettings, resolveVault,
  type CliConfig,
} from './config';
import { addDays, dailyNotePath, parseDate } from './vault';
import { commit, readSnapshot } from './write';
import { buildObsidianUrl, openUrl } from './obsidian';
import { editText } from './editor';
import { createFileStore, historicalTags } from './journal-store';
import { runInit } from './init';
import { runTui } from './tui/run';
import { queryTerminalBackground, resolveStamp } from './terminal-theme';
import { printCapture, printEntries, printError, useColor } from './output';

const COMMANDS = new Set(['today', 'list', 'tags', 'doctor', 'init', 'completion', 'help']);

interface Args {
  text: string[];
  task: boolean;
  at?: string;
  date?: string;
  tags: string[];
  vault?: string;
  limit: number;
  quiet: boolean;
  json: boolean;
  dryRun: boolean;
  noColor: boolean;
  editor: boolean;
  interactive: boolean;
  viaObsidian: boolean;
  folder?: string;
  format?: string;
  heading?: string;
  level?: number;
  command?: string;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    text: [], task: false, tags: [], limit: 10, quiet: false, json: false,
    dryRun: false, noColor: false, editor: false, interactive: false,
    viaObsidian: false, help: false, version: false,
  };
  let ended = false;
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (!ended && token === '--') { ended = true; i++; continue; }
    if (!ended && token.startsWith('-') && token !== '-') {
      const [flag, inline] = token.split('=', 2);
      const value = (): string => {
        if (inline !== undefined) return inline;
        i++;
        if (i >= argv.length) throw new Error(`缺少参数值：${flag}`);
        return argv[i];
      };
      switch (flag) {
        case '-x': case '--task': args.task = true; break;
        case '-t': case '--at': args.at = value(); break;
        case '-d': case '--date': args.date = value(); break;
        case '-g': case '--tag': args.tags.push(value()); break;
        case '--vault': args.vault = value(); break;
        case '--folder': args.folder = value(); break;
        case '--format': args.format = value(); break;
        case '--heading': args.heading = value(); break;
        case '--level': {
          const level = Number(value());
          if (!Number.isInteger(level) || level < 1 || level > 6) throw new Error('--level 必须是 1-6 的整数');
          args.level = level;
          break;
        }
        case '-n': case '--limit': {
          const parsed = Number(value());
          if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--limit 必须是正整数：${value()}`);
          args.limit = parsed;
          break;
        }
        case '-q': case '--quiet': args.quiet = true; break;
        case '--json': args.json = true; break;
        case '--dry-run': args.dryRun = true; break;
        case '--no-color': args.noColor = true; break;
        case '-e': case '--editor': args.editor = true; break;
        case '-i': case '--interactive': args.interactive = true; break;
        case '--via': {
          const backend = value();
          if (backend !== 'obsidian') throw new Error(`不支持的后端：${backend}（目前仅 obsidian）`);
          args.viaObsidian = true;
          break;
        }
        case '-h': case '--help': args.help = true; break;
        case '-V': case '--version': args.version = true; break;
        default: throw new Error(`未知参数：${flag}（用 jp --help 查看用法）`);
      }
      i++;
      continue;
    }
    if (!args.command && COMMANDS.has(token)) args.command = token;
    else args.text.push(token);
    i++;
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(`jp — 在终端里更快地写日记

用法:
  jp "想法"                    追加一条时间戳记录到今天的日记
  jp -x "完成周报"             任务条目（[ ]）
  jp -t 09:20 -g '#log/code' "重构解析器"   指定时间 / 标签
  jp -d 2026-12-19 "补记昨天的"
  jp                           打开 TUI：浏览当天时间线、写记录、完成/编辑/删除（? 看按键）
  jp -i ["预填"]               快速记录：直接进入输入，保存一条后自动退出
  jp -e                        用 $EDITOR 写一条多行记录；管道输入也可
  jp today                     打印今天的记录
  jp list [-n 10]              最近 N 天的记录
  jp tags [--json]             历史标签（按频率排序，可接 fzf 选标签）
  jp doctor                    显示解析后的 vault / 配置 / 日记路径
  jp init                      交互式生成配置并创建日记目录（Obsidian 不是必需的；已存在则不覆盖）
  jp init --vault ~/Journal [--folder 日记] [--format YYYY-MM-DD] [--heading Journal] [--level 2]
                               不提问，直接按参数生成

参数:
  -x, --task          写成任务
  -t, --at HH:MM      覆盖时间戳
  -d, --date YYYY-MM-DD  写入指定日期的日记
  -g, --tag TAG       标签，可重复（自动规范化为 #tag）
      --vault PATH    指定 Obsidian vault
  -n, --limit N       list 的天数，默认 10
  -q, --quiet         写入后不输出
      --json          机器可读输出
      --dry-run       只计算不落盘
      --no-color      关闭颜色
  -e, --editor        用 $EDITOR 写
  -i, --interactive   快速记录模式的 TUI（写完一条即退出）
      --via obsidian  交给运行中的 Obsidian 写入（只支持今天）

环境变量: JP_VAULT, JP_CONFIG, NO_COLOR, EDITOR, VISUAL
配置: ~/.config/journal-partner/config.json
`);
}

function printCompletion(shell?: string): void {
  const completions: Record<string, string> = {
    bash: `_jp() { COMPREPLY=( $(compgen -W "today list tags doctor init completion help --task --at --date --tag --vault --folder --format --heading --level --limit --quiet --json --dry-run --no-color --editor --help" -- "\${COMP_WORDS[COMP_CWORD]}") ); }\ncomplete -F _jp jp\n`,
    zsh: `#compdef jp\n_arguments '1: :((today list tags doctor init completion help))' '*::arg:->args' '--task' '--at[HH:MM]' '--date[YYYY-MM-DD]' '--tag[tag]' '--vault[path]' '--folder[dir]' '--format[fmt]' '--heading[text]' '--level[1-6]' '--limit[n]' '--quiet' '--json' '--dry-run' '--no-color' '--editor'\n`,
    fish: `complete -c jp -f\ncomplete -c jp -n '__fish_use_subcommand' -a 'today list tags doctor init completion help'\ncomplete -c jp -s x -l task\ncomplete -c jp -s t -l at -a 'HH:MM'\ncomplete -c jp -s d -l date -a 'YYYY-MM-DD'\ncomplete -c jp -s g -l tag -a '(jp tags)'\ncomplete -c jp -l vault -a '(__fish_complete_directories)'\ncomplete -c jp -l json -l quiet -l dry-run -l no-color\n`,
  };
  const script = shell ? completions[shell] : undefined;
  if (!script) throw new Error(`不支持的 shell：${shell || '(空)'}（可选 bash / zsh / fish）`);
  process.stdout.write(script);
}

function timestampFor(args: Args, settings: ReturnType<typeof loadJournalSettings>, now: Date): string {
  if (args.at) {
    if (/[\r\n]/.test(args.at) || !args.at.trim()) throw new Error(`无效时间戳：${JSON.stringify(args.at)}`);
    return args.at.trim();
  }
  try {
    return generateTimestamp(settings.timestampFormat, now);
  } catch {
    return generateTimestamp('HH:mm', now);
  }
}

async function readEntries(vault: string, date: Date, config: CliConfig) {
  const settings = loadJournalSettings(vault, config);
  const filePath = dailyNotePath(vault, date, config);
  const { content } = await readSnapshot(filePath);
  const section = findSection(content, settings.targetHeading, settings.headingLevel);
  const entries = section
    ? parseJournalEntries(content.slice(section.from, section.to), getTimestampPattern(settings))
    : [];
  return { settings, filePath, entries };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadCliConfig();

  if (args.help || args.command === 'help') { printHelp(); return; }
  if (args.version) {
    process.stdout.write(`jp ${process.env.JP_VERSION || '0.0.0-dev'} (journal-partner terminal client)\n`);
    return;
  }
  if (args.command === 'init') {
    await runInit({
      vault: args.vault, dailyFolder: args.folder, dailyFormat: args.format,
      heading: args.heading, headingLevel: args.level,
    });
    return;
  }
  if (args.command === 'completion') { printCompletion(args.text[0]); return; }

  const vault = resolveVault(args.vault);
  const settings = loadJournalSettings(vault, config);
  const color = useColor(args.noColor, config.color);
  const now = new Date();

  if (args.command === 'doctor') {
    process.stdout.write([
      `vault:      ${vault}`,
      `config:     ${configPath()}`,
      `heading:    ${settings.headingLevel === 1 ? '#' : '#'.repeat(settings.headingLevel)} ${settings.targetHeading}`,
      `timestamp:  ${settings.timestampFormat} / ${settings.timestampPattern}`,
      `obsidian:   ${isObsidianVault(vault) ? '检测到 .obsidian（日记路径、插件设置会被读取）' : '未使用（纯 Markdown 目录）'}`,
      `today note: ${dailyNotePath(vault, now, config)}`,
    ].join('\n') + '\n');
    return;
  }

  if (args.command === 'tags') {
    const ranked = await historicalTags(vault);
    if (args.json) {
      process.stdout.write(JSON.stringify(ranked) + '\n');
    } else {
      for (const { tag } of ranked) process.stdout.write(`${tag}\n`);
    }
    return;
  }

  if (args.command === 'today' || args.command === 'list') {
    const count = args.command === 'today' ? 1 : args.limit;
    const days = Array.from({ length: count }, (_, index) => addDays(now, -index));
    const results: Array<{ date: string; entries: JournalEntry[] }> = [];
    for (const day of days) {
      const { entries } = await readEntries(vault, day, config);
      const sorted = sortJournalEntries(entries, settings.sortOrder, getTimestampFormats(settings));
      results.push({ date: `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`, entries: sorted });
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(results) + '\n');
    } else {
      for (const day of results) {
        if (day.entries.length === 0) continue;
        process.stdout.write(`${day.date}\n`);
        printEntries(day.entries, color, false);
      }
    }
    return;
  }

  // ── capture (the default path) ───────────────────────────────────────────
  const date = args.date ? parseDate(args.date) : now;
  const timestamp = timestampFor(args, settings, now);
  const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  if (args.viaObsidian && args.date) {
    throw new Error('--via obsidian 只能写入今天（插件协议不支持指定日期）');
  }

  let text = args.text.join(' ').trim();
  const task = args.task;
  const tags = new Set(args.tags.map(normalizeTag).filter(Boolean));

  // `jp` alone in a terminal opens the TUI; `jp -i` is its quick-capture mode.
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (args.interactive || (tty && !text && !args.editor && !args.at)) {
    const draft = [text, ...tags].filter(Boolean).join(' ');
    const written = await runTui({
      store: createFileStore({ vault, config, settings, dryRun: args.dryRun, viaObsidian: args.viaObsidian }),
      date,
      accent: settings.timestampColorDark || settings.timestampColor,
      stamp: resolveStamp(
        await queryTerminalBackground(),
        { fg: settings.timestampColor, bg: settings.timestampBgColor },
        { fg: settings.timestampColorDark, bg: settings.timestampBgColorDark },
      ),
      ui: config.tui,
      draft: draft ? `${draft} ` : '',
      task,
      startInInsert: args.interactive || Boolean(draft) || task,
      once: args.interactive,
      dryRun: args.dryRun,
    });
    if (written > 0 && !args.quiet) {
      process.stdout.write(`✓ 本次写入 ${written} 条${args.dryRun ? '（dry-run，未写入）' : ''}\n`);
    }
    return;
  }

  if (!text && args.editor) text = editText();
  if (!text && !process.stdin.isTTY) text = readFileSync(0, 'utf8').trim();
  if (!text && process.stdin.isTTY) text = editText();
  if (!text) {
    printError('内容为空，未写入。');
    process.exitCode = 1;
    return;
  }

  for (const tag of tags) {
    if (!text.includes(tag)) text += ` ${tag}`;
  }

  if (args.viaObsidian) {
    // The protocol handler writes `- HH:MM [ ] text` when the body starts
    // with a checkbox, so tasks use the legacy layout it already parses.
    const url = buildObsidianUrl(task ? `[ ] ${text}` : text, args.at);
    if (args.dryRun) {
      process.stdout.write(`${url}\n`);
      return;
    }
    openUrl(url);
  } else {
    const line = task
      ? buildTaskLine(text, timestamp, false, '-')
      : buildEntryLine(text, timestamp, '-');
    const filePath = dailyNotePath(vault, date, config);
    const snapshot = await readSnapshot(filePath);
    const next = appendToJournalSection(snapshot.content, settings, line);
    if (!args.dryRun) await commit(filePath, next, snapshot.mtimeMs);
  }

  const inText = extractTags(text).map(tag => `#${tag}`);
  printCapture({
    timestamp,
    tags: [...new Set([...tags, ...inText])],
    task,
    text: text.replace(/(?:^|\s)#[^\s]+/g, '').trim(),
    date: dateKey,
    via: args.viaObsidian ? 'obsidian' : undefined,
    dryRun: args.dryRun,
    quiet: args.quiet,
    json: args.json,
    color,
  });
}

main().catch(error => {
  printError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
