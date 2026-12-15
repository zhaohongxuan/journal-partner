import { moment } from 'obsidian';
import { formatDate, isChinese, t, weekdayShort } from './i18n';
import { getHeatmapLevel, type DayStats } from './stats';

export function renderStatsPeriodChart(
  parent: HTMLElement, period: 'week' | 'month', start: moment.Moment, end: moment.Moment,
  dailyMap: Map<string, DayStats>, openDay: (day: moment.Moment) => void,
): void {
  const weekly = period === 'week';
  const chart = parent.createDiv({ cls: 'jp-period-card' });
  const heading = chart.createDiv({ cls: 'jp-period-head' });
  heading.createSpan({ text: isChinese() ? '每日记录' : 'Daily entries' });
  if (!weekly) {
    const legend = heading.createDiv({ cls: 'jp-period-legend' });
    legend.createSpan({ text: t('stats.legendLess') });
    for (let level = 0; level <= 4; level++) legend.createSpan({ cls: `jp-month-tone tone-${level}` });
    legend.createSpan({ text: t('stats.legendMore') });
  }
  const grid = chart.createDiv({ cls: weekly ? 'jp-week-bars' : 'jp-month-grid' });
  if (!weekly) {
    for (let i = 1; i <= 7; i++) grid.createSpan({ cls: 'jp-period-weekday', text: weekdayShort(i % 7) });
    for (let i = 1; i < start.isoWeekday(); i++) grid.createSpan({ attr: { 'aria-hidden': 'true' } });
  }
  const peak = Math.max(1, ...Array.from(dailyMap.values(), day => day.entryCount));
  const today = moment();
  for (let day = start.clone(); day.isSameOrBefore(end, 'day'); day.add(1, 'day')) {
    const date = day.clone();
    const count = dailyMap.get(date.format('YYYY-MM-DD'))?.entryCount ?? 0;
    const label = `${formatDate(date)} (${count} ${t('stats.entryUnit')})`;
    const cell = count ? grid.createEl('button', { type: 'button' }) : grid.createDiv();
    cell.addClass('jp-period-day');
    cell.setAttr('title', label);
    cell.setAttr('aria-label', label);
    if (count) cell.addEventListener('click', () => openDay(date));
    if (date.isSame(today, 'day')) cell.setAttr('aria-current', 'date');
    if (date.isAfter(today, 'day') && !count) cell.addClass('is-future');
    if (weekly) {
      const plot = cell.createDiv({ cls: 'jp-week-plot' });
      if (count) plot.createSpan({ cls: 'jp-week-count', text: String(count) });
      const bar = plot.createDiv({ cls: 'jp-week-bar' });
      // Leave headroom at the top of each track for the count label.
      bar.style.height = count ? `${Math.max(4, Math.round(82 * count / peak))}%` : '0';
      const foot = cell.createSpan({ cls: 'jp-period-weekday' });
      foot.createSpan({ text: weekdayShort(date.day()) });
      foot.createSpan({ cls: 'jp-period-date', text: String(date.date()) });
    } else {
      cell.createSpan({ cls: `jp-month-tone tone-${getHeatmapLevel(count)}`, text: String(date.date()) });
    }
  }
}
