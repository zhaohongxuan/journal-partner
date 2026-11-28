import { moment } from 'obsidian';
import { formatDate, t, weekdayShort } from './i18n';
import type { DayStats } from './stats';

export function renderStatsPeriodChart(
  parent: HTMLElement,
  start: moment.Moment,
  end: moment.Moment,
  dailyMap: Map<string, DayStats>,
  openDay: (day: moment.Moment) => void,
): void {
  const table = parent.createEl('table', {
    cls: 'jp-stats-period-chart',
    attr: { 'aria-label': `${formatDate(start)} – ${formatDate(end)} · ${t('stats.totalEntries')}` },
  });
  const headings = table.createEl('thead').createEl('tr');
  for (let weekday = 1; weekday <= 7; weekday++) {
    headings.createEl('th', { text: weekdayShort(weekday % 7), attr: { scope: 'col' } });
  }

  const body = table.createEl('tbody');
  const today = moment();
  for (const week = start.clone().startOf('isoWeek'); week.isSameOrBefore(end, 'day'); week.add(1, 'week')) {
    const row = body.createEl('tr');
    for (let offset = 0; offset < 7; offset++) {
      const cell = row.createEl('td');
      const day = week.clone().add(offset, 'days');
      if (day.isBefore(start, 'day') || day.isAfter(end, 'day')) continue;

      const count = dailyMap.get(day.format('YYYY-MM-DD'))?.entryCount ?? 0;
      const label = `${formatDate(day)} · ${count} ${t('stats.entryUnit')}`;
      const dayEl = count > 0 ? cell.createEl('button', { type: 'button' }) : cell.createDiv();
      dayEl.addClass('jp-stats-period-day');
      dayEl.setAttr('title', label);
      if (count > 0) {
        dayEl.setAttr('aria-label', label);
        dayEl.addEventListener('click', () => openDay(day.clone()));
      } else {
        cell.setAttr('aria-label', label);
      }
      if (day.isSame(today, 'day')) dayEl.setAttr('aria-current', 'date');
      dayEl.createSpan({ text: day.format('D') });
      dayEl.createSpan({ cls: 'jp-stats-period-count', text: String(count) });
    }
  }
}
