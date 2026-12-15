/**
 * Favorites board: the 收藏 page as a masonry of reading cards.
 *
 * Modelled on the WeRead plugin's favorites page — a search box, a sort
 * toggle, counts, and one soft-tinted card per favorite whose colour stays
 * stable across searches and re-sorts. Removing a favorite offers a short
 * undo.
 *
 * The board owns only DOM and transient UI state (query, sort, page size).
 * The view supplies the cards (already reconciled against the notes) and
 * performs every action through {@link FavoritesBoardHandlers}.
 */

import { setIcon } from 'obsidian';
import type { Moment } from 'moment';

import { extractTags, type FavoriteEntry, type JournalEntry } from './section';
import { formatDate, t, weekdayShort } from './i18n';

export interface FavoriteCard {
  favorite: FavoriteEntry;
  /** The live entry the favorite resolves to. */
  entry: JournalEntry;
}

export interface FavoritesBoardHandlers {
  /** Render the entry's Markdown into `el`. */
  renderBody(el: HTMLElement, card: FavoriteCard): void;
  /** Parse `YYYY-MM-DD` into the host's moment instance. */
  toDate(key: string): Moment;
  showDay(card: FavoriteCard): void;
  openNote(card: FavoriteCard): void;
  copy(card: FavoriteCard): void;
  share(card: FavoriteCard): void;
  /** Persist the removal. The board drops the card and offers an undo. */
  remove(card: FavoriteCard): Promise<void>;
  /** Persist the favorite again after an undo. */
  restore(card: FavoriteCard): Promise<void>;
  /** Re-read the favorites from the notes. */
  refresh?(): void;
}

/** Cards rendered per page before "show more". */
export const FAVORITES_PAGE_SIZE = 30;
const UNDO_MS = 5000;

/** Identity of a favorite: its note and line. */
export function favoriteKey(fav: Pick<FavoriteEntry, 'filePath' | 'lineIndex'>): string {
  return `${fav.filePath}#${fav.lineIndex}`;
}

/** Stable hue (0–359) for a favorite, so its tint never jumps. FNV-1a. */
export function favoriteHue(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  hash ^= hash >>> 16;
  return (hash >>> 0) % 360;
}

/**
 * Cards matching `query`: every whitespace-separated term must appear in the
 * entry text or its date (`YYYY-MM-DD`). A `#tag` term matches that tag and
 * its nested tags, not other tags that merely start with the same letters.
 */
export function filterFavoriteCards(cards: FavoriteCard[], query: string): FavoriteCard[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return cards;
  return cards.filter(({ favorite, entry }) => {
    const text = entry.text.toLocaleLowerCase();
    const tags = extractTags(entry.text).map(tag => tag.toLocaleLowerCase());
    return terms.every(term => {
      if (term.startsWith('#') && term.length > 1) {
        const tag = term.slice(1);
        return tags.some(candidate => candidate === tag || candidate.startsWith(`${tag}/`));
      }
      return text.includes(term) || favorite.date.includes(term);
    });
  });
}

/** Newest-favorited first (or oldest), ties broken by date then time. */
export function sortFavoriteCards(cards: FavoriteCard[], ascending: boolean): FavoriteCard[] {
  const dir = ascending ? 1 : -1;
  return [...cards].sort((a, b) =>
    dir * (a.favorite.favoritedAt - b.favorite.favoritedAt)
    || dir * a.favorite.date.localeCompare(b.favorite.date)
    || dir * a.favorite.timestamp.localeCompare(b.favorite.timestamp));
}

export class FavoritesBoard {
  readonly el: HTMLElement;
  private cards: FavoriteCard[] = [];
  private query = '';
  private ascending = false;
  private limit = FAVORITES_PAGE_SIZE;
  private searchEl: HTMLInputElement;
  private sortBtn: HTMLButtonElement;
  private countsEl: HTMLElement;
  private gridEl: HTMLElement;
  private undoEl: HTMLElement | null = null;
  private undoTimer: number | null = null;
  private observer: ResizeObserver | null = null;
  private frame: number | null = null;
  private destroyed = false;

  constructor(parent: HTMLElement, private handlers: FavoritesBoardHandlers) {
    this.el = parent.createDiv({ cls: 'jp-fav-board' });

    // One toolbar row: counts first, then search, sort and refresh.
    const bar = this.el.createDiv({ cls: 'jp-fav-board-bar' });
    this.countsEl = bar.createDiv({ cls: 'jp-fav-board-counts', attr: { 'aria-live': 'polite' } });
    const controls = bar.createDiv({ cls: 'jp-fav-board-controls' });
    const search = controls.createDiv({ cls: 'jp-fav-board-search' });
    setIcon(search.createSpan({ cls: 'jp-fav-board-search-icon' }), 'search');
    this.searchEl = search.createEl('input', {
      cls: 'jp-fav-board-search-input',
      attr: { type: 'search', placeholder: t('favorites.searchPlaceholder'), 'aria-label': t('favorites.search') },
    });
    this.searchEl.addEventListener('input', () => {
      this.query = this.searchEl.value;
      this.limit = FAVORITES_PAGE_SIZE;
      this.render();
    });
    this.sortBtn = controls.createEl('button', {
      cls: 'clickable-icon jp-fav-board-sort',
      attr: { type: 'button' },
    });
    this.sortBtn.addEventListener('click', () => {
      this.ascending = !this.ascending;
      this.limit = FAVORITES_PAGE_SIZE;
      this.render();
    });
    if (handlers.refresh) {
      const refresh = controls.createEl('button', {
        cls: 'clickable-icon jp-fav-board-refresh',
        attr: { type: 'button', 'aria-label': t('favorites.refresh'), title: t('favorites.refresh') },
      });
      setIcon(refresh, 'refresh-cw');
      refresh.addEventListener('click', () => handlers.refresh?.());
    }

    this.gridEl = this.el.createDiv({ cls: 'jp-fav-board-grid' });
  }

  setCards(cards: FavoriteCard[]): void {
    this.cards = cards;
    this.render();
  }

  currentQuery(): string {
    return this.query;
  }

  /** Search for `query` (e.g. `#tag`), replacing what was typed. */
  setQuery(query: string): void {
    this.query = query;
    this.searchEl.value = query;
    this.limit = FAVORITES_PAGE_SIZE;
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopMasonry();
    this.clearUndo();
    this.el.remove();
  }

  private render(): void {
    if (this.destroyed) return;
    this.stopMasonry();

    const sortLabel = t(this.ascending ? 'favorites.sortOldest' : 'favorites.sortNewest');
    this.sortBtn.empty();
    this.sortBtn.createSpan({ text: t('favorites.sortBy') });
    setIcon(this.sortBtn.createSpan({ cls: 'jp-fav-board-sort-icon' }), this.ascending ? 'arrow-up' : 'arrow-down');
    this.sortBtn.setAttr('aria-label', sortLabel);
    this.sortBtn.setAttr('title', sortLabel);

    const visible = sortFavoriteCards(filterFavoriteCards(this.cards, this.query), this.ascending);

    this.countsEl.empty();
    const days = new Set(visible.map(card => card.favorite.date)).size;
    const addCount = (icon: string, text: string) => {
      const item = this.countsEl.createSpan({ cls: 'jp-fav-board-count' });
      setIcon(item.createSpan({ attr: { 'aria-hidden': 'true' } }), icon);
      item.createSpan({ text });
    };
    addCount('heart', t('favorites.countEntries', { count: visible.length }));
    addCount('calendar-days', t('favorites.countDays', { count: days }));
    if (this.query.trim() && visible.length !== this.cards.length) {
      this.countsEl.createSpan({ cls: 'jp-fav-board-total', text: t('favorites.countTotal', { count: this.cards.length }) });
    }

    this.gridEl.empty();
    if (visible.length === 0) {
      this.gridEl.createDiv({
        cls: 'jp-fav-board-empty',
        text: this.cards.length === 0 ? t('favorites.empty') : t('favorites.noMatch'),
      });
      return;
    }
    for (const card of visible.slice(0, this.limit)) this.renderCard(card);
    if (visible.length > this.limit) {
      const more = this.gridEl.createEl('button', {
        cls: 'jp-fav-board-more',
        text: t('favorites.showMore', { count: Math.min(FAVORITES_PAGE_SIZE, visible.length - this.limit) }),
        attr: { type: 'button' },
      });
      more.addEventListener('click', () => {
        this.limit += FAVORITES_PAGE_SIZE;
        this.render();
      });
    }
    this.startMasonry();
  }

  private renderCard(card: FavoriteCard): void {
    const { favorite, entry } = card;
    const key = favoriteKey(favorite);
    const el = this.gridEl.createEl('article', { cls: 'jp-fav-card' });
    el.style.setProperty('--jp-fav-hue', String(favoriteHue(key)));
    if (entry.type === 'task') el.addClass('is-task');
    if (entry.completed) el.addClass('is-done');

    const date = this.handlers.toDate(favorite.date);
    const meta = el.createDiv({ cls: 'jp-fav-card-meta' });
    meta.createEl('time', {
      cls: 'jp-fav-card-when',
      text: `${formatDate(date)} ${weekdayShort(date.day())} · ${entry.timestamp}`,
      attr: { datetime: favorite.date },
    });

    const actions = meta.createDiv({ cls: 'jp-fav-card-actions' });
    const action = (icon: string, label: string, run: () => void, cls = '') => {
      const btn = actions.createEl('button', {
        cls: `clickable-icon jp-fav-card-action ${cls}`.trim(),
        attr: { type: 'button', 'aria-label': label, title: label },
      });
      setIcon(btn, icon);
      btn.addEventListener('click', evt => {
        evt.stopPropagation();
        run();
      });
      return btn;
    };
    action('calendar-search', t('favorites.showDay'), () => this.handlers.showDay(card));
    action('file-text', t('capture.openNote'), () => this.handlers.openNote(card));
    action('copy', t('common.copy'), () => this.handlers.copy(card));
    action('share-2', t('share.open'), () => this.handlers.share(card));
    const heart = action('heart', t('favorites.remove'), () => void this.remove(card, heart), 'is-active');
    heart.setAttr('aria-pressed', 'true');

    const body = el.createDiv({ cls: 'jp-fav-card-body' });
    this.handlers.renderBody(body, card);

    el.createDiv({
      cls: 'jp-fav-card-foot',
      text: t('favorites.savedOn', { date: formatDate(this.handlers.toDate(isoDay(favorite.favoritedAt))) }),
    });

    // A click on the card's text shows that day; links and buttons keep theirs.
    el.addEventListener('click', evt => {
      const target = evt.target as HTMLElement;
      if (target.closest('a, button, input, audio, video, .internal-embed')) return;
      if (target.ownerDocument.defaultView?.getSelection()?.toString()) return;
      this.handlers.showDay(card);
    });
  }

  private async remove(card: FavoriteCard, heart: HTMLButtonElement): Promise<void> {
    if (heart.disabled) return;
    heart.disabled = true;
    try {
      await this.handlers.remove(card);
    } catch {
      heart.disabled = false;
      return;
    }
    if (this.destroyed) return;
    const key = favoriteKey(card.favorite);
    this.cards = this.cards.filter(candidate => favoriteKey(candidate.favorite) !== key);
    this.render();
    this.showUndo(card);
  }

  private showUndo(card: FavoriteCard): void {
    this.clearUndo();
    const toast = this.el.createDiv({ cls: 'jp-fav-board-undo', attr: { role: 'status' } });
    this.undoEl = toast;
    toast.createSpan({ text: t('favorites.removed') });
    const undo = toast.createEl('button', { text: t('favorites.undo'), attr: { type: 'button' } });
    undo.addEventListener('click', () => {
      this.clearUndo();
      void this.handlers.restore(card).then(() => {
        if (this.destroyed) return;
        const key = favoriteKey(card.favorite);
        if (!this.cards.some(candidate => favoriteKey(candidate.favorite) === key)) {
          this.cards = [...this.cards, card];
          this.render();
        }
      }, () => { /* the handler reports its own failure */ });
    });
    this.undoTimer = window.setTimeout(() => this.clearUndo(), UNDO_MS);
  }

  private clearUndo(): void {
    if (this.undoTimer !== null) window.clearTimeout(this.undoTimer);
    this.undoTimer = null;
    this.undoEl?.remove();
    this.undoEl = null;
  }

  // ── Masonry ─────────────────────────────────────────────────────────────
  //
  // CSS columns would reorder cards top-to-bottom. A grid of 1px rows keeps
  // reading order left-to-right while each card spans exactly its height.

  private startMasonry(): void {
    const win = this.gridEl.ownerDocument?.defaultView;
    if (!win || typeof win.ResizeObserver === 'undefined') return;
    this.gridEl.addClass('is-masonry');
    const layout = () => {
      if (this.destroyed || !this.gridEl.clientWidth) return;
      const styles = win.getComputedStyle(this.gridEl);
      // Electron zoom can resolve a 1px track to e.g. 0.99px.
      const row = parseFloat(styles.gridAutoRows) || 1;
      for (const item of Array.from(this.gridEl.children) as HTMLElement[]) {
        const style = win.getComputedStyle(item);
        const height = item.getBoundingClientRect().height;
        if (!height) continue;
        const outer = height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
        const span = `span ${Math.ceil(outer / row)}`;
        if (item.style.gridRowEnd !== span) item.style.gridRowEnd = span;
      }
    };
    const observer = new win.ResizeObserver(() => {
      if (this.observer !== observer || this.frame !== null) return;
      this.frame = win.requestAnimationFrame(() => {
        this.frame = null;
        layout();
      });
    });
    this.observer = observer;
    observer.observe(this.gridEl);
    for (const item of Array.from(this.gridEl.children)) observer.observe(item);
    layout();
  }

  private stopMasonry(): void {
    this.observer?.disconnect();
    this.observer = null;
    if (this.frame !== null) this.gridEl.ownerDocument?.defaultView?.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.gridEl.removeClass?.('is-masonry');
  }
}

/** Local calendar day of an epoch-ms timestamp, as `YYYY-MM-DD`. */
function isoDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
