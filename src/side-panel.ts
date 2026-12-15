/**
 * Wide-layout side panel (desktop only).
 *
 * When the capture view is wide enough, two cards sit to the right of the
 * timeline: a compact stats summary with the recent heatmap, and one random
 * note.
 *
 * Pure DOM builders — no view state, no IO. The view owns the data (see
 * {@link SidePanelData}) and reacts to user intent through
 * {@link SidePanelHandlers}. The random note's Markdown is rendered by the view
 * (it needs a render lifecycle), so painting the panel costs zero file reads.
 */

import { moment, setIcon } from 'obsidian';
import type { Moment } from 'moment';

import type { JournalEntry } from './section';
import { getHeatmapLevel, type AllTimeStats, type YearStats } from './stats';
import { t } from './i18n';

/** Minimum leaf width for the desktop workspace; cards shrink to 240px. */
export const WIDE_LAYOUT_MIN_WIDTH = 800;

export interface SidePanelData {
  allTime: AllTimeStats | null;
  /** Stats by year, including the previous year when the recent range crosses January. */
  yearStats: ReadonlyMap<number, YearStats>;
  random: { date: Moment; entry: JournalEntry } | null;
  /** Whether the random note is currently favorited. */
  randomIsFavorite?: boolean;
  /** True while the first stats load / random pick is still in flight. */
  loading: boolean;
}

export interface SidePanelHandlers {
  openStats(): void;
  openDate(date: Moment): void;
  reroll(): void;
  /** Open the random note's daily note at its line. Falls back to `openDate`. */
  openRandomNote?(): void;
  /** Actions on the random note; a button is shown only when its handler is. */
  toggleRandomFavorite?(): void;
  shareRandom?(): void;
  copyRandom?(): void;
  /**
   * Render the random note's Markdown (tags, links, images) into `el`.
   * Without it the note is shown as plain text.
   */
  renderRandom?(el: HTMLElement): void;
}

export function createSidePanel(root: HTMLElement): HTMLElement {
  return root.createDiv({ cls: 'jp-side-panel' });
}

/** Repaint the whole panel. Cheap — two cards of static DOM. */
export function renderSidePanel(
  el: HTMLElement,
  data: SidePanelData,
  handlers: SidePanelHandlers,
): void {
  el.empty();
  renderStatsCard(el, data, handlers);
  renderRandomCard(el, data, handlers);
}

// ── Card scaffolding ───────────────────────────────────────────────────────

interface CardAction {
  label: string;
  onClick: () => void;
  /** Optional icon shown before the label. */
  icon?: string;
}

function makeCard(
  parent: HTMLElement,
  icon: string,
  title: string,
  action?: CardAction,
): HTMLElement {
  const card = parent.createDiv({ cls: 'jp-side-card' });
  const head = card.createDiv({ cls: 'jp-side-card-head' });

  const iconEl = head.createSpan({ cls: 'jp-side-card-icon' });
  setIcon(iconEl, icon);
  head.createSpan({ cls: 'jp-side-card-title', text: title });

  if (action) {
    const more = head.createEl('button', {
      cls: 'jp-side-card-more',
      attr: { type: 'button', title: action.label },
    });
    if (action.icon) setIcon(more.createSpan({ cls: 'jp-side-card-more-icon' }), action.icon);
    more.createSpan({ text: action.label });
    more.addEventListener('click', evt => {
      evt.stopPropagation();
      action.onClick();
    });
  }

  return card;
}

function makeEmpty(parent: HTMLElement, text: string): void {
  parent.createDiv({ cls: 'jp-side-empty', text });
}

// ── Stats ──────────────────────────────────────────────────────────────────

function renderStatsCard(
  parent: HTMLElement,
  data: SidePanelData,
  handlers: SidePanelHandlers,
): void {
  const card = makeCard(parent, 'calendar-days', t('side.recentStats'), {
    label: t('side.viewAll'),
    onClick: () => handlers.openStats(),
  });

  const today = moment().startOf('day');
  const start = today.clone().isoWeekday(1).subtract(19, 'weeks');

  let totalEntries = 0;
  let writingDays = 0;
  for (let day = start.clone(); day.isSameOrBefore(today, 'day'); day.add(1, 'day')) {
    const count = data.yearStats.get(day.year())?.dailyMap.get(day.format('YYYY-MM-DD'))?.entryCount ?? 0;
    totalEntries += count;
    if (count > 0) writingDays++;
  }

  const nums = card.createDiv({ cls: 'jp-side-nums' });
  const addNum = (value: string, label: string) => {
    const cell = nums.createDiv({ cls: 'jp-side-num' });
    cell.createDiv({ cls: 'jp-side-num-value', text: value });
    cell.createDiv({ cls: 'jp-side-num-label', text: label });
  };
  addNum(String(totalEntries), t('stats.totalEntries'));
  addNum(String(writingDays), t('stats.writingDays'));

  renderRecentHeatmap(card, data.yearStats, start, today, handlers);
}

/** GitHub-style contribution grid: twenty week columns, seven day rows. */
function renderRecentHeatmap(
  parent: HTMLElement,
  stats: ReadonlyMap<number, YearStats>,
  start: Moment,
  today: Moment,
  handlers: SidePanelHandlers,
): void {
  const grid = parent.createDiv({ cls: 'jp-side-recent-grid' });
  for (let offset = 0; offset < 140; offset++) {
    const date = start.clone().add(offset, 'days');
    if (date.isAfter(today, 'day')) {
      grid.createDiv({ cls: 'jp-side-recent-padding', attr: { 'aria-hidden': 'true' } });
      continue;
    }
    const key = date.format('YYYY-MM-DD');
    const count = stats.get(date.year())?.dailyMap.get(key)?.entryCount ?? 0;
    const label = `${key}: ${t('timeline.entries', { count })}`;
    const button = grid.createEl('button', {
      cls: `jp-side-recent-day level-${getHeatmapLevel(count)}`,
      attr: { type: 'button', 'aria-label': label, title: label },
    });
    if (date.isSame(today, 'day')) {
      button.addClass('is-today');
      button.setAttr('aria-current', 'date');
    }
    button.addEventListener('click', () => handlers.openDate(date.clone()));
  }

  const range = parent.createDiv({ cls: 'jp-side-recent-range' });
  range.createSpan({ text: start.format('YYYY-MM-DD') });
  range.createSpan({ text: today.format('YYYY-MM-DD') });
}

// ── Random note ────────────────────────────────────────────────────────────

function renderRandomCard(
  parent: HTMLElement,
  data: SidePanelData,
  handlers: SidePanelHandlers,
): void {
  // Re-roll sits in the header, where the other cards keep their action.
  const card = makeCard(parent, 'dice', t('side.random'), data.random
    ? { label: t('side.reroll'), icon: 'shuffle', onClick: () => handlers.reroll() }
    : undefined);

  if (!data.random) {
    makeEmpty(card, data.loading ? t('stats.loading') : t('side.randomEmpty'));
    return;
  }

  const { date, entry } = data.random;
  const body = card.createDiv({ cls: 'jp-side-random' });

  // Date chip: date and time; opens the daily note at this entry.
  const bar = body.createDiv({ cls: 'jp-side-random-bar' });
  const chip = bar.createEl('button', {
    cls: 'jp-side-random-date',
    attr: { type: 'button', 'aria-label': t('capture.openNote'), title: t('capture.openNote') },
  });
  setIcon(chip.createSpan({ cls: 'jp-side-random-date-icon' }), 'calendar-days');
  chip.createSpan({ cls: 'jp-side-random-date-day', text: date.format('YYYY-MM-DD') });
  // Loose entries from untimestamped notes carry a placeholder 00:00.
  if (entry.timestamp && entry.timestamp !== '00:00') {
    chip.createSpan({ cls: 'jp-side-random-date-sub', text: entry.timestamp });
  }
  chip.addEventListener('click', () => {
    if (handlers.openRandomNote) handlers.openRandomNote();
    else handlers.openDate(date);
  });

  const actions = bar.createDiv({ cls: 'jp-side-random-actions' });
  const action = (icon: string, label: string, run: (() => void) | undefined, active = false) => {
    if (!run) return;
    const btn = actions.createEl('button', {
      cls: `clickable-icon jp-side-random-action${active ? ' is-active' : ''}`,
      attr: { type: 'button', 'aria-label': label, title: label },
    });
    if (active) btn.setAttr('aria-pressed', 'true');
    setIcon(btn, icon);
    btn.addEventListener('click', evt => {
      evt.stopPropagation();
      run();
    });
  };
  const fav = !!data.randomIsFavorite;
  action('heart', fav ? t('favorites.remove') : t('favorites.add'),
    handlers.toggleRandomFavorite ? () => handlers.toggleRandomFavorite?.() : undefined, fav);
  action('share-2', t('share.open'), handlers.shareRandom ? () => handlers.shareRandom?.() : undefined);
  action('copy', t('common.copy'), handlers.copyRandom ? () => handlers.copyRandom?.() : undefined);

  const text = body.createDiv({ cls: 'jp-side-random-text' });
  if (handlers.renderRandom) handlers.renderRandom(text);
  else text.setText(entry.text);
  // Clicks on the note's own links, tags and embeds keep their behaviour.
  text.addEventListener('click', evt => {
    const target = evt.target as HTMLElement | null;
    if (target?.closest?.('a, button, input, audio, video, .internal-embed, img')) return;
    handlers.openDate(date);
  });
}
