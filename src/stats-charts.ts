/**
 * Stats page building blocks: the summary card, the year heatmap and the
 * monthly bars.
 *
 * Pure DOM builders, like `side-panel.ts` and `stats-period-chart.ts`. The view
 * computes the numbers and decides what a click does.
 */

import { moment, setIcon } from 'obsidian';
import type { Moment } from 'moment';

import { formatDate, heatmapWeekdayLabel, isChinese, monthLabel, t } from './i18n';
import { formatChineseWordCount, getHeatmapLevel, type DayStats } from './stats';

export interface StatsSummary {
  totalWords: number;
  totalEntries: number;
  totalAudios: number;
  writingDays: number;
  longestStreak: number;
}

export interface SummaryCardData {
  summary: StatsSummary;
  /** Line under the headline number, e.g. the period or year range. */
  caption: string;
  /** The previous period, for the change badge; omitted on the all-time view. */
  previous?: StatsSummary;
  /** Label of the previous period, e.g. "last month". */
  previousLabel?: string;
  /** Whether any recording exists at all; otherwise the tile shows a daily average. */
  hasRecordings: boolean;
}

/** Change in entries against the previous period, rounded to whole percent. */
export function entryChange(current: number, previous: number): { diff: number; percent: number | null } {
  const diff = current - previous;
  return { diff, percent: previous > 0 ? Math.round((diff / previous) * 100) : null };
}

/** Entries per writing day, one decimal; 0 when nothing was written. */
export function entriesPerDay(summary: Pick<StatsSummary, 'totalEntries' | 'writingDays'>): number {
  return summary.writingDays > 0 ? Math.round((summary.totalEntries / summary.writingDays) * 10) / 10 : 0;
}

/** Entry counts for each month of `year`, January first. */
export function monthlyEntryCounts(dailyMap: ReadonlyMap<string, DayStats>, year: number): number[] {
  const counts = new Array<number>(12).fill(0);
  const prefix = `${year}-`;
  for (const [key, day] of dailyMap) {
    if (!key.startsWith(prefix)) continue;
    const month = Number(key.slice(5, 7)) - 1;
    if (month >= 0 && month < 12) counts[month] += day.entryCount;
  }
  return counts;
}

function wordsParts(words: number): [string, string] {
  if (isChinese()) {
    const formatted = formatChineseWordCount(words);
    if (formatted.includes('万')) return [formatted.split(' ')[0], t('stats.tenThousandWord')];
    return [formatted, t('stats.word')];
  }
  return [words.toLocaleString('en-US'), t('stats.word')];
}

export function renderSummaryCard(parent: HTMLElement, data: SummaryCardData): void {
  const { summary } = data;
  const card = parent.createDiv({ cls: 'jp-stats-hero' });

  const top = card.createDiv({ cls: 'jp-stats-hero-top' });
  const headline = top.createDiv({ cls: 'jp-stats-hero-headline' });
  const numLine = headline.createDiv({ cls: 'jp-stats-hero-number' });
  const [num, unit] = wordsParts(summary.totalWords);
  numLine.createSpan({ cls: 'jp-stats-hero-num', text: num });
  numLine.createSpan({ cls: 'jp-stats-hero-unit', text: unit });
  headline.createDiv({ cls: 'jp-stats-hero-sub', text: data.caption });

  if (data.previous && data.previousLabel) {
    const { diff, percent } = entryChange(summary.totalEntries, data.previous.totalEntries);
    const trend = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
    const badge = top.createDiv({ cls: `jp-stats-change is-${trend}` });
    setIcon(badge.createSpan({ cls: 'jp-stats-change-icon' }), trend === 'up' ? 'trending-up' : trend === 'down' ? 'trending-down' : 'minus');
    const amount = percent === null ? `${diff > 0 ? '+' : ''}${diff}` : `${percent > 0 ? '+' : ''}${percent}%`;
    badge.createSpan({ text: t('stats.vsPrevious', { label: data.previousLabel, amount }) });
  }

  const grid = card.createDiv({ cls: 'jp-stats-hero-kpis' });
  const tile = (icon: string, value: string, unitText: string, label: string) => {
    const el = grid.createDiv({ cls: 'jp-stats-kpi-card' });
    setIcon(el.createDiv({ cls: 'jp-stats-kpi-icon' }), icon);
    const body = el.createDiv({ cls: 'jp-stats-kpi-body' });
    const row = body.createDiv({ cls: 'jp-stats-kpi-row' });
    row.createSpan({ cls: 'jp-stats-kpi-value', text: value });
    if (unitText) row.createSpan({ cls: 'jp-stats-kpi-unit', text: unitText });
    body.createDiv({ cls: 'jp-stats-kpi-label', text: label });
  };
  tile('calendar-check', String(summary.writingDays), t('stats.dayUnit'), t('stats.writingDays'));
  tile('pencil', String(summary.totalEntries), t('stats.entryUnit'), t('stats.totalEntries'));
  tile('flame', String(summary.longestStreak), t('stats.dayUnit'), t('stats.longestStreak'));
  if (data.hasRecordings) {
    tile('mic', String(summary.totalAudios), t('stats.audioUnit'), t('stats.recordings'));
  } else {
    tile('gauge', String(entriesPerDay(summary)), t('stats.entryUnit'), t('stats.perDay'));
  }
}

export interface HeatmapData {
  year: number;
  dailyMap: ReadonlyMap<string, DayStats>;
  today: Moment;
}

/**
 * One year as a GitHub-style grid that fits its card: week columns share the
 * width instead of overflowing it, so there is no horizontal scrollbar on a
 * wide page. Narrow panes keep a minimum cell size and scroll instead.
 */
export function renderYearHeatmap(
  parent: HTMLElement,
  data: HeatmapData,
  openDay: (date: Moment) => void,
): HTMLElement {
  const { year, dailyMap, today } = data;
  const first = moment({ year, month: 0, day: 1 });
  const offset = (first.day() + 6) % 7;
  const days = first.isLeapYear() ? 366 : 365;
  const weeks = Math.ceil((offset + days) / 7);

  const wrap = parent.createDiv({ cls: 'jp-stats-heatmap-wrap' });
  const grid = wrap.createDiv({ cls: 'jp-stats-grid' });
  grid.style.setProperty('--jp-heat-weeks', String(weeks));

  // Weekday labels on Monday, Wednesday and Friday rows.
  for (const [row, label] of [[0, 1], [2, 3], [4, 5]] as const) {
    const el = grid.createDiv({ cls: 'jp-stats-daylabel', text: heatmapWeekdayLabel(label) });
    el.style.gridRow = String(row + 2);
  }

  // A month label sits over the first week in which that month owns a day.
  let lastMonth = -1;
  for (let w = 0; w < weeks; w++) {
    const dayIndex = Math.max(0, w * 7 - offset);
    const month = first.clone().add(Math.min(dayIndex, days - 1), 'days').month();
    if (month === lastMonth) continue;
    lastMonth = month;
    const el = grid.createDiv({ cls: 'jp-stats-monthlabel', text: monthLabel(month) });
    el.style.gridColumn = String(w + 2);
  }

  let todayCell: HTMLElement | null = null;
  for (let i = 0; i < days; i++) {
    const date = first.clone().add(i, 'days');
    const slot = offset + i;
    const key = date.format('YYYY-MM-DD');
    const day = dailyMap.get(key);
    const count = day?.entryCount ?? 0;
    const future = date.isAfter(today, 'day');
    const cell = grid.createDiv({ cls: `jp-stats-cell level-${getHeatmapLevel(count)}` });
    cell.style.gridColumn = String(Math.floor(slot / 7) + 2);
    cell.style.gridRow = String((slot % 7) + 2);
    const label = formatDate(date);
    if (future) {
      cell.addClass('is-future');
      cell.setAttr('title', label);
      continue;
    }
    cell.setAttr('title', count > 0
      ? `${label} · ${count} ${t('stats.entryUnit')} · ${day?.wordCount ?? 0} ${t('stats.word')}`
      : `${label} · ${t('stats.notWritten')}`);
    cell.addEventListener('click', () => openDay(date));
    if (date.isSame(today, 'day')) {
      cell.addClass('is-today');
      todayCell = cell;
    }
  }

  // When the pane is too narrow and scrolls, start with today in view.
  const shown = todayCell;
  if (shown) {
    window.requestAnimationFrame(() => {
      if (wrap.scrollWidth <= wrap.clientWidth) return;
      wrap.scrollLeft = Math.max(0, shown.offsetLeft - wrap.clientWidth / 2);
    });
  }
  return wrap;
}

export function renderHeatmapLegend(parent: HTMLElement): void {
  const legend = parent.createDiv({ cls: 'jp-stats-legend' });
  legend.createSpan({ cls: 'jp-stats-legend-label', text: t('stats.legendLess') });
  for (let level = 0; level <= 4; level++) legend.createDiv({ cls: `jp-stats-cell level-${level}` });
  legend.createSpan({ cls: 'jp-stats-legend-label', text: t('stats.legendMore') });
}

/** Twelve monthly bars for a year; the current month is highlighted. */
export function renderMonthBars(
  parent: HTMLElement,
  counts: number[],
  year: number,
  today: Moment,
  openMonth: (month: number) => void,
): void {
  const card = parent.createDiv({ cls: 'jp-stats-card' });
  const head = card.createDiv({ cls: 'jp-stats-card-head' });
  head.createSpan({ cls: 'jp-stats-card-title', text: t('stats.monthly') });
  const peak = Math.max(1, ...counts);
  const best = counts.indexOf(Math.max(...counts));
  if (counts[best] > 0) {
    head.createSpan({ cls: 'jp-stats-card-note', text: t('stats.bestMonth', { month: monthLabel(best), count: counts[best] }) });
  }
  const bars = card.createDiv({ cls: 'jp-stats-month-bars' });
  for (let month = 0; month < 12; month++) {
    const count = counts[month];
    const future = year > today.year() || (year === today.year() && month > today.month());
    const label = `${monthLabel(month)} · ${count} ${t('stats.entryUnit')}`;
    const col = bars.createEl(future ? 'div' : 'button', {
      cls: 'jp-stats-month-col',
      attr: future ? { 'aria-hidden': 'true' } : { type: 'button', title: label, 'aria-label': label },
    });
    if (future) col.addClass('is-future');
    if (year === today.year() && month === today.month()) col.addClass('is-current');
    const plot = col.createDiv({ cls: 'jp-stats-month-plot' });
    if (count > 0) plot.createSpan({ cls: 'jp-stats-month-count', text: String(count) });
    const bar = plot.createDiv({ cls: 'jp-stats-month-bar' });
    bar.style.height = count > 0 ? `${Math.max(4, Math.round((count / peak) * 100))}%` : '0';
    col.createSpan({ cls: 'jp-stats-month-label', text: isChinese() ? `${month + 1}` : monthLabel(month).slice(0, 1) });
    if (!future) col.addEventListener('click', () => openMonth(month));
  }
}
