/**
 * Full-layout left rail (desktop only): a month calendar and the tag list.
 *
 * When the view is wide enough for three columns, the rail sits to the left of
 * the writing column and keeps the two filters permanently in reach: pick a
 * day, or pick a tag.
 *
 * Pure DOM builders, like `side-panel.ts` — no view state, no IO. The view owns
 * the data and reacts to user intent through the handlers.
 */

import { setIcon } from 'obsidian';
import type { Moment } from 'moment';

import { heatmapWeekdayLabel, isChinese, monthLabel, t } from './i18n';

/** View width at which the rail expands from icons to the full left column. */
export const FULL_LAYOUT_MIN_WIDTH = 1120;

/** Tags shown before the list is folded behind "show all". */
export const RAIL_TAG_PREVIEW_COUNT = 12;

export type LayoutTier = 'compact' | 'wide' | 'full';

/** How the desktop navigation is arranged; see `navOrientation` in the settings. */
export type NavOrientation = 'horizontal' | 'vertical';

/**
 * Whether the navigation moves into the left rail.
 *
 * The rail is a column of the multi-column tiers, so a vertical navigation
 * only exists once the view is wide enough for one; the single-column layout
 * always keeps the horizontal bar on top.
 */
export function usesVerticalNav(tier: LayoutTier, orientation: NavOrientation): boolean {
  return orientation === 'vertical' && tier !== 'compact';
}

/**
 * Whether the left rail is shown at all.
 *
 * It carries the navigation when that is vertical, and the calendar plus the
 * tag list once the rail is a real column — the latter whatever direction the
 * navigation takes.
 */
export function showsRail(tier: LayoutTier, orientation: NavOrientation): boolean {
  return usesVerticalNav(tier, orientation) || tier === 'full';
}

/**
 * Pick the layout tier for a view width.
 *
 * `current` adds a dead band below each breakpoint, so parking a divider on a
 * threshold does not flip the layout on every pixel of movement.
 */
export function resolveLayoutTier(
  width: number,
  current: LayoutTier,
  wideMin: number,
  fullMin: number,
  hysteresis: number,
): LayoutTier {
  const holdsFull = current === 'full';
  const holdsWide = current !== 'compact';
  if (width >= fullMin || (holdsFull && width >= fullMin - hysteresis)) return 'full';
  if (width >= wideMin || (holdsWide && width >= wideMin - hysteresis)) return 'wide';
  return 'compact';
}

export interface RailCalendarData {
  /** Any day inside the month to show. */
  month: Moment;
  today: Moment;
  /** The day the timeline is filtered to, if any. */
  selected: Moment | null;
  /** Entry count for a `YYYY-MM-DD` key; 0 when nothing was written. */
  countFor(dateKey: string): number;
}

export interface RailCalendarHandlers {
  selectDate(date: Moment): void;
  shiftMonth(delta: number): void;
}

/** Repaint the month grid. Weeks start on Monday, matching the heatmaps. */
export function renderRailCalendar(
  el: HTMLElement,
  data: RailCalendarData,
  handlers: RailCalendarHandlers,
): void {
  el.empty();
  const first = data.month.clone().startOf('month');

  const head = el.createDiv({ cls: 'jp-rail-head' });
  head.createSpan({
    cls: 'jp-rail-title',
    text: isChinese()
      ? `${first.year()} 年 ${first.month() + 1} 月`
      : `${monthLabel(first.month())} ${first.year()}`,
  });
  const nav = (icon: string, label: string, delta: number, disabled = false) => {
    const btn = head.createEl('button', {
      cls: 'clickable-icon jp-rail-nav',
      attr: { type: 'button', 'aria-label': label, title: label },
    });
    setIcon(btn, icon);
    btn.disabled = disabled;
    btn.addEventListener('click', () => handlers.shiftMonth(delta));
  };
  nav('chevron-left', t('rail.prevMonth'), -1);
  // Nothing can be written in the future, so there is no month to page to.
  nav('chevron-right', t('rail.nextMonth'), 1, first.isSame(data.today, 'month'));

  const grid = el.createDiv({ cls: 'jp-rail-cal' });
  for (let i = 0; i < 7; i++) {
    grid.createSpan({ cls: 'jp-rail-cal-wd', text: heatmapWeekdayLabel(i) });
  }
  const offset = (first.day() + 6) % 7;
  for (let i = 0; i < offset; i++) grid.createSpan({ cls: 'jp-rail-cal-pad' });

  const days = first.daysInMonth();
  for (let d = 1; d <= days; d++) {
    const date = first.clone().date(d);
    const key = date.format('YYYY-MM-DD');
    const count = data.countFor(key);
    const future = date.isAfter(data.today, 'day');
    const label = `${key}: ${t('timeline.entries', { count })}`;
    const btn = grid.createEl('button', {
      cls: 'jp-rail-cal-day',
      text: String(d),
      attr: { type: 'button', 'aria-label': label, title: label },
    });
    if (count > 0) btn.addClass('has-entries');
    if (date.isSame(data.today, 'day')) {
      btn.addClass('is-today');
      btn.setAttr('aria-current', 'date');
    }
    if (data.selected && date.isSame(data.selected, 'day')) {
      btn.addClass('is-selected');
      btn.setAttr('aria-pressed', 'true');
    }
    btn.disabled = future;
    btn.addEventListener('click', () => handlers.selectDate(date.clone()));
  }
}

export interface RailTag {
  /** Tag without the `#` prefix. */
  tag: string;
  /** How many daily notes use it. */
  count: number;
}

export interface RailTagsData {
  /** Already ordered: the list is rendered as given. */
  tags: RailTag[];
  active: string | null;
  expanded: boolean;
  /** True while the first vault scan is still running. */
  loading: boolean;
}

export interface RailTagsHandlers {
  selectTag(tag: string): void;
  toggleExpanded(): void;
}

/** Order tags for the rail: most used first, ties broken alphabetically. */
export function sortRailTags(tags: RailTag[]): RailTag[] {
  return [...tags].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function renderRailTags(
  el: HTMLElement,
  data: RailTagsData,
  handlers: RailTagsHandlers,
): void {
  el.empty();
  const head = el.createDiv({ cls: 'jp-rail-head' });
  head.createSpan({ cls: 'jp-rail-title', text: t('rail.tags') });

  if (data.tags.length === 0) {
    el.createDiv({
      cls: 'jp-rail-empty',
      text: data.loading ? t('stats.loading') : t('capture.noTags'),
    });
    return;
  }

  // The active tag stays visible even when it sits below the fold.
  const activeIndex = data.tags.findIndex(item => item.tag === data.active);
  const folded = !data.expanded && data.tags.length > RAIL_TAG_PREVIEW_COUNT;
  const shown = folded ? data.tags.slice(0, RAIL_TAG_PREVIEW_COUNT) : [...data.tags];
  if (folded && activeIndex >= RAIL_TAG_PREVIEW_COUNT) shown.push(data.tags[activeIndex]);

  const list = el.createDiv({ cls: 'jp-rail-tags' });
  for (const item of shown) {
    const active = item.tag === data.active;
    const btn = list.createEl('button', {
      cls: `jp-rail-tag${active ? ' is-active' : ''}`,
      attr: { type: 'button', 'aria-pressed': String(active), title: `#${item.tag}` },
    });
    btn.createSpan({ cls: 'jp-rail-tag-hash', text: '#' });
    btn.createSpan({ cls: 'jp-rail-tag-name', text: item.tag });
    btn.createSpan({ cls: 'jp-rail-tag-count', text: String(item.count) });
    btn.addEventListener('click', () => handlers.selectTag(item.tag));
  }

  if (data.tags.length > RAIL_TAG_PREVIEW_COUNT) {
    const more = el.createEl('button', {
      cls: 'jp-rail-more',
      text: data.expanded
        ? t('rail.showLess')
        : t('rail.showAll', { count: data.tags.length }),
      attr: { type: 'button' },
    });
    more.addEventListener('click', () => handlers.toggleExpanded());
  }
}
