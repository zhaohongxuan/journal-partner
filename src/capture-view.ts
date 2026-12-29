/**
 * Quick-capture sidebar view.
 *
 * Layout:
 *   1. Toolbar — refresh + sort toggle
 *   2. Input card — multi-line textarea + NOTE submit button (always
 *      writes to today)
 *   3. Timeline — continuous-scroll stream of days. Today is rendered at
 *      the top; scrolling near the bottom auto-loads earlier non-empty
 *      days. Each day is a sub-section: date header node + its entries.
 *
 * Reads daily notes (via obsidian-daily-notes-interface) and renders the
 * `## Journal` section of each day. Submitting writes `- HH:MM text` to
 * today's file, creating the file or heading if needed.
 */

import {
  Component,
  Editor,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Menu,
  Modal,
  Notice,
  Platform,
  TFile,
  ViewStateResult,
  WorkspaceLeaf,
  moment,
  requestUrl,
  setIcon,
} from 'obsidian';
import {
  appHasDailyNotesPluginLoaded,
  getAllDailyNotes,
  getDailyNote,
  getDateFromFile,
} from 'obsidian-daily-notes-interface';
import type { EditorView } from '@codemirror/view';

import { CaptureInput, createCaptureInput } from './capture-input';
import {
  CaptureDraft,
  CaptureDraftStore,
  DraftImage,
  DraftStorage,
  isEmptyDraft,
  isRedundantDraft,
  pendingDrafts,
} from './capture-draft';
import {
  CardNote,
  cardFromFile,
  extractWikilinks,
  isCardPath,
  parseCardBaseName,
  matchLinkCandidates,
  swapDefaultTags,
} from './cards';
import { TodayTodos } from './today-todos';
import { parseDailyTodos, setDailyTodoCompleted } from './todos';
import { EditEntryModal } from './edit-entry-modal';
import { ShareCardModal } from './share-card-modal';
import { hookUpTagFilters } from './tag-filter-links';
import {
  copyImageLinkToClipboard,
  copyImageToClipboard,
  findImageTarget,
  hookUpImagePreview,
  openImageLightbox,
  resolveRemoteImageUrl,
} from './image-preview';
import { getTimestampFormats, getTimestampPattern } from './time-format';

import {
  HabitConfig,
  JournalEntry,
  JournalPartnerSettings,
  deleteEntryFromSection,
  editEntryInSection,
  toggleTaskInSection,
  extractAudioEmbeds,
  extractTags,
  findSection,
  normalizeTag,
  parseJournalEntries,
  removeAudioEmbedsFromEntry,
  sortJournalEntries,
} from './section';
import {
  YearStats,
  AllTimeStats,
  type DayStats,
  computeYearStats,
  computeAllTimeStats,
  summarizeStatsPeriod,
  formatChineseWordCount,
  buildDayStats,
} from './stats';
import { renderStatsPeriodChart } from './stats-period-chart';
import {
  monthlyEntryCounts,
  renderHeatmapLegend,
  renderMonthBars,
  renderSummaryCard,
  renderYearHeatmap,
} from './stats-charts';
import {
  WIDE_LAYOUT_MIN_WIDTH,
  createSidePanel,
  renderSidePanel,
} from './side-panel';
import {
  FULL_LAYOUT_MIN_WIDTH,
  renderRailCalendar,
  renderRailTags,
  resolveLayoutTier,
  sortRailTags,
  usesVerticalNav,
  type LayoutTier,
  type RailTag,
} from './rail';
import { parseViewState, type CaptureViewState } from './view-state';
import { FavoritesBoard, favoriteKey, type FavoriteCard } from './favorites-board';
import type JournalPartnerPlugin from './main';
import { TwitterSyncModal, syncTwitterForDate, syncTwitterRecent } from './twitter-sync-runner';
import { todayKey } from './twitter-sync';
import {
  formatQuoteInsertion,
  pickRandomQuote,
} from './quotes';
import {
  findHabitEntry,
  habitProgress,
  habitTaskPayload,
  isHabitDone,
  isHabitUsable,
  resolveHabitCardVisibility,
} from './habits';
import {
  cardTypeLabel,
  formatDate,
  isChinese,
  timelineDayHeading,
  t,
} from './i18n';

export const CAPTURE_VIEW_TYPE = 'journal-partner-capture-view';
/** The same view opened as a main-area tab; see {@link JournalHomeView}. */
export const HOME_VIEW_TYPE = 'journal-partner-home-view';

/**
 * `localStorage` as the draft backend, or null when it is unusable (private
 * mode, blocked storage). Probed once so a broken backend degrades to "no
 * autosave" instead of throwing on every keystroke.
 */
function resolveDraftStorage(): DraftStorage | null {
  try {
    const storage = window.localStorage;
    if (!storage) return null;
    const probe = 'journal-partner:draft-probe';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

/**
 * Dead band around the wide-layout breakpoint, in px.
 *
 * Entering the two-column layout needs {@link WIDE_LAYOUT_MIN_WIDTH}; leaving
 * it needs that minus this. Dragging the divider across the exact threshold
 * would otherwise reflow (and repaint the side panel) on every pixel.
 */
const WIDE_LAYOUT_HYSTERESIS = 60;

/** Cards rendered per page in the card box. */
const CARDS_PAGE_SIZE = 30;

/**
 * A card file's id and keyword. The `-2` suffix of a second card written in
 * the same minute is hidden only while the first card is still in the folder,
 * so a keyword that really ends in `-<digits>` is not cut.
 */
function cardNameParts(file: TFile): { id: string; title: string } {
  return parseCardBaseName(file.basename, name =>
    file.parent?.children?.some(sibling => sibling.name === name) ?? false);
}

/**
 * Wrap an async listener so it satisfies `void`-returning handler signatures
 * (e.g. `addEventListener`, `setTimeout`). Without this, passing an `async`
 * function directly trips `@typescript-eslint/no-misused-promises` because the
 * handler returns a Promise that the caller ignores.
 */
const runAsync = <Args extends unknown[]>(
  fn: (...args: Args) => Promise<void>,
): ((...args: Args) => void) => (...args: Args): void => {
  void fn(...args);
};

/**
 * Which "delete" action the context menu picked. Surfacing this as a type
 * (instead of two booleans) keeps `executeDelete` and the confirm modal
 * exhaustive — adding a fourth mode in the future will fail to type-check
 * any switch that doesn't handle it.
 */
type DeleteMode = 'memo' | 'memo+audio' | 'audio-only';

/** Per-day rendered chunk in the infinite-scroll timeline. */
interface DaySection {
  /** Local-day moment (00:00) for stable identity. */
  date: moment.Moment;
  /** Wrapper element for the day's date-header + entry rows. */
  el: HTMLElement;
  /** Lifecycle owner for this day's MarkdownRenderer.render calls. */
  scope: Component;
  /** Path of the daily note backing this day (may be null on a missing file). */
  filePath: string | null;
}

/**
 * An image attached to the entry being composed. The markdown link stays OUT
 * of the textarea; it's shown as a thumbnail in the pending-images strip below
 * the input and appended at the end of the entry text on submit.
 */
interface PendingImage {
  /** Final markdown to append at submit, e.g. `![](path)` or `![image](https://...)`. */
  markdown: string;
  /** URL used for the thumbnail and local/remote detection. Local = vault path. */
  url: string;
  /** Derived from url: http(s) = remote. */
  isRemote: boolean;
  /** Vault path (local only); used to resolve a thumbnail src via getResourcePath. */
  vaultPath?: string;
  /**
   * Set only for locally-picked images (no github-image-uploader installed)
   * that haven't been written to the vault yet. Saved at submit time.
   */
  file?: File;
  /** objectURL for previewing an unsaved local file (no vault write yet). */
  previewUrl?: string;
  /**
   * True when this local image was newly saved to the vault during THIS
   * capture session (by journal or github-image-uploader) — removing it from
   * the pending strip should also remove the vault file. Manually-pasted
   * links to pre-existing images never get this flag.
   */
  deleteOnRemove?: boolean;
}

export interface CaptureComposerHandle {
  focus(): void;
  /** True while submitting, fetching a quote, recording, or transcribing. */
  isBusy(): boolean;
  destroy(): void;
}

/**
 * Draw the X logo into `parent`. Obsidian's built-in icon set has no X mark,
 * so it is an inline SVG that follows `currentColor`.
 */
function drawXLogo(parent: HTMLElement): void {
  const svg = parent.createSvg('svg', { attr: { viewBox: '0 0 24 24', 'aria-hidden': 'true' } });
  svg.createSvg('path', {
    attr: {
      fill: 'currentColor',
      stroke: 'none',
      d: 'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z',
    },
  });
}

export class JournalCaptureView extends ItemView {
  private plugin: JournalPartnerPlugin;
  private composer?: CaptureComposer;

  /** Mount an independent capture editor. Destroy it when its host closes. */
  static mountComposer(
    plugin: JournalPartnerPlugin,
    container: HTMLElement,
    onSubmitted: () => void,
  ): CaptureComposerHandle {
    const composer = plugin.addChild(new CaptureComposer(plugin, container, onSubmitted));
    composer.load();
    return {
      focus: () => { if (composer.input?.el.isConnected) composer.input.focus(); },
      isBusy: () => composer.isBusy(),
      destroy: () => plugin.removeChild(composer),
    };
  }

  public resetSelectedTags(): void { this.composer?.resetSelectedTags(); }
  public refreshQuoteButton(): void { this.composer?.refreshQuoteButton(); }

  /** Show the X sync button only when the feature is on and an X username is set. */
  public refreshTwitterButton(): void {
    const { twitterEnabled, twitterHandle, twitterSyncDays } = this.plugin.settings;
    // A class, not .toggle(): the button's display is set by the toolbar CSS.
    this.twitterSyncBtn?.toggleClass('jp-hidden', !twitterEnabled || twitterHandle.trim().length === 0);
    this.twitterSyncBtn?.setAttr('aria-label', t('capture.syncTwitter'));
    this.twitterSyncBtn?.setAttr('title', t('capture.syncTwitterHint', { days: twitterSyncDays }));
  }

  private async runTwitterSyncToday(): Promise<void> {
    if (this.twitterSyncBtn.hasClass('is-loading')) return;
    this.twitterSyncBtn.addClass('is-loading');
    try {
      await syncTwitterRecent(this.app, this.plugin.settings);
    } finally {
      this.twitterSyncBtn.removeClass('is-loading');
    }
  }

  private openTwitterSyncModal(): void {
    new TwitterSyncModal(
      this.app,
      todayKey(this.plugin.settings.twitterTimezone),
      (dateKey, force) => {
        this.twitterSyncBtn.addClass('is-loading');
        void syncTwitterForDate(this.app, this.plugin.settings, dateKey, force)
          .finally(() => this.twitterSyncBtn.removeClass('is-loading'));
      },
    ).open();
  }

  /** Card notes switched on or off in settings: show or hide every way into them. */
  public refreshCardsEnabled(): void {
    const enabled = this.plugin.settings.cardsEnabled;
    this.containerEl.toggleClass('jp-cards-disabled', !enabled);
    if (!enabled && this.timelineMode === 'cards') this.restoreDailyMode();
    this.composer?.refreshCardsEnabled();
  }

  // Top-level tab state
  private currentTab: 'capture' | 'stats' = 'capture';
  private tabBarEl!: HTMLElement;
  private capturePaneEl!: HTMLElement;
  private statsPaneEl!: HTMLElement;
  private captureTabBtn!: HTMLButtonElement;
  private statsTabBtn!: HTMLButtonElement;
  private searchTabBtn!: HTMLButtonElement;
  private twitterSyncBtn!: HTMLButtonElement;
  private desktopSearchBtn!: HTMLButtonElement;
  private reviewTabBtn!: HTMLButtonElement;
  private favoritesTabBtn!: HTMLButtonElement;
  private cardsTabBtn!: HTMLButtonElement;

  // Timeline display mode — search, tag-filter, random-review, favorites and
  // cards render inline in the capture timeline instead of switching tabs.
  private timelineMode: 'daily' | 'search' | 'tag' | 'review' | 'favorites' | 'date' | 'cards' = 'daily';
  /** The single day shown in `date` mode (picked in the calendar or a heatmap). */
  private activeDate: moment.Moment | null = null;
  /** Toolbar chip naming the active tag / day filter; click to clear it. */
  private filterChipEl: HTMLButtonElement | null = null;
  private filterChipLabelEl: HTMLElement | null = null;
  private filterBtn: HTMLButtonElement | null = null;

  /** True once `onOpen` has built the DOM; state restores wait for it. */
  private opened = false;
  /** View state handed over by `setState` before the DOM existed. */
  private pendingState: CaptureViewState | null = null;

  // Search state
  private inlineSearchBarEl!: HTMLElement;
  private inlineSearchInputEl!: HTMLInputElement;
  private searchDebounceTimer: number | null = null;
  private searchQuery = '';
  private searchVersion = 0;
  /** All daily note files sorted newest→oldest, set at search start. */
  private searchFileQueue: TFile[] = [];
  /** Index into searchFileQueue: next file to scan in loadMoreFilteredScan. */
  private searchCursor = 0;

  // Inline random-review — the dice button in the toolbar toggles the mode
  // and re-rolls to another random day.

  // DOM references (capture pane)
  private timelineEl!: HTMLElement;
  private sentinelEl!: HTMLElement;
  /** Pending timers from {@link focusInputOnOpen}. Cleared on close / when the
   *  input is already focused, so we never steal focus long after opening. */
  private autoFocusTimers: number[] = [];
  /** Detaches the one-shot listeners that cancel pending auto-focus retries. */
  private autoFocusCancel: (() => void) | null = null;

  /** Today's planning tasks, below the habit card. */
  private todayTodos: TodayTodos | null = null;

  // Toolbar quick toggles for the two planning cards (view-local, not settings).
  private habitToggleBtn: HTMLButtonElement | null = null;
  private todoToggleBtn: HTMLButtonElement | null = null;
  /** null = follow the auto-hide setting; a boolean is an explicit click. */
  private habitVisibility: boolean | null = null;
  /** What the habit icon currently reflects — the card's real visibility. */
  private habitCardVisible = false;
  private todoVisibility = true;

  // Habit check-in module
  private habitBarEl!: HTMLElement;
  private habitRefreshTimer: number | null = null;

  // DOM references (stats pane)
  private statsToolbarEl!: HTMLElement;
  private statsBodyEl!: HTMLElement;

  // Stats state
  private statsPeriod: 'week' | 'month' | 'year' | 'all' = 'all';
  private statsDate = moment();
  private statsLoading = false;
  /** The stats scan in flight, so concurrent callers wait for the same one. */
  private statsLoadPromise: Promise<void> | null = null;
  /** Toolbar slot for the period title and its previous/next arrows. */
  private statsRangeEl!: HTMLElement;
  private statsRefreshTimer: number | null = null;
  /** All years' stats for all-time aggregation. */
  private allYearStats: Map<number, YearStats> = new Map();
  /** All-time aggregated stats. */
  private allTimeStats: AllTimeStats | null = null;

  // ── Wide-layout side panel (desktop, view width ≥ WIDE_LAYOUT_MIN_WIDTH) ──
  /** Root currently in a multi-column layout (`layoutTier` is not compact). */
  private isWideLayout = false;
  /** compact: one column. wide: icon rail + writing + cards. full: rail expands. */
  private layoutTier: LayoutTier = 'compact';
  /** Left rail: navigation, plus the calendar and tag list in the full tier. */
  private railEl: HTMLElement | null = null;
  private railCalEl: HTMLElement | null = null;
  private railTagsEl: HTMLElement | null = null;
  private railMonth: moment.Moment = moment().startOf('month');
  private railTagsExpanded = false;
  /** Tags of the last finished vault scan; survives cache invalidation. */
  private railTags: RailTag[] | null = null;
  private railTagsTimer: number | null = null;
  /** Watches the view's own width — window width is irrelevant (sidebars). */
  private layoutObserver: ResizeObserver | null = null;
  /** Coalesces resize signals into one layout pass per animation frame. */
  private layoutRaf: number | null = null;
  private sidePanelEl: HTMLElement | null = null;
  private sidePanelCardsEl: HTMLElement | null = null;
  private planningHomeEl!: HTMLElement;
  private planningEl!: HTMLElement;
  /** Debounce for repainting the panel after vault mutations. */
  private sidePanelTimer: number | null = null;
  /** The random note currently pinned in the panel; only re-roll replaces it. */
  private randomPick: { date: moment.Moment; filePath: string; entry: JournalEntry } | null = null;
  private randomPickLoading = false;
  /** Lifecycle of the random note's rendered Markdown in the side panel. */
  private randomScope: Component | null = null;
  /** The favorites page, while the timeline is in `favorites` mode. */
  private favoritesBoard: FavoritesBoard | null = null;
  /** Bumped per favorites load so a slow reconcile cannot paint over a newer one. */
  private favoritesVersion = 0;

  // ── Card box ──
  /** Bumped per card-box load so a slow read cannot paint over a newer one. */
  private cardsVersion = 0;
  /** Index of every card in the card folder, newest first (no body text). */
  private cardNotes: Array<CardNote & { sortKey: string }> = [];
  /** Card bodies already read this session, by path. */
  private cardBodies: Map<string, string> = new Map();
  private cardsQuery = '';
  private cardsType = '';
  /** Paths whose body matched the query; null while no body search ran. */
  private cardsMatches: Set<string> | null = null;
  private cardsSearching = false;
  private cardsShown = 0;
  private cardsSearchTimer: number | null = null;
  private cardsTypesEl: HTMLElement | null = null;
  private cardsCountEl: HTMLElement | null = null;
  private cardsListEl: HTMLElement | null = null;
  private cardsMoreEl: HTMLButtonElement | null = null;
  private sidePanelRendering = false;

  // Cached state
  private days: DaySection[] = [];
  /** Day immediately older than the oldest loaded day; next `loadMore` starts here. */
  private nextProbeDate: moment.Moment = moment().startOf('day').subtract(1, 'day');
  /** True once we've scanned far enough back that nothing earlier exists. */
  private exhausted = false;
  private loadingMore = false;
  /** Max calendar days we'll probe in a single loadMore call. */
  private readonly probeWindow = 30;
  /** Hard floor: refuse to scan further back than this many days from today. */
  private readonly maxLookbackDays = 365;
  private rerenderTimer: number | null = null;
  private intersectionObs: IntersectionObserver | null = null;

  // Task toggle tracking - to prevent re-render when we modify the file ourselves
  private taskModifyingFiles: Set<string> = new Set();

  /**
   * Paths this view wrote itself (capture submit), with the time of the write.
   * The `modify` echo of such a write is skipped: the view re-reads the note
   * explicitly right after the write, and a later debounced refresh could read
   * an editor buffer that hasn't caught up yet and paint the old text back.
   */
  private ownWritePaths: Map<string, number> = new Map();
  /** Pending debounced per-day refreshes, keyed by file path (or date). */
  private pendingDayRefresh: Map<string, number> = new Map();

  /** Timeline entry filter: show all, only tasks, or only memos. */
  private entryFilter: 'all' | 'task' | 'memo' = 'all';
  /** Active tag filter: only entries carrying this tag (no # prefix) are shown. Null = no tag filter. */
  private activeTagFilter: string | null = null;
  private timelineToolbarEl!: HTMLElement;
  /** Toolbar button that opens the tag-filter menu. */
  private tagFilterBtn!: HTMLButtonElement;
  /**
   * Tags found across ALL daily notes (scanned from each file's Journal
   * section), minus the preset tags. Null = not scanned yet. Each entry tracks
   * usage count and recency so the tag menu can rank "frequent" + "recent"
   * tags instead of dumping every historical tag.
   */
  private diaryTagsCache: Map<string, { count: number; lastUsed: number }> | null = null;
  private diaryTagsLoading = false;
  /** Max diary tags shown in the menu — configured in settings (maxDiaryTags). */
  private get maxDiaryTagsShown(): number {
    const n = this.plugin.settings.maxDiaryTags ?? 15;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity;
  }
  /** Floating "back to top" button, revealed once the stream is scrolled down. */
  private scrollTopBtnEl: HTMLElement | null = null;

  /**
   * Called by the plugin's URL handler when `cmd=record` is received.
   * Ensures the capture pane is visible, then starts recording immediately.
   * Safe to call before `buildInputCard` finishes (startRecordingFn will be
   * null until then, so we schedule a short retry).
   */
  public async beginRecording(): Promise<void> {
    // Make sure we're on the capture tab so the mic button is visible
    if (this.currentTab !== 'capture') this.switchTab('capture');
    // Recording writes to today — show the daily timeline so the result lands
    // somewhere visible.
    if (this.timelineMode !== 'daily') this.restoreDailyMode();

    if (this.composer?.startRecordingFn) {
      await this.composer.startRecordingFn();
    } else {
      // If the view isn't fully built yet, retry once the event loop settles
      window.setTimeout(runAsync(async () => {
        if (this.composer?.startRecordingFn) await this.composer.startRecordingFn();
      }), 200);
    }
  }

  constructor(leaf: WorkspaceLeaf, plugin: JournalPartnerPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return CAPTURE_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Journal Partner';
  }

  getIcon(): string {
    return 'feather';
  }

  applyTimelineTheme(): void {
    this.contentEl.toggleClass('jp-timeline-theme-card', this.plugin.settings.timelineTheme === 'card');
  }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass('jp-capture-root');
    this.applyTimelineTheme();

    // Navigation: a horizontal bar on mobile; on desktop it moves into the
    // left rail only when the direction setting is vertical and the view is
    // wide enough to have one (see syncNavigation).
    this.buildTabBar(root as HTMLElement);
    this.railEl = (root as HTMLElement).createDiv({ cls: 'jp-rail' });
    this.railCalEl = this.railEl.createDiv({ cls: 'jp-rail-section' });
    this.railTagsEl = this.railEl.createDiv({ cls: 'jp-rail-section' });
    this.railEl.hide();

    // Capture pane (default visible)
    this.capturePaneEl = (root as HTMLElement).createDiv({ cls: 'jp-pane jp-pane-capture' });
    // Sticky header: input card + inline search/review UI + timeline toolbar
    // stay pinned while the timeline stream scrolls underneath.
    const stickyHeader = this.capturePaneEl.createDiv({ cls: 'jp-capture-sticky' });
    this.composer = this.addChild(new CaptureComposer(this.plugin, stickyHeader, async () => {
      await this.refreshTodayAfterSubmit();
      const scroller = this.containerEl.children[1] as HTMLElement;
      scroller.scrollTo({ top: 0, behavior: 'smooth' });
    }));
    this.composer.load();
    this.composer.followCardsTab(this.timelineMode === 'cards');
    this.buildTimelineToolbar(stickyHeader);
    this.buildInlineSearchBar(stickyHeader);
    // Move the live planning widgets between compact timeline and desktop
    // workspace. Their instances and event handlers survive every resize.
    this.planningHomeEl = this.capturePaneEl.createDiv({ cls: 'jp-planning-home' });
    this.planningEl = this.planningHomeEl.createDiv({ cls: 'jp-planning-widgets' });
    this.buildHabitBar(this.planningEl);
    this.todayTodos = this.addChild(new TodayTodos(this.app, this.planningEl, () => this.plugin.settings, () => {
      if (this.timelineMode === 'daily') {
        const today = this.days.find(day => day.date.isSame(moment(), 'day'));
        if (today) void this.refreshDay(today);
      }
      this.scheduleHabitRefresh();
    }));
    // Keep the toolbar's choice if this view is rebuilt in place.
    this.todayTodos.setCardVisible(this.todoVisibility);
    this.buildTimeline(this.capturePaneEl);

    // Stats pane (hidden initially; built lazily on first switch)
    this.statsPaneEl = (root as HTMLElement).createDiv({ cls: 'jp-pane jp-pane-stats' });
    this.statsPaneEl.hide();

    // Wide-layout side panel — created up front (so the grid can place it)
    // but hidden until the view is actually wide enough.
    this.sidePanelEl = createSidePanel(root as HTMLElement);
    // Only this snapshot container is repainted; navigation and editable
    // planning cards must never be emptied by a stats refresh.
    this.sidePanelCardsEl = this.sidePanelEl.createDiv({ cls: 'jp-side-snapshots' });
    this.sidePanelEl.hide();

    // ── Vault listeners ──
    // modify: refresh the affected day's section in place (no full rebuild).
    // Only applies in daily mode — search/review render snapshots and should
    // not be mutated under the user.
    this.registerEvent(
      this.app.vault.on('modify', file => {
        if (!(file instanceof TFile)) return;
        if (this.timelineMode === 'daily') {
          const day = this.days.find(d => d.filePath === file.path);
          if (day && !this.isOwnWrite(file.path)) {
            this.scheduleDayRefresh(day);
          }
        }
        if (file.extension === 'md') {
          this.scheduleStatsRefresh();
          this.invalidateDiaryTags();
          // Ticking a habit's box in the editor must repaint the pinned module.
          this.scheduleHabitRefresh();
          // Wide layout: recompute only that day and repaint the side panel.
          this.scheduleSidePanelRefresh(file);
          this.refreshCardsForFile(file);
        }
      }),
    );
    // create: a new daily note (today, or an older one) — full rebuild
    this.registerEvent(
      this.app.vault.on('create', file => {
        if (file instanceof TFile && file.extension === 'md') {
          this.scheduleFullRebuild();
          this.invalidateStats();
          this.scheduleStatsRefresh();
          this.invalidateDiaryTags();
          this.refreshCardsForFile(file);
        }
      }),
    );
    // delete: drop the day if it was loaded, then rebuild
    this.registerEvent(
      this.app.vault.on('delete', file => {
        if (file instanceof TFile && this.days.some(d => d.filePath === file.path)) {
          this.scheduleFullRebuild();
        }
        if (file instanceof TFile && file.extension === 'md') {
          this.invalidateStats();
          this.scheduleStatsRefresh();
          this.invalidateDiaryTags();
          this.refreshCardsForFile(file);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.invalidateStats();
          this.scheduleStatsRefresh();
          this.refreshCardsForFile(file);
        }
      }),
    );

    await this.fullRebuild();
    this.setupIntersectionObserver();
    this.setupScrollTopButton();
    this.setupResponsiveLayout();

    // Mobile: focus the capture input right away so the on-screen keyboard
    // comes up automatically instead of requiring a tap on the input.
    this.focusInputOnOpen();

    // Mobile re-entry triggers. The view is often kept alive in the background:
    // opening Journal Partner again (e.g. from a Shortcut / Action Button that
    // foregrounds the app) does NOT fire onOpen or active-leaf-change, so the
    // input would otherwise never be focused. Observe the OS/webview coming
    // back to the foreground, plus layout-ready for views restored on launch.
    if (Platform.isMobile) {
      const doc = this.containerEl.ownerDocument;
      const win = doc.defaultView;
      if (win) {
        this.registerDomEvent(win, 'focus', () => this.focusForForeground());
      }
      this.registerDomEvent(doc, 'visibilitychange', () => {
        if (doc.visibilityState === 'visible') this.focusForForeground();
      });
      this.app.workspace.onLayoutReady(() => this.focusForForeground());
    }

    // Focus whenever this leaf becomes the active one. This covers clicking
    // the view's tab on desktop — Obsidian re-shows the existing leaf without
    // firing onOpen, so without this the input wouldn't be focused.
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', leaf => {
        if (leaf === this.leaf && this.focusesOnActivate()) this.focusInputOnOpen(true);
      }),
    );

    // Pre-warm the full-vault tag scan so the tag-filter menu is complete the
    // first time it opens (the rendered timeline alone only covers recent days).
    void this.ensureDiaryTags();

    // Escape while in search/review mode returns to the daily timeline.
    this.registerDomEvent(root as HTMLElement, 'keydown', (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape' || this.timelineMode === 'daily') return;
      const activeEl = document.activeElement;
      if (activeEl === this.inlineSearchInputEl && this.inlineSearchInputEl.value.length > 0) {
        return;
      }
      evt.preventDefault();
      evt.stopPropagation();
      this.restoreDailyMode();
    });

    this.opened = true;
    this.applyPendingState();
  }

  async onClose(): Promise<void> {
    this.opened = false;
    if (this.railTagsTimer !== null) {
      window.clearTimeout(this.railTagsTimer);
      this.railTagsTimer = null;
    }
    this.railEl = null;
    this.railCalEl = null;
    this.railTagsEl = null;
    this.randomScope = null;
    if (this.composer) this.removeChild(this.composer);
    this.composer = undefined;
    if (this.todayTodos) this.removeChild(this.todayTodos);
    this.todayTodos = null;
    if (this.rerenderTimer !== null) {
      window.clearTimeout(this.rerenderTimer);
      this.rerenderTimer = null;
    }
    for (const timer of this.pendingDayRefresh.values()) window.clearTimeout(timer);
    this.pendingDayRefresh.clear();
    if (this.statsRefreshTimer !== null) {
      window.clearTimeout(this.statsRefreshTimer);
      this.statsRefreshTimer = null;
    }
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    if (this.cardsSearchTimer !== null) {
      window.clearTimeout(this.cardsSearchTimer);
      this.cardsSearchTimer = null;
    }
    this.cardsTypesEl = null;
    this.cardsCountEl = null;
    this.cardsListEl = null;
    this.cardsMoreEl = null;
    this.cardBodies.clear();
    if (this.intersectionObs) {
      this.intersectionObs.disconnect();
      this.intersectionObs = null;
    }
    if (this.layoutObserver) {
      this.layoutObserver.disconnect();
      this.layoutObserver = null;
    }
    if (this.layoutRaf !== null) {
      window.cancelAnimationFrame(this.layoutRaf);
      this.layoutRaf = null;
    }
    if (this.sidePanelTimer !== null) {
      window.clearTimeout(this.sidePanelTimer);
      this.sidePanelTimer = null;
    }
    this.sidePanelEl = null;
    this.sidePanelCardsEl = null;
    this.clearAutoFocusTimers();
    this.disposeDays();
    this.containerEl.children[1].empty();
  }

  // ── DOM construction ────────────────────────────────────────────────────

  private buildTabBar(root: HTMLElement) {
    this.tabBarEl = root.createEl('nav', {
      cls: 'jp-tab-bar',
      attr: { 'aria-label': 'Journal Partner' },
    });
    this.captureTabBtn = this.makeTabBtn('feather', t('tab.capture'), true);
    this.captureTabBtn.addEventListener('click', () => {
      this.switchTab('capture');
      // Leaving any non-daily timeline mode (review/search/tag) back to the
      // home timeline when the user taps Journal Partner. switchTab('capture')
      // is a no-op when already on capture, so this is what actually exits
      // review/search/tag mode.
      if (this.timelineMode !== 'daily') this.restoreDailyMode();
      // Tapping the Journal Partner tab means "write something" — bring the
      // keyboard up (no-op on desktop / when the setting is off).
      this.focusInputOnOpen(true);
    });

    this.reviewTabBtn = this.makeTabBtn('shuffle', t('tab.review'), false);
    this.reviewTabBtn.addEventListener('click', () => {
      // No capture rebuild: entering the mode replaces the timeline anyway,
      // and a rebuild in flight would reset the mode back to `daily`.
      if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
      this.toggleTimelineMode('review');
    });

    // 收藏 — favorites list. Mirrors review: an inline sub-mode of the capture
    // pane, re-click returns to the daily timeline.
    this.favoritesTabBtn = this.makeTabBtn('heart', t('tab.favorites'), false);
    this.favoritesTabBtn.addEventListener('click', () => {
      if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
      this.toggleTimelineMode('favorites');
    });

    // 卡片 — the card box. Same shape as favorites: an inline sub-mode of the
    // capture pane, re-click returns to the daily timeline.
    this.cardsTabBtn = this.makeTabBtn('sticky-note', t('tab.cards'), false);
    this.cardsTabBtn.addClass('jp-cards-tab');
    this.containerEl.toggleClass('jp-cards-disabled', !this.plugin.settings.cardsEnabled);
    this.cardsTabBtn.addEventListener('click', () => {
      if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
      this.toggleTimelineMode('cards');
    });

    this.statsTabBtn = this.makeTabBtn('bar-chart-2', t('tab.stats'), false);
    this.statsTabBtn.addEventListener('click', () => this.switchTab('stats'));
    // Desktop opens these detail views from their own cards, not a tab list.
    for (const button of [this.reviewTabBtn, this.favoritesTabBtn, this.cardsTabBtn, this.statsTabBtn]) {
      button.addClass('jp-workspace-card-link');
    }

    // Search stays in the timeline toolbar on compact views; the desktop
    // sidebar also exposes it while stats are open.
    this.desktopSearchBtn = this.makeTabBtn('search', t('capture.searchNotes'), false);
    this.desktopSearchBtn.addClass('jp-desktop-search');
    this.desktopSearchBtn.addEventListener('click', () => {
      if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
      this.toggleTimelineMode('search');
    });
  }

  private makeTabBtn(icon: string, label: string, active: boolean): HTMLButtonElement {
    const btn = this.tabBarEl.createEl('button', {
      cls: `clickable-icon jp-tab-btn${active ? ' is-active' : ''}`,
      attr: { 'aria-label': label, 'aria-pressed': String(active), title: label },
    });
    const iconEl = btn.createSpan({ cls: 'jp-tab-btn-icon' });
    setIcon(iconEl, icon);
    btn.createSpan({ cls: 'jp-tab-btn-label', text: label });
    return btn;
  }

  /**
   * @param opts.skipCaptureRebuild — leave the capture pane's timeline alone.
   *   Used when the caller is about to replace it anyway (e.g. entering the
   *   favorites list), which avoids a wasted rebuild AND the race described in
   *   `setTimelineMode`.
   */
  private switchTab(tab: 'capture' | 'stats', opts: { skipCaptureRebuild?: boolean } = {}) {
    if (this.currentTab === tab) return;
    const prevTab = this.currentTab;
    this.currentTab = tab;

    if (tab === 'capture') {
      this.capturePaneEl.show();
      this.statsPaneEl.hide();
      this.composer?.inputCardEl.show();

      // Coming from stats — the timeline may be stale, rebuild it in daily mode
      if (prevTab !== 'capture' && !opts.skipCaptureRebuild) {
        void this.fullRebuild();
      }
    } else {
      // stats tab
      this.capturePaneEl.hide();
      this.statsPaneEl.show();
      this.composer?.inputCardEl.show();

      if (this.statsPaneEl.childElementCount === 0) {
        this.buildStatsPane();
      }
      void this.loadAllStats();
    }

    this.updateTabBtnStates();
    // Detail views replace the writing column while the right-side widgets
    // remain available, including the action for returning to daily notes.
    this.syncStatsExpanded();
    this.saveViewState();
  }

  /** Highlight the action for the current pane and timeline mode. */
  private updateTabBtnStates() {
    const isStats = this.currentTab === 'stats';
    const setActive = (button: HTMLButtonElement, active: boolean) => {
      button.toggleClass('is-active', active);
      button.setAttr('aria-pressed', String(active));
    };
    // A tag or a single day only narrows the daily stream; it is still "home".
    const filtered = this.timelineMode === 'tag' || this.timelineMode === 'date';
    setActive(this.captureTabBtn, !isStats && (this.timelineMode === 'daily' || filtered));
    setActive(this.reviewTabBtn, !isStats && this.timelineMode === 'review');
    setActive(this.searchTabBtn, !isStats && this.timelineMode === 'search');
    setActive(this.desktopSearchBtn, !isStats && this.timelineMode === 'search');
    setActive(this.favoritesTabBtn, !isStats && this.timelineMode === 'favorites');
    setActive(this.cardsTabBtn, !isStats && this.timelineMode === 'cards');
    setActive(this.statsTabBtn, isStats);
  }

  // ── Responsive (wide) layout ────────────────────────────────────────────
  //
  // Everything here measures the VIEW's width, never the window's: the same
  // browser window hosts a 320px sidebar leaf and a 1400px editor leaf, and
  // only the latter should get the two-column layout.

  /** Called on settings save so the toggle applies without reopening. */
  refreshLayoutNow(): void {
    this.applyResponsiveLayout();
  }

  private setupResponsiveLayout(): void {
    if (Platform.isMobile) return;

    // Primary signal: the leaf's own box. Note a ResizeObserver cannot cross
    // window realms — in a popout window it may never fire, which is why the
    // view's own `resize` event below is kept as a fallback.
    if (typeof ResizeObserver !== 'undefined') {
      this.layoutObserver = new ResizeObserver(() => this.scheduleLayoutUpdate());
      this.layoutObserver.observe(this.containerEl);
    }
    const win = this.containerEl.ownerDocument.defaultView;
    if (win) this.registerDomEvent(win, 'resize', () => this.scheduleLayoutUpdate());

    // Where the navigation lives is decided per layout pass (see
    // syncNavigation): it follows both the tier and the orientation setting.
    this.applyResponsiveLayout();
    // Refresh the calendar at day/month boundaries even when no note changes.
    let calendarDay = moment().format('YYYY-MM-DD');
    this.registerInterval(window.setInterval(() => {
      const day = moment().format('YYYY-MM-DD');
      if (day !== calendarDay) {
        calendarDay = day;
        this.applyEntryFilter();
        if (this.isWideLayout) this.paintSidePanel(false);
        this.paintRail();
      }
    }, 60_000));
  }

  /**
   * Coalesce resize signals into one layout pass per frame.
   *
   * A dragged divider fires the observer dozens of times per second; running a
   * class flip + child lookup on every callback is what made resizing feel
   * sticky.
   */
  private scheduleLayoutUpdate(): void {
    if (this.layoutRaf !== null) return;
    this.layoutRaf = window.requestAnimationFrame(() => {
      this.layoutRaf = null;
      this.applyResponsiveLayout();
    });
  }

  private applyResponsiveLayout(): void {
    // Mobile keeps the horizontal bar on top and never grows a rail.
    if (Platform.isMobile) return;
    const root = this.containerEl.children[1] as HTMLElement | undefined;
    if (!root) return;

    const tier = this.resolveTier();
    const wide = tier !== 'compact';
    this.syncNavigation(root, tier);
    // Bound the navigation's own scroller to this leaf, including short split
    // panes and popouts; the timeline's grid row may be much taller.
    if (root.clientHeight > 0) root.style.setProperty('--jp-workspace-height', `${root.clientHeight}px`);
    if (wide !== this.isWideLayout) {
      this.isWideLayout = wide;
      root.toggleClass('jp-layout-wide', wide);
      const journalLabel = wide ? t('workspace.journal') : t('tab.capture');
      this.captureTabBtn.querySelector('.jp-tab-btn-label')?.setText(journalLabel);
      this.captureTabBtn.setAttr('aria-label', journalLabel);
      this.captureTabBtn.title = journalLabel;
      if (wide) {
        // Planning leads the right column.
        if (this.sidePanelEl && this.sidePanelCardsEl) {
          this.sidePanelEl.insertBefore(this.planningEl, this.sidePanelCardsEl);
        }
        this.sidePanelEl?.show();
        // Cold start means reading every daily note. Give the input card its
        // first paint (and the focus) before doing that work.
        if (this.allTimeStats === null) this.scheduleSidePanelRefresh();
        else void this.refreshSidePanel();
      } else {
        this.planningHomeEl.appendChild(this.planningEl);
        this.sidePanelEl?.hide();
      }
      this.updateTabBtnStates();
    }
    if (tier !== this.layoutTier) {
      this.layoutTier = tier;
      root.toggleClass('jp-layout-full', tier === 'full');
      this.paintRail();
    }
    this.syncStatsExpanded();
  }

  /**
   * Put the navigation where the layout says it belongs: stacked in the left
   * rail once the view is wide enough to have one, on top of the single column
   * otherwise. The rail exists exactly when it carries the navigation; in the
   * full tier it also holds the calendar and the tag list.
   */
  private syncNavigation(root: HTMLElement, tier: LayoutTier): void {
    if (!this.railEl) return;
    const vertical = usesVerticalNav(tier);

    if (vertical) {
      if (this.tabBarEl.parentElement !== this.railEl) this.railEl.prepend(this.tabBarEl);
    } else if (this.tabBarEl.parentElement !== root) {
      root.insertBefore(this.tabBarEl, root.firstChild);
    }

    if (vertical) this.railEl.show();
    else this.railEl.hide();
    root.toggleClass('jp-has-rail', vertical);
    root.toggleClass('jp-nav-vertical', vertical);
    root.toggleClass('jp-nav-horizontal', !vertical);
  }

  private resolveTier(): LayoutTier {
    if (Platform.isMobile) return 'compact';
    if (this.plugin.settings.wideLayoutEnabled === false) return 'compact';
    // Hysteresis around each breakpoint. Without the band, parking the divider
    // right on a boundary makes the columns flicker on every pixel of movement.
    return resolveLayoutTier(
      this.containerEl.clientWidth,
      this.layoutTier,
      WIDE_LAYOUT_MIN_WIDTH,
      FULL_LAYOUT_MIN_WIDTH,
      WIDE_LAYOUT_HYSTERESIS,
    );
  }

  // ── Left rail (calendar · tags) ─────────────────────────────────────────

  /** Repaint the calendar and tag list from cached data — zero IO. */
  private paintRail(): void {
    if (this.layoutTier !== 'full' || !this.railCalEl || !this.railTagsEl) return;

    renderRailCalendar(
      this.railCalEl,
      {
        month: this.railMonth,
        today: moment().startOf('day'),
        selected: this.timelineMode === 'date' ? this.activeDate : null,
        countFor: key =>
          this.allYearStats.get(Number(key.slice(0, 4)))?.dailyMap.get(key)?.entryCount ?? 0,
      },
      {
        selectDate: date => this.showDate(date),
        shiftMonth: delta => {
          this.railMonth = this.railMonth.clone().add(delta, 'month');
          this.paintRail();
        },
      },
    );

    renderRailTags(
      this.railTagsEl,
      {
        tags: this.railTags ?? [],
        active: this.timelineMode === 'tag' ? this.activeTagFilter : null,
        expanded: this.railTagsExpanded,
        loading: this.railTags === null,
      },
      {
        selectTag: tag => {
          if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
          this.setTagFilter(tag);
        },
        toggleExpanded: () => {
          this.railTagsExpanded = !this.railTagsExpanded;
          this.paintRail();
        },
      },
    );
  }

  /**
   * Rescan tags a while after the last edit. The scan reads every daily note,
   * so it must not run on each save like the single-day stats update does.
   */
  private scheduleRailTagsRefresh(): void {
    if (this.layoutTier !== 'full') return;
    if (this.railTagsTimer !== null) window.clearTimeout(this.railTagsTimer);
    this.railTagsTimer = window.setTimeout(() => {
      this.railTagsTimer = null;
      void this.ensureDiaryTags();
    }, 5000);
  }

  // ── Single-day timeline mode ────────────────────────────────────────────

  /** Show only `date` in the timeline; picking the same day again clears it. */
  private showDate(date: moment.Moment): void {
    if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
    const day = date.clone().startOf('day');
    if (this.timelineMode === 'date' && this.activeDate?.isSame(day, 'day')) {
      this.restoreDailyMode();
      return;
    }
    this.activeDate = day;
    this.railMonth = day.clone().startOf('month');
    this.setTimelineMode('date');
  }

  private async loadDate(): Promise<void> {
    const date = this.activeDate;
    if (!date) return;
    this.timelineEl.empty();

    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    const file = getDailyNote(date, getAllDailyNotes());
    const entries = file instanceof TFile ? await this.readEntriesForFile(file) : [];
    // The user may have moved on while the note was being read.
    if (this.timelineMode !== 'date' || this.activeDate !== date) return;

    if (!(file instanceof TFile) || entries.length === 0) {
      this.renderTopLevelMessage(t('timeline.dateEmpty', { date: formatDate(date) }));
      return;
    }

    const day: DaySection = {
      date: date.clone(),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath: file.path,
    };
    day.scope.load();
    this.renderDayContent(day, entries);
    this.timelineEl.appendChild(day.el);
    this.days = [day];
    this.applyEntryFilter();
  }

  /** Reflect the active tag / day filter in the toolbar chip and the rail. */
  private syncFilterUi(): void {
    const label = this.timelineMode === 'tag' && this.activeTagFilter
      ? `#${this.activeTagFilter}`
      : this.timelineMode === 'date' && this.activeDate
        ? formatDate(this.activeDate)
        : '';
    this.filterChipEl?.toggle(label.length > 0);
    this.filterChipLabelEl?.setText(label);
    this.paintRail();
  }

  // ── View state (restored with the workspace layout) ─────────────────────

  /** The sidebar always opens on the daily stream; the home tab resumes. */
  protected persistsViewState(): boolean {
    return false;
  }

  /** Whether activating this leaf should move the caret into the input. */
  protected focusesOnActivate(): boolean {
    return true;
  }

  private currentViewState(): CaptureViewState {
    const mode = this.timelineMode;
    return {
      tab: this.currentTab,
      mode: mode === 'tag' || mode === 'date' || mode === 'favorites' || mode === 'cards' ? mode : 'daily',
      tag: mode === 'tag' ? this.activeTagFilter : null,
      date: mode === 'date' && this.activeDate ? this.activeDate.format('YYYY-MM-DD') : null,
      filter: this.entryFilter,
    };
  }

  getState(): Record<string, unknown> {
    const state = super.getState();
    return this.persistsViewState() ? { ...state, ...this.currentViewState() } : state;
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    if (!this.persistsViewState()) return;
    this.pendingState = parseViewState(state);
    if (this.opened) this.applyPendingState();
  }

  private saveViewState(): void {
    if (this.opened && this.persistsViewState()) this.app.workspace.requestSaveLayout();
  }

  private applyPendingState(): void {
    const next = this.pendingState;
    this.pendingState = null;
    if (!next) return;
    const now = this.currentViewState();

    if (next.filter !== now.filter) {
      this.entryFilter = next.filter;
      if (this.filterBtn) this.updateFilterBtn(this.filterBtn);
      this.applyEntryFilter();
    }
    if (next.tab === 'stats') {
      this.switchTab('stats');
    } else if (next.mode === 'tag' && next.tag) {
      if (now.mode !== 'tag' || now.tag !== next.tag) this.setTagFilter(next.tag);
    } else if (next.mode === 'date' && next.date) {
      if (now.mode !== 'date' || now.date !== next.date) this.showDate(moment(next.date, 'YYYY-MM-DD'));
    } else if (next.mode === 'favorites') {
      if (now.mode !== 'favorites') this.setTimelineMode('favorites');
    } else if (next.mode === 'cards' && this.plugin.settings.cardsEnabled) {
      if (now.mode !== 'cards') this.setTimelineMode('cards');
    }
  }

  /** Mark the detail state without hiding the right-side action cards. */
  private syncStatsExpanded(): void {
    const root = this.containerEl.children[1] as HTMLElement | undefined;
    if (!root) return;
    root.toggleClass('jp-stats-expanded', this.isWideLayout && this.currentTab === 'stats');
  }

  // ── Side panel (stats · favorites · random note) ────────────────────────

  /** Debounced repaint after a vault mutation; `file` enables an incremental update. */
  private scheduleSidePanelRefresh(file?: TFile): void {
    if (!this.isWideLayout) return;
    if (this.sidePanelTimer !== null) window.clearTimeout(this.sidePanelTimer);
    this.sidePanelTimer = window.setTimeout(() => {
      this.sidePanelTimer = null;
      void this.refreshSidePanel(file);
    }, 500);
  }

  private async refreshSidePanel(file?: TFile): Promise<void> {
    if (!this.isWideLayout || !this.sidePanelEl) return;
    if (this.sidePanelRendering) return;

    this.sidePanelRendering = true;
    try {
      // A single edited note only needs that day recomputed — a full re-scan
      // of the vault on every keystroke-triggered save would be far too costly.
      if (file && this.allTimeStats !== null) await this.applyIncrementalStats(file);

      if (this.allTimeStats === null) {
        this.paintSidePanel(true);
        await this.ensureStatsLoaded();
      }
      if (!this.randomPick) await this.refreshRandomPick(false);

      this.paintSidePanel(false);
    } finally {
      this.sidePanelRendering = false;
    }
  }

  /** Render the panel from whatever is cached right now — zero IO. */
  private paintSidePanel(loading: boolean): void {
    if (!this.sidePanelCardsEl) return;

    renderSidePanel(
      this.sidePanelCardsEl,
      {
        allTime: this.allTimeStats,
        yearStats: this.allYearStats,
        random: this.randomPick,
        randomIsFavorite: !!this.randomPick
          && this.isFavorite(this.randomPick.filePath, this.randomPick.entry.lineIndex),
        loading,
      },
      {
        openStats: () => this.switchTab('stats'),
        openDate: date => this.showDate(date),
        reroll: () => void this.rerollRandomPick(),
        renderRandom: el => this.renderRandomNote(el),
        toggleRandomFavorite: () => {
          const pick = this.randomPick;
          if (pick) void this.toggleFavorite(this.pickDay(pick), pick.entry);
        },
        shareRandom: () => {
          const pick = this.randomPick;
          if (pick) this.shareEntry(this.pickDay(pick), pick.entry);
        },
        openRandomNote: () => {
          const pick = this.randomPick;
          if (pick) void this.openEntryInNote(pick.filePath, pick.entry);
        },
        copyRandom: () => {
          if (this.randomPick) void this.copyEntry(this.randomPick.entry);
        },
      },
    );
    // The calendar's dots come from the same stats the panel just painted.
    this.paintRail();
  }

  private async rerollRandomPick(): Promise<void> {
    await this.refreshRandomPick(true);
    this.paintSidePanel(false);
  }

  /**
   * Render the pinned random note as Markdown, like a timeline entry: tags
   * filter the timeline, wikilinks open, images and audio embed. Each repaint
   * replaces the previous render's lifecycle so nothing leaks.
   */
  private renderRandomNote(el: HTMLElement): void {
    const pick = this.randomPick;
    if (this.randomScope) this.removeChild(this.randomScope);
    this.randomScope = null;
    if (!pick) return;
    const scope = this.addChild(new Component());
    this.randomScope = scope;
    void MarkdownRenderer.render(this.app, pick.entry.text, el, pick.filePath, scope)
      .then(() => {
        if (this.randomScope === scope) this.hookUpLinks(el, pick.filePath);
      });
  }

  // ── Stats loading (shared by the stats pane and the panel) ──────────────

  /** Ensure the all-time stats are in memory, loading them once if needed. */
  private async ensureStatsLoaded(): Promise<void> {
    if (this.allTimeStats !== null) return;
    // Another caller is already scanning: wait for it instead of painting the
    // still-empty stats (that showed zeros in the side panel).
    if (this.statsLoadPromise !== null) {
      await this.statsLoadPromise;
      return;
    }
    // `loadAllStats` paints into the stats pane body — build the (hidden)
    // scaffold first so it has somewhere to write when that tab was never opened.
    if (!this.statsBodyEl) this.buildStatsPane();
    await this.loadAllStats();
  }

  /** Drop cached stats after notes were created / deleted / renamed. */
  private invalidateStats(): void {
    this.allYearStats.clear();
    this.allTimeStats = null;
    this.scheduleSidePanelRefresh();
  }

  /**
   * Recompute ONE day and fold the delta into the year + all-time aggregates.
   *
   * The panel is repainted on every memo save; re-reading thousands of daily
   * notes each time (what `loadAllStats` does) would stall the view.
   */
  private async applyIncrementalStats(file: TFile): Promise<void> {
    if (this.statsLoading) return;

    let date: moment.Moment | null = null;
    try {
      date = getDateFromFile(file, 'day');
    } catch {
      return;
    }
    if (!date) return;

    const year = date.year();
    const key = date.format('YYYY-MM-DD');
    const ys = this.allYearStats.get(year);
    // A brand-new year isn't in the map yet — the next full load picks it up.
    if (!ys) return;

    let sectionText = '';
    try {
      const content = await this.app.vault.cachedRead(file);
      const section = findSection(
        content,
        this.plugin.settings.targetHeading,
        this.plugin.settings.headingLevel,
      );
      if (section) sectionText = content.slice(section.from, section.to);
    } catch (err) {
      console.error('[Journal Partner] incremental stats read failed', file.path, err);
      return;
    }

    const prev = ys.dailyMap.get(key);
    const next = buildDayStats(key, sectionText);
    ys.dailyMap.set(key, next);
    ys.totalEntries += next.entryCount - (prev?.entryCount ?? 0);
    ys.totalWords += next.wordCount - (prev?.wordCount ?? 0);
    ys.totalAudios += next.audioCount - (prev?.audioCount ?? 0);

    let writingDays = 0;
    for (const ds of ys.dailyMap.values()) {
      if (ds.entryCount > 0 || ds.wordCount > 0) writingDays++;
    }
    ys.writingDays = writingDays;

    this.allTimeStats = computeAllTimeStats([...this.allYearStats.values()]);
  }

  /**
   * Pin one random past entry in the panel.
   *
   * The pick is cached until the user re-rolls, otherwise every unrelated
   * repaint would shuffle the card under them. Candidate days come from the
   * stats map when it's warm, or from probing random notes like the "Random
   * Review" tab does. A re-roll avoids repeating the current pick.
   */
  private async refreshRandomPick(force: boolean): Promise<void> {
    if (this.randomPickLoading) return;
    if (this.randomPick && !force) return;

    this.randomPickLoading = true;
    const previous = this.randomPick;
    const isPrevious = (filePath: string, lineIndex: number) =>
      !!previous && previous.filePath === filePath && previous.entry.lineIndex === lineIndex;
    try {
      const today = moment().startOf('day');
      const notes = getAllDailyNotes();

      // Past days that have something written, per the stats already in memory.
      const candidates: string[] = [];
      for (const ys of this.allYearStats.values()) {
        for (const [key, ds] of ys.dailyMap) {
          if ((ds.entryCount > 0 || ds.wordCount > 0) && key < today.format('YYYY-MM-DD')) candidates.push(key);
        }
      }

      const attempts = 8;
      for (let i = 0; i < attempts; i++) {
        let file: TFile | null = null;
        let date: moment.Moment | null = null;

        if (candidates.length > 0) {
          date = moment(candidates[Math.floor(Math.random() * candidates.length)], 'YYYY-MM-DD');
          // getAllDailyNotes() is keyed by a UID (`day-<ISO time>`), not by
          // `YYYY-MM-DD`; look the note up the way the library expects.
          const candidateFile = getDailyNote(date, notes);
          if (candidateFile instanceof TFile) file = candidateFile;
        } else {
          const past = Object.values(notes).filter((f): f is TFile => {
            if (!(f instanceof TFile)) return false;
            const d = getDateFromFile(f, 'day');
            return !!d && d.isBefore(today, 'day');
          });
          if (past.length === 0) break;
          file = past[Math.floor(Math.random() * past.length)];
          date = getDateFromFile(file, 'day');
        }

        if (!file || !date || !date.isBefore(today, 'day')) continue;

        const entries = await this.readEntriesForFile(file);
        const fresh = entries.filter(e => !isPrevious(file.path, e.lineIndex));
        if (fresh.length === 0) continue;

        const entry = fresh[Math.floor(Math.random() * fresh.length)];
        this.randomPick = { date: date.clone().startOf('day'), filePath: file.path, entry };
        return;
      }

      // Keep showing the current note rather than blanking the card.
      this.randomPick = previous;
    } finally {
      this.randomPickLoading = false;
    }
  }

  /** Parse a note's journal entries, falling back to the loose parser. */
  private async readEntriesForFile(file: TFile): Promise<JournalEntry[]> {
    try {
      const content = await this.app.vault.cachedRead(file);
      const section = findSection(
        content,
        this.plugin.settings.targetHeading,
        this.plugin.settings.headingLevel,
      );
      if (!section) return [];
      const text = content.slice(section.from, section.to);
      const parsed = parseJournalEntries(text, getTimestampPattern(this.plugin.settings));
      if (parsed.length > 0) return parsed;
      return this.parseLooseEntries(text);
    } catch (err) {
      console.error('[Journal Partner] random note read failed', file.path, err);
      return [];
    }
  }

  // ── Favorites ────────────────────────────────────────────────────────────

  /** Whether the entry on `filePath` at `lineIndex` is currently favorited. */
  private isFavorite(filePath: string | null, lineIndex: number): boolean {
    if (!filePath) return false;
    const favs = this.plugin.settings.favorites;
    return favs.some(f => f.filePath === filePath && f.lineIndex === lineIndex);
  }

  /** Shared actions for timeline, search, favorites and review entries. */
  private addEntryActions(head: HTMLElement, day: DaySection, entry: JournalEntry): void {
    const actions = head.createDiv({ cls: 'jp-entry-actions' });
    const isFav = this.isFavorite(day.filePath, entry.lineIndex);
    const fav = actions.createEl('button', {
      cls: 'jp-entry-action jp-fav-icon' + (isFav ? ' is-active' : ''),
      attr: { type: 'button', 'aria-pressed': String(isFav) },
    });
    fav.setAttr('aria-label', isFav ? t('favorites.remove') : t('favorites.add'));
    fav.setAttr('title', isFav ? t('favorites.remove') : t('favorites.add'));
    fav.dataset.jpFavPath = day.filePath ?? '';
    fav.dataset.jpFavLine = String(entry.lineIndex);
    setIcon(fav, 'heart');
    fav.addEventListener('click', (evt: MouseEvent) => {
      evt.stopPropagation();
      void this.toggleFavorite(day, entry, fav);
    });
    for (const action of this.entryActions(day, entry)) {
      const button = actions.createEl('button', {
        cls: 'jp-entry-action',
        attr: { type: 'button', 'aria-label': action.label, title: action.label },
      });
      setIcon(button, action.icon);
      button.addEventListener('click', evt => {
        evt.stopPropagation();
        action.run();
      });
    }
  }

  private shareEntry(day: DaySection, entry: JournalEntry): void {
    new ShareCardModal(this.app, entry, day.date.format('YYYY-MM-DD'), day.filePath ?? '', {
      template: this.plugin.settings.shareCardTemplate,
      author: this.plugin.settings.shareCardAuthor,
    }, async preferences => {
      if (this.plugin.settings.shareCardTemplate === preferences.template
        && this.plugin.settings.shareCardAuthor === preferences.author) return;
      this.plugin.settings.shareCardTemplate = preferences.template;
      this.plugin.settings.shareCardAuthor = preferences.author;
      await this.plugin.saveSettings();
    }).open();
  }

  /** Add or remove `entry` from the favorites list and persist. */
  private async toggleFavorite(
    day: DaySection,
    entry: JournalEntry,
    heartEl?: HTMLElement,
  ): Promise<void> {
    try {
      await this.doToggleFavorite(day, entry, heartEl);
    } catch (err) {
      console.error('[Journal Partner] toggle favorite failed', err);
      new Notice(`Favorite failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async doToggleFavorite(
    day: DaySection,
    entry: JournalEntry,
    heartEl?: HTMLElement,
  ): Promise<void> {
    if (!day.filePath) {
      new Notice(t('favorites.toggleFailed'));
      return;
    }
    const favs = this.plugin.settings.favorites;
    const idx = favs.findIndex(f => f.filePath === day.filePath && f.lineIndex === entry.lineIndex);
    if (idx >= 0) {
      favs.splice(idx, 1);
      new Notice(t('favorites.removed'));
    } else {
      favs.push({
        filePath: day.filePath,
        date: day.date.format('YYYY-MM-DD'),
        lineIndex: entry.lineIndex,
        timestamp: entry.timestamp,
        text: entry.text,
        favoritedAt: Date.now(),
      });
      new Notice(t('favorites.added'));
    }
    await this.plugin.saveSettings();

    if (heartEl) {
      heartEl.toggleClass('is-active', this.isFavorite(day.filePath, entry.lineIndex));
      heartEl.setAttr('aria-label',
        this.isFavorite(day.filePath, entry.lineIndex) ? t('favorites.remove') : t('favorites.add'));
    }
    // Keep this and every other open capture view in sync.
    this.syncFavoritesAcrossViews();
  }

  /**
   * Re-sync every rendered heart in this view from current settings.
   * @param reloadBoard the list changed somewhere other than this view's
   *   favorites page, so a favorites page showing here reloads.
   */
  public refreshFavoriteHearts(reloadBoard = false): void {
    if (reloadBoard && this.timelineMode === 'favorites') void this.loadFavorites();
    this.containerEl.querySelectorAll<HTMLElement>('.jp-fav-icon').forEach(heart => {
      const path = heart.dataset.jpFavPath;
      const line = heart.dataset.jpFavLine;
      if (path === undefined || line === undefined) return;
      const isFav = this.isFavorite(path, Number(line));
      heart.toggleClass('is-active', isFav);
      heart.setAttr('aria-label', isFav ? t('favorites.remove') : t('favorites.add'));
      heart.setAttr('title', isFav ? t('favorites.remove') : t('favorites.add'));
      heart.setAttr('aria-pressed', String(isFav));
    });
    if (this.isWideLayout) this.paintSidePanel(false);
  }

  private async runSearch(query: string) {
    if (this.timelineMode !== 'search') return;

    // Version stamp — any newer call invalidates this one
    const version = ++this.searchVersion;
    this.loadingMore = false;

    this.disposeDays();
    this.timelineEl.empty();
    this.exhausted = false;
    this.searchFileQueue = [];
    this.searchCursor = 0;

    if (query.length === 0) {
      this.renderTopLevelMessage(t('timeline.searchInput'));
      return;
    }

    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    this.renderTopLevelMessage(t('timeline.searching'));

    // Build the sorted file queue (newest → oldest) once, then scan lazily
    this.buildFilteredScanQueue();

    if (this.searchVersion !== version) return;

    // Kick off the first batch — sentinel / intersection observer handles the rest
    await this.loadMoreFilteredScan();
  }

  /**
   * Scan the next batch of files in the filtered-scan queue and append
   * matching days. Shared by search mode (keyword) and tag mode (hashtag):
   * both lazily scan all daily notes newest→oldest and render matching
   * entries, so the user can keep scrolling to load more.
   */
  private async loadMoreFilteredScan(): Promise<void> {
    if ((this.timelineMode !== 'search' && this.timelineMode !== 'tag') || this.loadingMore) return;
    // No queue built yet — nothing to scan.
    if (this.searchFileQueue.length === 0) return;
    this.loadingMore = true;

    const version = this.searchVersion;
    const query = this.searchQuery;
    const lower = query.toLowerCase();
    const mode = this.timelineMode;
    const batchSize = 20;
    let found = 0;

    try {
      while (this.searchCursor < this.searchFileQueue.length && found < batchSize) {
        if (this.searchVersion !== version) return;

        const file = this.searchFileQueue[this.searchCursor++];
        const date = getDateFromFile(file, 'day');
        if (!date) continue;

        try {
          const content = await this.app.vault.cachedRead(file);
          if (this.searchVersion !== version || this.timelineMode !== mode) return;
          const section = findSection(
            content,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (!section) continue;
          const text = content.slice(section.from, section.to);
          const entries = parseJournalEntries(text, getTimestampPattern(this.plugin.settings));
          const matched = mode === 'search'
            ? entries.filter(e => this.entryMatchesQuery(e.text, lower))
            : entries.filter(e => this.entryTagsInclude(e.text, this.activeTagFilter));
          if (matched.length === 0) continue;

          // Remove the "搜索中…" / "筛选中…" placeholder on first hit.
          if (this.days.length === 0) this.timelineEl.empty();

          const day: DaySection = {
            date: date.clone().startOf('day'),
            el: createDiv({ cls: 'jp-timeline-day' }),
            scope: new Component(),
            filePath: file.path,
          };
          day.scope.load();
          this.renderSearchDayContent(day, matched, query);
          this.timelineEl.appendChild(day.el);
          this.days.push(day);
          found++;
        } catch {
          // skip unreadable files
        }
      }

      if (this.searchVersion !== version) return;

      if (this.searchCursor >= this.searchFileQueue.length) {
        this.exhausted = true;
        if (this.days.length === 0) {
          this.timelineEl.empty();
          this.renderTopLevelMessage(
            mode === 'tag'
              ? t('timeline.tagNoResults', { tag: this.activeTagFilter })
              : t('timeline.searchNoResults', { query }),
          );
        } else {
          this.markEndOfTimeline();
        }
      }
      // Re-apply the active filter to newly-appended rows (for the tag mode
      // this is a no-op since rows were already matched by tag).
      this.applyEntryFilter();
    } finally {
      if (this.searchVersion === version && this.timelineMode === mode) this.loadingMore = false;
    }
  }

  /** True when an entry's text carries the given tag (no `#` prefix). */
  private entryTagsInclude(text: string, tag: string | null): boolean {
    if (tag === null) return false;
    return extractTags(text).includes(tag);
  }

  /**
   * Check whether the searchable text of an entry contains the query.
   * Strips wiki-embeds and markdown image syntax before matching so that
   * file paths (e.g. "Recordings/2024-01-01_...m4a") don't cause false hits.
   */
  private entryMatchesQuery(text: string, lowerQuery: string): boolean {
    const stripped = text
      .replace(/!\[\[[^\]]*\]\]/g, '')  // remove ![[...]] embeds
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')  // remove ![alt](url) images
      .toLowerCase();
    return stripped.includes(lowerQuery);
  }

  /** Render search result entries with keyword highlight. */
  private renderSearchDayContent(day: DaySection, entries: JournalEntry[], query: string) {
    day.el.setAttr('data-date', day.date.format('YYYY-MM-DD'));
    day.el.toggleClass('jp-timeline-today', day.date.isSame(moment(), 'day'));
    const headerRow = day.el.createDiv({ cls: 'jp-timeline-entry jp-timeline-entry--header' });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    this.renderDateTitle(headerText, day.date);
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: this.countLabel(entries.length, 'search') });
    this.addOpenNoteBtn(headerCard, day);

    const sourcePath = day.filePath ?? '';
    const sorted = sortJournalEntries(entries, this.plugin.settings.sortOrder, getTimestampFormats(this.plugin.settings));

    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });
      row.addClass(entry.type === 'task' ? 'jp-entry-task' : 'jp-entry-memo');
      if (entry.type === 'task' && entry.completed) row.addClass('jp-task-completed');
      const entryTags = extractTags(entry.text);
      if (entryTags.length > 0) {
        row.setAttr('data-tags', entryTags.join(' '));
      }
      row.createDiv({ cls: 'jp-timeline-dot' });

      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      head.createSpan({ cls: 'jp-timestamp', text: entry.timestamp });
      this.addEntryActions(head, day, entry);

      const bubble = row.createDiv({ cls: 'jp-timeline-bubble jp-search-bubble' });
      // Render markdown first, then highlight keywords in the resulting DOM
      // text nodes. Empty query (tag mode) skips highlighting.
      void MarkdownRenderer.render(this.app, entry.text, bubble, sourcePath, day.scope).then(() => {
        if (query.length > 0) this.highlightKeyword(bubble, query);
        this.finishEntryRender(head, bubble, sourcePath);
      });

      const openMenu = (evt: MouseEvent) => {
        evt.preventDefault();
        this.openEntryMenu(evt, day, entry);
      };
      head.addEventListener('contextmenu', openMenu);
      bubble.addEventListener('contextmenu', openMenu);
    }
  }

  /** Walk DOM text nodes and wrap keyword occurrences in highlight spans. */
  private highlightKeyword(el: HTMLElement, query: string) {
    if (query.length === 0) return; // empty query would loop forever
    const lower = query.toLowerCase();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) nodes.push(node as Text);

    for (const textNode of nodes) {
      const text = textNode.nodeValue ?? '';
      const idx = text.toLowerCase().indexOf(lower);
      if (idx === -1) continue;

      const frag = createFragment();
      let cursor = 0;
      let pos = text.toLowerCase().indexOf(lower, cursor);
      while (pos !== -1) {
        if (pos > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, pos)));
        const mark = createEl('mark');
        mark.className = 'jp-search-highlight';
        mark.textContent = text.slice(pos, pos + query.length);
        frag.appendChild(mark);
        cursor = pos + query.length;
        pos = text.toLowerCase().indexOf(lower, cursor);
      }
      if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
      textNode.parentNode?.replaceChild(frag, textNode);
    }
  }


  // ── Habits ──────────────────────────────────────────────────────────────

  /** Create the pinned habit module (contents are painted by renderHabitBar). */
  private buildHabitBar(root: HTMLElement): void {
    this.habitBarEl = root.createDiv({ cls: 'jp-habit-bar' });
    void this.renderHabitBar();
  }

  /** Today's parsed journal entries — the source of truth for habit state. */
  private async readTodayEntries(): Promise<JournalEntry[]> {
    try {
      const file = getDailyNote(moment(), getAllDailyNotes());
      if (!file) return [];
      const content = await this.app.vault.cachedRead(file);
      const section = findSection(
        content,
        this.plugin.settings.targetHeading,
        this.plugin.settings.headingLevel,
      );
      if (!section) return [];
      return parseJournalEntries(
        content.slice(section.from, section.to),
        getTimestampPattern(this.plugin.settings),
      );
    } catch (err) {
      console.error('[Journal Partner] habit read failed', err);
      return [];
    }
  }

  /**
   * Repaint the pinned module from today's checkbox tasks. Completion is never
   * cached here: the journal checkbox is the single source of truth, so ticking
   * the box in the editor or in the timeline keeps this in sync automatically.
   */
  private async renderHabitBar(): Promise<void> {
    if (!this.habitBarEl) return;
    const habits = (this.plugin.settings.habits ?? []).filter(isHabitUsable);
    this.habitBarEl.empty();
    if (!this.plugin.settings.habitsEnabled || habits.length === 0) {
      this.habitBarEl.hide();
      this.updateHabitToggle(false, false);
      return;
    }

    const entries = await this.readTodayEntries();

    const allDone = habits.every(habit => isHabitDone(entries, habit));
    const visible = resolveHabitCardVisibility(
      this.habitVisibility,
      this.plugin.settings.habitAutoHideWhenDone,
      allDone,
    );
    this.updateHabitToggle(true, visible);
    if (!visible) {
      this.habitBarEl.hide();
      return;
    }
    this.habitBarEl.show();

    const header = this.habitBarEl.createDiv({ cls: 'jp-habit-header' });
    header.createDiv({ cls: 'jp-habit-title', text: t('habit.today') });
    const progress = header.createDiv({
      cls: allDone ? 'jp-habit-count is-complete' : 'jp-habit-count',
      attr: { role: 'status' },
    });
    if (allDone) setIcon(progress.createSpan({ cls: 'jp-habit-tick' }), 'check');
    progress.createSpan({
      text: t(allDone ? 'habit.allDone' : 'habit.progress', { count: habitProgress(entries, habits) }),
    });
    const items = this.habitBarEl.createDiv({ cls: 'jp-habit-items' });

    for (const habit of habits) {
      const done = isHabitDone(entries, habit);
      const btn = items.createEl('button', {
        cls: done ? 'jp-habit-item is-done' : 'jp-habit-item',
        attr: {
          'aria-label': t(done ? 'habit.markUndone' : 'habit.markDone', { label: habit.label }),
          'aria-pressed': String(done),
          title: habit.label,
        },
      });
      const iconEl = btn.createSpan({ cls: 'jp-habit-icon' });
      setIcon(iconEl, habit.icon || 'circle');
      btn.createSpan({ cls: 'jp-habit-label', text: habit.label });
      if (done) {
        const tick = btn.createSpan({ cls: 'jp-habit-tick' });
        setIcon(tick, 'check');
      }
      btn.addEventListener('click', runAsync(() => this.toggleHabit(habit)));
    }
  }

  /** Debounced repaint — vault modifies fire in bursts. */
  private scheduleHabitRefresh(): void {
    if (this.habitRefreshTimer !== null) window.clearTimeout(this.habitRefreshTimer);
    this.habitRefreshTimer = window.setTimeout(() => {
      this.habitRefreshTimer = null;
      void this.renderHabitBar();
    }, 150);
  }

  /**
   * Mirror the habit card's real visibility onto its toolbar icon. The icon is
   * hidden when there is nothing to toggle (module off, or no habits), but
   * stays available while the card is only folded away by auto-hide.
   */
  private updateHabitToggle(available: boolean, visible: boolean): void {
    const btn = this.habitToggleBtn;
    if (!btn) return;
    this.habitCardVisible = visible;
    if (available) btn.show();
    else btn.hide();
    const label = t(visible ? 'capture.hideHabits' : 'capture.showHabits');
    btn.setAttr('aria-label', label);
    btn.setAttr('title', label);
    btn.setAttr('aria-pressed', String(visible));
    btn.toggleClass('is-active', visible);
  }

  /** Mirror the TODO card's quick-toggle state; hidden while the module is off. */
  private updateTodoToggle(): void {
    const btn = this.todoToggleBtn;
    if (!btn) return;
    if (this.plugin.settings.todoEnabled) btn.show();
    else btn.hide();
    const label = t(this.todoVisibility ? 'capture.hideTodos' : 'capture.showTodos');
    btn.setAttr('aria-label', label);
    btn.setAttr('title', label);
    btn.setAttr('aria-pressed', String(this.todoVisibility));
    btn.toggleClass('is-active', this.todoVisibility);
  }

  /** Apply TODO settings without rebuilding the input or losing its draft. */
  public refreshTodayTodosNow(): void {
    this.todayTodos?.refreshNow();
    this.updateTodoToggle();
    if (this.timelineEl) this.applyEntryFilter();
  }

  /** Invalidate time-derived statistics when a format or recognition rule changes. */
  public refreshTimestampSettingsNow(): void {
    this.invalidateStats();
    this.scheduleStatsRefresh();
    void this.fullRebuild();
  }

  /** Repaint immediately — called by the settings tab when habit config changes. */
  public refreshHabitBarNow(): void {
    void this.renderHabitBar();
  }

  /**
   * Check the habit in, or undo it.
   *
   * - No entry today yet → append a completed task
   *   (`- [x] HH:MM #log/habit 早起`) so a timeline node appears.
   * - Entry exists → flip its checkbox in place, so repeated clicks don't pile
   *   up duplicate nodes.
   *
   * The frontmatter mirror is optional and only touched when the habit has a
   * property configured.
   */
  private async toggleHabit(habit: HabitConfig): Promise<void> {
    if (!appHasDailyNotesPluginLoaded()) {
      new Notice(t('notice.dailyNotesRequired'));
      return;
    }

    try {
      const entries = await this.readTodayEntries();
      const entry = findHabitEntry(entries, habit);
      const targetDone = entry?.completed !== true;

      if (entry) {
        const file = getDailyNote(moment(), getAllDailyNotes());
        if (!file) return;
        const content = await this.app.vault.read(file);
        const next = toggleTaskInSection(
          content,
          this.plugin.settings,
          entry.lineIndex,
          targetDone,
        );
        await this.writeFileWithEditor(file, next);
      } else {
        const payload = habitTaskPayload(habit, true);
        const ok = await this.plugin.writeToTodayJournal(payload);
        if (!ok) return;
      }

      await this.applyHabitFrontmatter(habit, targetDone);
      await this.renderHabitBar();
    } catch (err) {
      console.error('[Journal Partner] habit toggle failed', err);
      new Notice(t('habit.failed', { msg: err instanceof Error ? err.message : String(err) }));
    }
  }

  /**
   * Write `newContent` to `file`, keeping an open editor in step.
   *
   * Mirrors what the timeline checkbox toggle does inline: when today's note is
   * open, push the change through CodeMirror first so the visible buffer is not
   * left stale, then persist. Without this, checking a habit while journaling
   * would only show up after the editor reloads the file.
   */
  private async writeFileWithEditor(file: TFile, newContent: string): Promise<void> {
    this.app.workspace.iterateAllLeaves(leaf => {
      if (!(leaf.view instanceof MarkdownView)) return;
      if (leaf.view.file?.path !== file.path) return;
      const cm = (leaf.view.editor as unknown as { cm?: EditorView }).cm;
      if (!cm) return;
      cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: newContent } });
    });
    await this.app.vault.modify(file, newContent);
  }

  /**
   * Mirror the check-in into today's frontmatter, if the habit configured a
   * property. Uses Obsidian's `processFrontMatter` so the YAML is rewritten
   * safely rather than by string surgery.
   */
  private async applyHabitFrontmatter(habit: HabitConfig, done: boolean): Promise<void> {
    // Master switch off → check-ins never touch frontmatter, even for habits
    // that still carry a property from when the switch was on.
    if (!this.plugin.settings.habitMirrorFrontmatter) return;

    const field = habit.field.trim();
    if (field.length === 0) return;

    const file = getDailyNote(moment(), getAllDailyNotes());
    if (!file) return;

    try {
      await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        // Boolean by design: checked → true, unchecked → false. Never a number,
        // never a deleted key.
        fm[field] = done;
      });
    } catch (err) {
      console.error('[Journal Partner] habit frontmatter write failed', err);
      new Notice(t('habit.frontmatterFailed', { field }));
    }
  }

  private buildTimeline(root: HTMLElement) {
    this.timelineEl = root.createDiv({ cls: 'jp-timeline' });
    this.sentinelEl = root.createDiv({ cls: 'jp-timeline-sentinel' });
  }

  /**
   * Toolbar pinned (with the input card) above the timeline stream. Left: a
   * label identifying the stream. Right: quick toggles for the habit and TODO
   * cards, search + random-review tab switches and a filter dropdown (all
   * entries / only tasks / only memos).
   */
  private buildTimelineToolbar(root: HTMLElement) {
    const bar = root.createDiv({ cls: 'jp-timeline-toolbar' });
    this.timelineToolbarEl = bar;

    // Left — home button: click to return to the daily timeline
    const homeBtn = bar.createEl('button', {
      cls: 'jp-timeline-toolbar-label jp-timeline-toolbar-home',
      attr: { 'aria-label': t('capture.backToTimeline'), title: t('capture.backToTimeline') },
    });
    setIcon(homeBtn, 'history');
    homeBtn.createSpan({ text: t('timeline.home') });
    homeBtn.addEventListener('click', () => this.restoreDailyMode());

    // Names the tag or day the stream is narrowed to; click to clear it.
    this.filterChipEl = bar.createEl('button', {
      cls: 'jp-timeline-filter-chip',
      attr: { type: 'button', 'aria-label': t('capture.clearFilter'), title: t('capture.clearFilter') },
    });
    this.filterChipLabelEl = this.filterChipEl.createSpan();
    setIcon(this.filterChipEl.createSpan({ cls: 'jp-timeline-filter-chip-x' }), 'x');
    this.filterChipEl.addEventListener('click', () => this.restoreDailyMode());
    this.filterChipEl.hide();

    bar.createDiv({ cls: 'jp-timeline-toolbar-spacer' });

    // Right — action group: planning cards + search + random-review + filter
    const actions = bar.createDiv({ cls: 'jp-timeline-toolbar-actions' });

    // Planning cards — quick show/hide for the habit and TODO cards. Hidden
    // until the habit module reports that it has something to toggle.
    this.habitToggleBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn jp-timeline-habit-toggle',
      attr: { type: 'button' },
    });
    setIcon(this.habitToggleBtn, 'flame');
    this.habitToggleBtn.addEventListener('click', () => {
      // An explicit click wins over auto-hide until the view is reopened.
      this.habitVisibility = !this.habitCardVisible;
      void this.renderHabitBar();
    });
    this.updateHabitToggle(false, false);

    this.todoToggleBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn jp-timeline-todo-toggle',
      attr: { type: 'button' },
    });
    setIcon(this.todoToggleBtn, 'list-todo');
    this.todoToggleBtn.addEventListener('click', () => {
      this.todoVisibility = !this.todoVisibility;
      this.todayTodos?.setCardVisible(this.todoVisibility);
      this.updateTodoToggle();
    });
    this.updateTodoToggle();

    // X (Twitter) sync — click pulls today's posts into today's note;
    // right-click (or Ctrl+click on macOS) picks another date. Hidden until an
    // X username is set in settings.
    this.twitterSyncBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn jp-timeline-twitter-btn',
      attr: { type: 'button' },
    });
    drawXLogo(this.twitterSyncBtn);
    this.twitterSyncBtn.addEventListener('click', () => void this.runTwitterSyncToday());
    this.twitterSyncBtn.addEventListener('contextmenu', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.openTwitterSyncModal();
    });
    this.refreshTwitterButton();

    // 搜索日记 — toggles inline search mode
    this.searchTabBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn',
      attr: { 'aria-label': t('capture.searchNotes'), title: t('capture.searchNotes') },
    });
    setIcon(this.searchTabBtn, 'search');
    this.searchTabBtn.addEventListener('click', () => this.toggleTimelineMode('search'));

    const filterBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn jp-timeline-filter-btn',
      attr: { 'aria-label': t('capture.filter'), title: t('capture.filter') },
    });
    this.filterBtn = filterBtn;
    this.updateFilterBtn(filterBtn);
    filterBtn.addEventListener('click', (evt) => {
      const menu = new Menu();
      const opts: Array<{ key: 'all' | 'task' | 'memo'; label: string; icon: string }> = [
        { key: 'all', label: t('capture.filterAll'), icon: 'list' },
        { key: 'task', label: t('capture.filterTask'), icon: 'square-check' },
        { key: 'memo', label: t('capture.filterMemo'), icon: 'sticky-note' },
      ];
      for (const o of opts) {
        menu.addItem((item) =>
          item
            .setTitle(o.label)
            .setIcon(o.icon)
            .setChecked(this.entryFilter === o.key)
            .onClick(() => {
              this.entryFilter = o.key;
              this.updateFilterBtn(filterBtn);
              this.applyEntryFilter();
              this.saveViewState();
            }),
        );
      }
      menu.showAtMouseEvent(evt);
    });

    // Tag filter — its own button + menu so tag filtering is discoverable
    // independently of the task/memo type filter.
    this.tagFilterBtn = actions.createEl('button', {
      cls: 'jp-timeline-toolbar-btn jp-timeline-tagfilter-btn',
      attr: { 'aria-label': t('capture.filterByTag'), title: t('capture.filterByTag') },
    });
    setIcon(this.tagFilterBtn, 'tag');
    this.updateTagFilterBtn();
    this.tagFilterBtn.addEventListener('click', (evt) => {
      const menu = new Menu();

      // Group 1: preset tags configured in settings.
      const presetTags = this.collectPresetTags();
      const diaryTags = this.collectDiaryTags();

      const addTagItem = (tag: string) => {
        menu.addItem((item) =>
          item
            .setTitle(`#${tag}`)
            .setIcon('tag')
            .setChecked(this.activeTagFilter === tag)
            .onClick(() => {
              this.setTagFilter(tag);
            }),
        );
      };

      if (presetTags.length > 0) {
        for (const tag of presetTags) addTagItem(tag);
      }
      // Diary-derived tags only shown when they're not already in presets
      // (a tag in both groups would be redundant). A separator line splits
      // the two groups visually.
      if (diaryTags.length > 0) {
        menu.addSeparator();
        for (const tag of diaryTags) addTagItem(tag);
      }
      if (presetTags.length === 0 && diaryTags.length === 0) {
        menu.addItem((item) =>
          item
            .setTitle(t('capture.noTags'))
            .setIcon('tag')
            .setDisabled(true),
        );
      }

      // When a tag filter is active, offer a way back to the full timeline.
      if (this.activeTagFilter !== null) {
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle(t('capture.clearTagFilter'))
            .setIcon('x')
            .onClick(() => {
              this.activeTagFilter = null;
              this.updateTagFilterBtn();
              this.restoreDailyMode();
            }),
        );
      }

      menu.showAtMouseEvent(evt);
    });
  }

  /** Preset tags from settings (no `#` prefix), sorted. */
  private collectPresetTags(): string[] {
    const out = new Set<string>();
    for (const tag of this.plugin.settings.presetTags ?? []) {
      const t = tag.trim().replace(/^#/, '');
      if (t.length > 0) out.add(t);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Tags actually used in the currently-rendered timeline (from rows'
   * `data-tags`), excluding any that are already covered by preset tags,
   * sorted. This is the "from the journal" group in the tag menu.
   *
   * When the full-vault scan (`ensureDiaryTags`) has completed, its cache is
   * used so the menu reflects every daily note, not just the days currently
   * rendered in the scrolling timeline.
   */
  /**
   * The "from the journal" tags shown in the tag menu — a ranked shortlist,
   * not every historical tag. Uses the full-vault scan cache when ready:
   * union of the most-frequently-used and most-recently-used tags (up to
   * `maxDiaryTagsShown`). While the cache isn't ready, falls back to tags on
   * the currently-rendered rows and kicks off the full scan for next time.
   */
  private collectDiaryTags(): string[] {
    const preset = new Set(this.collectPresetTags());

    if (this.diaryTagsCache) {
      const entries = [...this.diaryTagsCache.entries()]
        .filter(([tag]) => tag.length > 0 && !preset.has(tag));

      // Rank by frequency, then by recency (both directions preserved).
      const byFreq = [...entries].sort((a, b) => {
        const c = b[1].count - a[1].count;
        return c !== 0 ? c : a[1].lastUsed - b[1].lastUsed;
      });
      const byRecent = [...entries].sort((a, b) => {
        const c = a[1].lastUsed - b[1].lastUsed;
        return c !== 0 ? c : b[1].count - a[1].count;
      });

      // Keep the top half from each ranking so both frequent AND recent tags
      // surface, then fill any remaining slots from the frequency list.
      const ranked = new Set<string>();
      const half = Math.ceil(this.maxDiaryTagsShown / 2);
      for (const [tag] of byFreq.slice(0, half)) ranked.add(tag);
      for (const [tag] of byRecent.slice(0, half)) ranked.add(tag);
      for (const [tag] of byFreq) {
        if (ranked.size >= this.maxDiaryTagsShown) break;
        ranked.add(tag);
      }
      // Preserve ranking order (frequent/recent first) — an alphabetical sort
      // would bury the tags the user actually uses.
      return [...ranked];
    }

    // Cache not ready — fallback to what's rendered, then trigger the scan.
    const out = new Set<string>();
    this.timelineEl.querySelectorAll<HTMLElement>('[data-tags]').forEach(row => {
      const raw = row.getAttribute('data-tags');
      if (!raw) return;
      for (const t of raw.split(/\s+/)) {
        if (t.length > 0 && !preset.has(t)) out.add(t);
      }
    });
    void this.ensureDiaryTags();
    return [...out].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Scan every daily note's Journal section and collect every tag found
   * (preset tags included — the tag menu filters them out itself). Async — reads each file via `cachedRead`. Each tag
   * records its total usage count and how recently it was last used (0 =
   * today), so the menu can rank frequent/recent tags. Results are cached in
   * `diaryTagsCache`; the cache is reset when a daily note changes.
   */
  private async ensureDiaryTags(): Promise<void> {
    if (this.diaryTagsLoading) return;
    if (!appHasDailyNotesPluginLoaded()) return;

    this.diaryTagsLoading = true;
    try {
      const collected = new Map<string, { count: number; lastUsed: number }>();
      const today = moment().startOf('day');

      const allNotes = getAllDailyNotes();
      for (const file of Object.values(allNotes)) {
        if (!(file instanceof TFile)) continue;
        // Days since this note was written — used as the tag's "recency".
        const date = getDateFromFile(file, 'day');
        const daysAgo = date ? today.diff(date.startOf('day'), 'days') : Infinity;
        try {
          const content = await this.app.vault.cachedRead(file);
          const section = findSection(
            content,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (!section) continue;
          for (const tag of extractTags(content.slice(section.from, section.to))) {
            const stat = collected.get(tag);
            if (stat) {
              stat.count++;
              if (daysAgo < stat.lastUsed) stat.lastUsed = daysAgo;
            } else {
              collected.set(tag, { count: 1, lastUsed: daysAgo });
            }
          }
        } catch {
          // skip unreadable files
        }
      }
      this.diaryTagsCache = collected;
      this.railTags = sortRailTags([...collected].map(([tag, stat]) => ({ tag, count: stat.count })));
      this.paintRail();
    } catch (err) {
      console.error('[Journal Partner] scan diary tags failed', err);
    } finally {
      this.diaryTagsLoading = false;
    }
  }

  /** Drop the diary-tag cache so the next tag-menu open rescans the vault. */
  private invalidateDiaryTags() {
    this.diaryTagsCache = null;
    // The rail shows tags permanently, so it cannot wait for a menu to open.
    this.scheduleRailTagsRefresh();
  }

  /** Sync the tag-filter button's active styling with `activeTagFilter`. */
  private updateTagFilterBtn() {
    this.tagFilterBtn.toggleClass('is-active', this.activeTagFilter !== null);
    const label = t('capture.filterByTag') + (this.activeTagFilter ? ` · #${this.activeTagFilter}` : '');
    this.tagFilterBtn.setAttr('title', label);
    this.tagFilterBtn.setAttr('aria-label', label);
  }

  /** Sync the filter button's icon + active styling with `entryFilter`. */
  private updateFilterBtn(btn: HTMLElement) {
    const icon = this.entryFilter === 'task'
      ? 'square-check'
      : this.entryFilter === 'memo'
        ? 'sticky-note'
        : 'filter';
    btn.empty();
    setIcon(btn, icon);
    btn.toggleClass('is-active', this.entryFilter !== 'all');
  }

  /**
   * Apply the current filters across all rendered days.
   *
   * Type filter (task/memo) is presentational via a class on the timeline
   * root — CSS hides the non-matching rows. The tag filter needs to match by
   * value, so it toggles `display` per-row in JS and hides any day that ends
   * up with no visible rows (checked via the day header's sibling rows).
   *
   * Both compose: a row is visible only if it survives the type filter AND
   * (no tag filter, or it carries the active tag).
   */
  private applyEntryFilter() {
    this.timelineEl.toggleClass('jp-filter-task', this.entryFilter === 'task');
    this.timelineEl.toggleClass('jp-filter-memo', this.entryFilter === 'memo');
    this.timelineEl.toggleClass('jp-hide-completed-today', !this.plugin.settings.todoShowCompleted);
    const today = moment().format('YYYY-MM-DD');

    // Tag hiding only applies in tag-filter mode. In daily mode the active tag
    // is stale (the user left the tag view) and must NOT hide rows — the full
    // timeline is restored via restoreDailyMode which clears nothing here.
    const tag = this.timelineMode === 'tag' ? this.activeTagFilter : null;
    this.timelineEl.querySelectorAll<HTMLElement>('.jp-timeline-day').forEach(dayEl => {
      const isToday = dayEl.getAttribute('data-date') === today;
      dayEl.toggleClass('jp-timeline-today', isToday);
      const rows = Array.from(dayEl.querySelectorAll<HTMLElement>('.jp-timeline-entry'));
      let visibleCount = 0;
      for (const row of rows) {
        if (row.classList.contains('jp-timeline-entry--header')) continue;
        // Type filter already handled by CSS — but we still need to know if
        // the row survives it for the day-level hide. Match what CSS does:
        const hiddenByType =
          (this.entryFilter === 'task' && !row.classList.contains('jp-entry-task')) ||
          (this.entryFilter === 'memo' && !row.classList.contains('jp-entry-memo'));
        const hiddenByTag =
          tag !== null &&
          (row.getAttribute('data-tags')?.split(/\s+/).includes(tag) ?? false) === false;

        const hiddenByCompleted = isToday && !this.plugin.settings.todoShowCompleted
          && row.classList.contains('jp-entry-task') && row.classList.contains('jp-task-completed');
        const hidden = hiddenByType || hiddenByTag || hiddenByCompleted;
        row.style.display = hidden ? 'none' : '';
        if (!hidden) visibleCount++;
      }
      // Hide the whole day when no entry row survives, so a bare date header
      // doesn't float with nothing beneath it.
      dayEl.style.display = visibleCount === 0 ? 'none' : '';
    });
  }

  /**
   * Toolbar search/review buttons toggle between the three timeline modes.
   * Clicking the active mode's button returns to the daily timeline; clicking
   * the other replaces the current snapshot mode. In review mode, re-clicking
   * the dice re-rolls to another random day.
   */
  private toggleTimelineMode(mode: 'search' | 'review' | 'favorites' | 'cards') {
    if (mode === 'cards' && !this.plugin.settings.cardsEnabled) return;
    if (this.timelineMode === mode) {
      if (mode === 'review') {
        void this.loadReview();
      } else {
        this.restoreDailyMode();
      }
      return;
    }
    this.setTimelineMode(mode);
  }

  /** Transition the capture timeline into `mode`, replacing any prior one. */
  private setTimelineMode(mode: 'daily' | 'search' | 'tag' | 'review' | 'favorites' | 'date' | 'cards') {
    const prev = this.timelineMode;
    this.timelineMode = mode;
    this.syncReviewChrome();
    if (mode !== 'date') this.activeDate = null;
    // The favorites page is a reading surface: no composer or stream toolbar.
    (this.containerEl.children[1] as HTMLElement | undefined)?.toggleClass('jp-mode-favorites', mode === 'favorites');

    this.inlineSearchBarEl.toggle(mode === 'search');

    // In snapshot modes (review/search/favorites) the capture tab button steps
    // aside so only the active mode's button stays lit.
    this.updateTabBtnStates();
    this.syncFilterUi();
    this.saveViewState();
    // On the Cards tab, what is typed is a card.
    if (prev !== mode) this.composer?.followCardsTab(mode === 'cards');

    if (prev === 'search' && this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }

    this.disposeDays();
    this.timelineEl.empty();
    this.restoreSentinel();

    if (mode === 'daily') {
      // Leaving tag-filter mode clears the stale filter so the full timeline
      // shows and the tag button de-highlights. (setTagFilter's toggle path
      // also clears it — this is idempotent.)
      if (prev === 'tag' && this.activeTagFilter !== null) {
        this.activeTagFilter = null;
        this.updateTagFilterBtn();
      }
      this.nextProbeDate = moment().startOf('day').subtract(1, 'day');
      this.exhausted = false;
      this.loadingMore = false;
      void this.fullRebuild();
    } else if (mode === 'search') {
      this.exhausted = false;
      this.searchFileQueue = [];
      this.searchCursor = 0;
      this.searchVersion++;
      this.searchQuery = '';
      this.inlineSearchInputEl.value = '';
      this.renderTopLevelMessage(t('timeline.searchInput'));
      window.setTimeout(() => this.inlineSearchInputEl.focus(), 50);
    } else if (mode === 'tag') {
      // Tag-filter mode: lazily scan all daily notes for the active tag.
      this.exhausted = false;
      this.loadingMore = false;
      this.searchFileQueue = [];
      this.searchCursor = 0;
      // Bump the version so any in-flight scan is invalidated.
      this.searchVersion++;
      this.buildFilteredScanQueue();
      this.renderTopLevelMessage(t('timeline.filteringTag', { tag: this.activeTagFilter }));
      void this.loadMoreFilteredScan();
    } else if (mode === 'review') {
      // review — a single random day, no infinite scroll
      this.exhausted = true;
      this.loadingMore = false;
      void this.loadReview();
    } else if (mode === 'date') {
      // date — one chosen day, no infinite scroll
      this.exhausted = true;
      this.loadingMore = false;
      void this.loadDate();
    } else if (mode === 'cards') {
      // cards — the card box, paginated by its own "show more"
      this.exhausted = true;
      this.loadingMore = false;
      void this.loadCards();
    } else {
      // favorites — flat list of favorited entries, no infinite scroll
      this.exhausted = true;
      this.loadingMore = false;
      void this.loadFavorites();
    }
  }

  /**
   * Build the newest→oldest queue of all daily notes, used by both search and
   * tag-filter lazy scans.
   */
  private buildFilteredScanQueue() {
    const allNotes = getAllDailyNotes();
    const queue: Array<{ date: moment.Moment; file: TFile }> = [];
    for (const file of Object.values(allNotes)) {
      if (!(file instanceof TFile)) continue;
      const date = getDateFromFile(file, 'day');
      if (date) queue.push({ date: date.clone().startOf('day'), file });
    }
    queue.sort((a, b) => (a.date.isBefore(b.date) ? 1 : -1));
    this.searchFileQueue = queue.map(q => q.file);
  }

  /**
   * Enter tag-filter mode for `tag` (no `#` prefix). Re-selecting the same
   * tag returns to the daily timeline (toggle behaviour).
   */
  private setTagFilter(tag: string) {
    if (this.timelineMode === 'tag' && this.activeTagFilter === tag) {
      // Toggling the same tag off → back to daily.
      this.activeTagFilter = null;
      this.updateTagFilterBtn();
      this.restoreDailyMode();
      return;
    }
    this.activeTagFilter = tag;
    this.updateTagFilterBtn();
    this.setTimelineMode('tag');
  }

  /** Return the capture timeline to the normal daily stream. */
  private restoreDailyMode() {
    this.setTimelineMode('daily');
  }

  /**
   * The random-review page is for reading: the composer card and the two
   * planning cards (habits + today's TODO) fold away so only the random day's
   * notes remain. Every other mode brings them back.
   *
   * A root class does the hiding instead of inline `display`: the composer and
   * both cards manage their own visibility elsewhere, and the planning wrapper
   * is moved between the compact column and the desktop side panel, so a CSS
   * rule keeps working across all of those paths.
   */
  private syncReviewChrome(): void {
    const root = this.containerEl.children[1] as HTMLElement | undefined;
    root?.toggleClass('jp-review-reading', this.timelineMode === 'review');
  }

  /** Build the inline search bar shown above the toolbar in search mode. */
  private buildInlineSearchBar(root: HTMLElement) {
    const bar = root.createDiv({ cls: 'jp-timeline-inline-search' });
    this.inlineSearchBarEl = bar;
    bar.hide();

    const icon = bar.createSpan({ cls: 'jp-inline-search-icon' });
    setIcon(icon, 'search');

    this.inlineSearchInputEl = bar.createEl('input', {
      cls: 'jp-inline-search-input',
      attr: { placeholder: t('timeline.searchPlaceholder'), type: 'text' },
    });
    this.inlineSearchInputEl.addEventListener('input', () => {
      const q = this.inlineSearchInputEl.value;
      this.searchQuery = q;
      if (this.searchDebounceTimer !== null) window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = window.setTimeout(() => {
        this.searchDebounceTimer = null;
        void this.runSearch(q.trim());
      }, 300);
    });
  }

  /**
   * Floating "back to top" button. Appended to the capture pane, hidden until
   * the user scrolls the stream down past a threshold, then fades in. Click
   * smooth-scrolls back to the top (today's entries).
   */
  private setupScrollTopButton() {
    const btn = this.capturePaneEl.createEl('button', {
      cls: 'jp-scroll-top-btn',
      attr: { 'aria-label': t('capture.backToTop'), title: t('capture.backToTop') },
    });
    setIcon(btn, 'arrow-up');
    btn.addEventListener('click', () => {
      const scroller = this.containerEl.children[1] as HTMLElement;
      scroller.scrollTo({ top: 0, behavior: 'smooth' });
    });
    this.scrollTopBtnEl = btn;

    const scroller = this.containerEl.children[1] as HTMLElement;
    if (!scroller) return;
    const onScroll = () => {
      const visible = scroller.scrollTop > 240;
      btn.toggleClass('is-visible', visible);
    };
    this.registerDomEvent(scroller, 'scroll', onScroll);
    onScroll();
  }


  // ── Behaviour ───────────────────────────────────────────────────────────

  private scheduleFullRebuild() {
    // Search/review render snapshots — a full rebuild would wipe the query or
    // the random day. Only rebuild in daily mode.
    if (this.timelineMode !== 'daily') return;
    if (this.rerenderTimer !== null) return;
    this.rerenderTimer = window.setTimeout(() => {
      this.rerenderTimer = null;
      void this.fullRebuild();
    }, 80);
  }

  private scheduleDayRefresh(day: DaySection) {
    // Light debounce per modify burst — Obsidian fires modify multiple times
    // for a single edit. 80ms is enough to coalesce.
    const key = this.dayRefreshKey(day);
    const pending = this.pendingDayRefresh.get(key);
    if (pending !== undefined) window.clearTimeout(pending);
    const timer = window.setTimeout(() => {
      this.pendingDayRefresh.delete(key);
      void this.refreshDay(day);
    }, 80);
    this.pendingDayRefresh.set(key, timer);
  }

  private dayRefreshKey(day: DaySection): string {
    return day.filePath ?? day.date.format('YYYY-MM-DD');
  }

  /** Drop a scheduled refresh for `day` (its content is re-read right now). */
  private cancelDayRefresh(day: DaySection): void {
    const key = this.dayRefreshKey(day);
    const pending = this.pendingDayRefresh.get(key);
    if (pending === undefined) return;
    window.clearTimeout(pending);
    this.pendingDayRefresh.delete(key);
  }

  /** Remember that this view just wrote `path` itself. */
  private markOwnWrite(path: string): void {
    this.ownWritePaths.set(path, Date.now());
  }

  /** True while the `modify` echo of our own write to `path` may still arrive. */
  private isOwnWrite(path: string): boolean {
    const at = this.ownWritePaths.get(path);
    if (at === undefined) return false;
    if (Date.now() - at < 2000) return true;
    this.ownWritePaths.delete(path);
    return false;
  }

  /**
   * Re-read today's note right after the composer wrote an entry.
   *
   * Relying on the vault `modify` event alone left the timeline stale: the day
   * may not be loaded yet, and when today's note is open in an editor the
   * debounced refresh can read a buffer that hasn't caught up with the write.
   * Reading the file we just wrote makes the new entry show up immediately.
   */
  private async refreshTodayAfterSubmit(): Promise<void> {
    const today = this.days.find(day => day.date.isSame(moment(), 'day'));
    if (!today) {
      await this.fullRebuild();
      return;
    }
    if (today.filePath) this.markOwnWrite(today.filePath);
    this.cancelDayRefresh(today);
    await this.refreshDay(today, { fromDisk: true });
  }

  // ── Full rebuild ────────────────────────────────────────────────────────

  async fullRebuild(): Promise<void> {
    this.refreshTodayTodosNow();
    // A full rebuild always restores the daily timeline — search/review are
    // snapshots that are cleared by setTimelineMode instead.
    this.timelineMode = 'daily';
    this.syncReviewChrome();
    this.activeDate = null;
    (this.containerEl.children[1] as HTMLElement | undefined)?.removeClass('jp-mode-favorites');
    this.updateTabBtnStates();
    this.syncFilterUi();
    this.inlineSearchBarEl.hide();
    if (this.searchDebounceTimer !== null) {
      window.clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    this.searchQuery = '';
    this.searchFileQueue = [];
    this.searchCursor = 0;

    this.disposeDays();
    this.timelineEl.empty();

    // No-plugin guard
    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      this.exhausted = true;
      return;
    }

    // Reset scroll-window state
    this.nextProbeDate = moment().startOf('day').subtract(1, 'day');
    this.exhausted = false;
    this.loadingMore = false;

    // Always render today first (non-empty or not — gives users a stable
    // anchor and shows the "no entries yet" hint).
    const today = moment().startOf('day');
    const todayDay = await this.buildDaySection(today, /* allowEmpty */ true);
    if (todayDay) {
      this.timelineEl.appendChild(todayDay.el);
      this.days.push(todayDay);
    }

    // Then load the first batch of historical non-empty days.
    await this.loadMore();
    // Habit state comes from today's journal, so repaint it with the rebuild.
    void this.renderHabitBar();
    // Re-apply the active filter to freshly-rendered rows (in-DOM display
    // state is lost on rebuild).
    this.applyEntryFilter();
  }

  /**
   * Probe `probeWindow` calendar days backwards looking for non-empty
   * journal sections, append any matches to the timeline. Updates
   * `nextProbeDate` and may flip `exhausted`.
   */
  private async loadMore(): Promise<void> {
    if (this.timelineMode === 'search' || this.timelineMode === 'tag') {
      await this.loadMoreFilteredScan();
      return;
    }
    if (this.timelineMode === 'review' || this.timelineMode === 'favorites' || this.timelineMode === 'cards') {
      // Review renders a single random day; favorites a flat list; cards their
      // own paginated box — nothing to load incrementally.
      this.exhausted = true;
      return;
    }
    if (this.loadingMore || this.exhausted) return;
    this.loadingMore = true;

    try {
      let probed = 0;
      const today = moment().startOf('day');

      while (probed < this.probeWindow) {
        // Floor on lookback window
        if (today.diff(this.nextProbeDate, 'days') > this.maxLookbackDays) {
          this.exhausted = true;
          break;
        }

        const date = this.nextProbeDate.clone();
        this.nextProbeDate = this.nextProbeDate.clone().subtract(1, 'day');
        probed++;

        const day = await this.buildDaySection(date, /* allowEmpty */ false);
        if (day) {
          this.timelineEl.appendChild(day.el);
          this.days.push(day);
        }
      }

      if (this.exhausted) {
        this.markEndOfTimeline();
      }
      // Re-apply the active filter to newly-appended rows.
      this.applyEntryFilter();
    } finally {
      this.loadingMore = false;
    }
  }

  /**
   * Build a day section element + scope for the given date.
   * Returns null when the day has no content and `allowEmpty` is false.
   */
  private async buildDaySection(
    date: moment.Moment,
    allowEmpty: boolean,
  ): Promise<DaySection | null> {
    let file: TFile | null = null;
    try {
      file = getDailyNote(date, getAllDailyNotes());
    } catch (err) {
      console.error('[Journal Partner] daily note resolve failed', err);
    }

    let entries: JournalEntry[] = [];
    if (file) {
      try {
        const content = this.findTimelineEditor(file)?.getValue() ?? await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (section) {
          const text = content.slice(section.from, section.to);
          entries = parseJournalEntries(text, getTimestampPattern(this.plugin.settings));
        }
      } catch (err) {
        console.error('[Journal Partner] read failed', err);
      }
    }

    if (entries.length === 0 && !allowEmpty) {
      return null;
    }

    const day: DaySection = {
      date: date.clone(),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath: file?.path ?? null,
    };
    day.scope.load();

    this.renderDayContent(day, entries);
    return day;
  }

  /** Use the same live buffer as TODO, including edits not yet saved by Obsidian. */
  private findTimelineEditor(file: TFile): Editor | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file?.path === file.path) return active.editor;
    let editor: Editor | null = null;
    this.app.workspace.iterateAllLeaves(leaf => {
      if (!editor && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) {
        editor = leaf.view.editor;
      }
    });
    return editor;
  }

  /** Refresh just one day's section in place (used on vault.modify). */
  private async refreshDay(day: DaySection, opts: { fromDisk?: boolean } = {}): Promise<void> {
    // Skip re-render if this file is being modified by our task toggle
    if (day.filePath && this.taskModifyingFiles.has(day.filePath)) {
      return;
    }

    let entries: JournalEntry[] = [];
    let file: TFile | null = null;
    try {
      file = getDailyNote(day.date, getAllDailyNotes());
      if (file) {
        // `fromDisk` is for a note this view just wrote: the file already holds
        // the new text, while an open editor may still show the old buffer.
        const content = opts.fromDisk
          ? await this.app.vault.read(file)
          : this.findTimelineEditor(file)?.getValue() ?? await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        if (section) {
          const text = content.slice(section.from, section.to);
          entries = parseJournalEntries(text, getTimestampPattern(this.plugin.settings));
          const loose = this.timelineMode === 'review' || this.timelineMode === 'date';
          if (loose && entries.length === 0) entries = this.parseLooseEntries(text);
        }
      }
    } catch (err) {
      console.error('[Journal Partner] day refresh failed', err);
    }

    // Reset the day's lifecycle scope and DOM
    day.scope.unload();
    day.scope = new Component();
    day.scope.load();
    day.filePath = file?.path ?? day.filePath;
    day.el.empty();

    this.renderDayContent(day, entries);
    // Fresh rows carry no in-DOM filter state — re-apply so a day refreshed
    // while a tag filter is active doesn't leak hidden/shown rows.
    this.applyEntryFilter();
  }

  /** Render the date header + entry rows for one day into `day.el`. */
  private renderDayContent(day: DaySection, entries: JournalEntry[]) {
    day.el.setAttr('data-date', day.date.format('YYYY-MM-DD'));
    day.el.toggleClass('jp-timeline-today', day.date.isSame(moment(), 'day'));
    // Date header — first row of the day
    const headerRow = day.el.createDiv({
      cls: 'jp-timeline-entry jp-timeline-entry--header',
    });
    headerRow.createDiv({ cls: 'jp-timeline-dot jp-timeline-dot--header' });
    const headerCard = headerRow.createDiv({ cls: 'jp-timeline-header-card' });
    const headerText = headerCard.createDiv({ cls: 'jp-timeline-header-text' });
    this.renderDateTitle(headerText, day.date);
    headerText.createDiv({ cls: 'jp-timeline-header-sub', text: this.countLabel(entries.length, 'daily') });
    // Skip the per-day open-note (crosshair) button in review mode — the
    // timeline is a random snapshot, so the daily-note shortcut is confusing.
    if (this.timelineMode !== 'review') {
      this.addOpenNoteBtn(headerCard, day);
    }

    if (entries.length === 0) {
      // Today with no entries — soft hint only
      day.el.createDiv({ cls: 'jp-capture-empty', text: t('timeline.emptyToday') });
      return;
    }

    // Sort entries within the day
    const sorted = sortJournalEntries(entries, this.plugin.settings.sortOrder, getTimestampFormats(this.plugin.settings));

    const sourcePath = day.filePath ?? '';
    for (const entry of sorted) {
      const row = day.el.createDiv({ cls: 'jp-timeline-entry' });

      // Tag filter hook — expose this entry's hashtags on the row so the
      // tag filter (applyEntryFilter) can match rows without re-parsing.
      const entryTags = extractTags(entry.text);
      if (entryTags.length > 0) {
        row.setAttr('data-tags', entryTags.join(' '));
      }

      // Add task-specific classes if this is a task entry
      if (entry.type === 'task') {
        row.addClass('jp-entry-task');
        if (entry.completed) {
          row.addClass('jp-task-completed');
        }
      } else {
        row.addClass('jp-entry-memo');
      }

      const dot = row.createDiv({ cls: 'jp-timeline-dot' });

      // Regular memos: always filled dot
      if (entry.type === 'memo') {
        dot.addClass('jp-timeline-dot--filled');
      }
      // Tasks: special outlined dot with ring
      else if (entry.type === 'task') {
        dot.addClass('jp-timeline-dot--task-marker');
      }

      // Header: timestamp pill anchored to the dot via a short connector line.
      const head = row.createDiv({ cls: 'jp-timeline-entry-head' });
      head.createSpan({ cls: 'jp-timestamp', text: entry.timestamp });

      // Add checkbox icon after timestamp for task entries
      if (entry.type === 'task') {
        const checkbox = head.createDiv({ cls: 'jp-task-icon' });
        if (entry.completed) {
          setIcon(checkbox, 'check-square-2');
        } else {
          setIcon(checkbox, 'square');
        }

        // Make checkbox clickable to toggle completion status
        checkbox.addEventListener('click', runAsync(async () => {
          if (!day.filePath || this.taskModifyingFiles.has(day.filePath)) return;
          const file = this.app.vault.getAbstractFileByPath(day.filePath);
          if (!(file instanceof TFile)) return;
          this.taskModifyingFiles.add(day.filePath);
          try {
            const completed = !entry.completed;
            const settings = { ...this.plugin.settings, todoIncludeTimelineTasks: true };
            const update = (content: string): string => {
              const section = findSection(content, settings.targetHeading, settings.headingLevel);
              if (!section) throw new Error(t('notice.contentChanged'));
              const current = parseJournalEntries(content.slice(section.from, section.to), getTimestampPattern(settings))
                .find(candidate => candidate.lineIndex === entry.lineIndex && candidate.type === 'task'
                  && candidate.timestamp === entry.timestamp && candidate.text === entry.text
                  && candidate.completed === entry.completed);
              if (!current) throw new Error(t('notice.contentChanged'));
              const firstLine = content.slice(0, section.from).split('\n').length - 1;
              const todo = parseDailyTodos(content, settings).find(candidate =>
                candidate.source === 'journal' && candidate.lineIndex === firstLine + entry.lineIndex);
              if (!todo) throw new Error(t('notice.contentChanged'));
              return setDailyTodoCompleted(content, todo, completed, settings);
            };
            const editor = this.findTimelineEditor(file);
            if (editor) {
              const content = editor.getValue();
              const next = update(content);
              if (next !== content) {
                let offset = 0;
                while (content[offset] === next[offset]) offset++;
                editor.replaceRange(next[offset], editor.offsetToPos(offset), editor.offsetToPos(offset + 1));
              }
            } else {
              await this.app.vault.process(file, update);
            }

            // Update the local entry state without replacing the live editor.
            entry.completed = completed;

            // Refresh the icon immediately
            checkbox.empty();
            if (entry.completed) {
              setIcon(checkbox, 'check-square-2');
              row.addClass('jp-task-completed');
            } else {
              setIcon(checkbox, 'square');
              row.removeClass('jp-task-completed');
            }

            // Show success feedback
            new Notice(entry.completed ? t('notice.taskDone') : t('notice.taskUndone'));

            // A habit is "done" exactly when its timeline box is ticked, so keep
            // the pinned module in step with this inline toggle.
            this.scheduleHabitRefresh();
            this.refreshTodayTodosNow();

            // Clear the marking after a brief delay
            window.setTimeout(() => {
              this.taskModifyingFiles.delete(day.filePath);
            }, 150);
          } catch (err) {
            console.error('[Journal Partner] toggle task failed:', err);
            new Notice(t('notice.taskToggleFailed'));
            // Clean up marking on error
            this.taskModifyingFiles.delete(day.filePath);
          }
        }));
      }

      // Favorite heart — sits at the right end of the row head.
      this.addEntryActions(head, day, entry);

      // Body bubble: chat-style rounded card holding the rendered markdown.
      const bubble = row.createDiv({ cls: 'jp-timeline-bubble' });
      void MarkdownRenderer.render(this.app, entry.text, bubble, sourcePath, day.scope)
        .then(() => this.finishEntryRender(head, bubble, sourcePath));

      // Context menu: copy / delete (with optional audio cleanup).
      // Attached to both the timestamp pill and bubble so right-click /
      // long-press anywhere on the row triggers it.
      const openMenu = (evt: MouseEvent) => {
        evt.preventDefault();
        this.openEntryMenu(evt, day, entry);
      };
      head.addEventListener('contextmenu', openMenu);
      bubble.addEventListener('contextmenu', openMenu);
    }
  }

  private finishEntryRender(head: HTMLElement, bubble: HTMLElement, sourcePath: string): void {
    this.hookUpLinks(bubble, sourcePath);
    // Obsidian only adds click-to-zoom / "copy image" inside its own markdown
    // views, so images rendered into our cards need their own preview.
    hookUpImagePreview(this.app, bubble, sourcePath);
    const tags = new Map<string, HTMLAnchorElement>();
    for (const link of Array.from(bubble.querySelectorAll<HTMLAnchorElement>('a.tag'))) {
      if (link.closest('.internal-embed')) continue;
      const label = link.textContent ?? '';
      if (!label.startsWith('#')) continue;
      link.addClass('jp-entry-inline-tag');
      tags.set(label, link);
    }
    if (!tags.size) return;
    const group = head.createDiv({ cls: 'jp-card-tags' });
    head.querySelector('.jp-timestamp')?.after(group);
    for (const [label, link] of tags) {
      const button = group.createEl('button', { cls: 'jp-card-tag', attr: { type: 'button' } });
      // Keep search highlights already rendered inside the original tag.
      for (const node of Array.from(link.childNodes)) button.appendChild(node.cloneNode(true));
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.setTagFilter(label.slice(1));
      });
    }
  }

  /**
   * Wire up internal wikilinks rendered by MarkdownRenderer so they open on
   * click. Obsidian only auto-hooks links in its own note views; in a custom
   * view the `.internal-link` elements render but have no click handler, so
   * tapping them does nothing. We attach the standard open-on-click behaviour
   * to every internal link inside `el`.
   */
  private hookUpLinks(el: HTMLElement, sourcePath: string): void {
    hookUpTagFilters(el, tag => {
      if (this.timelineMode === 'tag' && this.activeTagFilter === tag) return;
      this.setTagFilter(tag);
    });
    const links = el.querySelectorAll<HTMLAnchorElement>('.internal-link');
    links.forEach(link => {
      // Skip links we've already hooked (safe even if called repeatedly).
      if (link.dataset.jpHooked === 'true') return;
      link.dataset.jpHooked = 'true';

      link.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const href = link.getAttribute('data-href') ?? link.textContent ?? '';
        if (href.length === 0) return;
        void this.app.workspace.openLinkText(href, sourcePath, true);
      });

      // Middle-click / ctrl-click → open in new tab.
      link.addEventListener('auxclick', (evt) => {
        if (evt.button !== 1) return;
        evt.preventDefault();
        const href = link.getAttribute('data-href') ?? link.textContent ?? '';
        if (href.length === 0) return;
        void this.app.workspace.openLinkText(href, sourcePath, 'tab');
      });
    });
  }

  /** Build a human-readable date label. */
  /**
   * Subtitle for a timeline list header.
   *
   * The wording depends on what the list actually is: the daily stream and the
   * favorites list count *entries*, while search/tag results count *matches*.
   * Both used to share one string, which is why the plain timeline showed
   * "N matches" on days that were never searched.
   */
  private countLabel(count: number, variant: 'daily' | 'search'): string {
    if (count === 0) return t('timeline.noMemos');
    if (variant === 'search') return t('timeline.matches', { count });
    return count === 1 ? t('timeline.oneEntry') : t('timeline.entries', { count });
  }

  private renderDateTitle(parent: HTMLElement, date: moment.Moment): void {
    const { title, detail } = timelineDayHeading(date, moment());
    const heading = parent.createDiv({ cls: 'jp-timeline-header-title jp-day-heading' });
    heading.createSpan({ text: title });
    heading.createEl('time', { cls: 'jp-day-detail', text: detail, attr: { datetime: date.format('YYYY-MM-DD') } });
  }

  private renderTopLevelMessage(msg: string) {
    this.timelineEl.createDiv({ cls: 'jp-capture-empty', text: msg });
  }

  private markEndOfTimeline() {
    // Replace sentinel functionality with a static end marker
    const end = createDiv({ cls: 'jp-timeline-end', text: t('timeline.end') });
    this.sentinelEl.replaceWith(end);
    this.sentinelEl = end;
  }

  /**
   * Re-attach a fresh sentinel and observer when switching timeline modes.
   * markEndOfTimeline replaces the sentinel with a static end marker, so the
   * intersection observer must be pointed at a new sentinel before infinite
   * scroll works again.
   */
  private restoreSentinel() {
    if (this.sentinelEl.classList.contains('jp-timeline-sentinel')) return;
    const fresh = createDiv({ cls: 'jp-timeline-sentinel' });
    this.sentinelEl.replaceWith(fresh);
    this.sentinelEl = fresh;
    this.setupIntersectionObserver();
  }

  private setupIntersectionObserver() {
    if (this.intersectionObs) this.intersectionObs.disconnect();
    const root = this.containerEl.children[1] as HTMLElement;
    this.intersectionObs = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          if (e.isIntersecting && !this.exhausted && !this.loadingMore) {
            void this.loadMore();
          }
        }
      },
      { root, rootMargin: '200px 0px 200px 0px', threshold: 0 },
    );
    this.intersectionObs.observe(this.sentinelEl);
  }

  /** Tear down all loaded day sections (Component scopes + DOM). */
  private disposeDays() {
    this.favoritesBoard?.destroy();
    this.favoritesBoard = null;
    this.timelineEl?.removeClass('jp-timeline--board');
    for (const d of this.days) d.scope.unload();
    this.days = [];
  }

  // ── Review timeline mode ────────────────────────────────────────────────

  /** Load a random past daily note and render it into the shared timeline. */
  private async loadReview(): Promise<void> {
    this.timelineEl.empty();

    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    const allNotes = getAllDailyNotes();
    const today = moment().startOf('day');
    const files = Object.values(allNotes).filter((f): f is TFile => {
      if (!(f instanceof TFile)) return false;
      const d = getDateFromFile(f, 'day');
      return !!d && d.isBefore(today, 'day');
    });

    if (files.length === 0) {
      this.renderTopLevelMessage(t('review.noPastNotes'));
      return;
    }

    // Pick a random file that actually has journal content. Daily notes
    // created without entries (or without a `## Journal` heading) are still
    // in getAllDailyNotes(), so a blind pick would frequently land on an
    // empty note and show "这天没有日记内容". Retry a few times — the vast
    // majority of picks will hit a non-empty note on the first or second try.
    const MAX_ATTEMPTS = 5;
    let file: TFile | null = null;
    let entries: JournalEntry[] = [];
    let date: moment.Moment = moment().startOf('day');

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const candidate = files[Math.floor(Math.random() * files.length)];
      const candidateDate = getDateFromFile(candidate, 'day').clone().startOf('day');

      let candidateEntries: JournalEntry[] = [];
      try {
        const content = await this.app.vault.cachedRead(candidate);
        const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
        if (section) {
          const text = content.slice(section.from, section.to);
          // First try normal timestamped entries
          const parsed = parseJournalEntries(text, getTimestampPattern(this.plugin.settings));
          if (parsed.length > 0) {
            candidateEntries = parsed;
          } else {
            // Fallback: treat every non-empty list item as an entry with 00:00
            candidateEntries = this.parseLooseEntries(text);
          }
        }
      } catch (err) {
        console.error('[Journal Partner] review read failed', candidate.path, err);
      }

      if (candidateEntries.length > 0) {
        file = candidate;
        entries = candidateEntries;
        date = candidateDate;
        break;
      }
    }

    if (!file || entries.length === 0) {
      this.renderTopLevelMessage(t('review.emptyDay'));
      return;
    }

    // Respect the configured sort order (newest or oldest first)
    const sorted = sortJournalEntries(entries, this.plugin.settings.sortOrder, getTimestampFormats(this.plugin.settings));

    // Render as a single day section in the shared timeline.
    const day: DaySection = {
      date: date.clone(),
      el: createDiv({ cls: 'jp-timeline-day' }),
      scope: new Component(),
      filePath: file.path,
    };
    day.scope.load();
    this.renderDayContent(day, sorted);
    this.timelineEl.appendChild(day.el);
    this.days = [day];
  }

  /**
   * Loose parser: used by random review / favorites when the section has no
   * standard `- HH:MM ...` format. Treats, in order:
   * 1. top-level list items (`- some note`) as entries timestamped 00:00;
   * 2. paragraphs that start with a timestamp (`08:37 something`);
   * 3. any other non-empty plain paragraph (grouping consecutive lines).
   *
   * Step 3 is what makes older journals written as free paragraphs — without
   * `- ` bullets — show up in random review (#46) instead of rendering
   * "这天没有日记内容".
   */
  private parseLooseEntries(sectionText: string): Array<{ timestamp: string; text: string; lineIndex: number }> {
    const result: Array<{ timestamp: string; text: string; lineIndex: number }> = [];
    const lines = sectionText.replace(/\r\n?/g, '\n').split('\n');
    const tsRe = new RegExp(`^(${getTimestampPattern(this.plugin.settings)})\\s+(.+)$`);
    // Structural markdown we must not report as journal text.
    const isSpecial = (line: string): boolean =>
      /^\s*#{1,6}\s/.test(line) || // heading
      /^\s*```/.test(line) || // code fence
      /^\s*([-*_])\1{2,}\s*$/.test(line) || // horizontal rule
      /^\s*\|/.test(line); // table row

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw.trim().length === 0) continue;

      // 1) List item — collect its indented continuation lines.
      const listMatch = raw.match(/^[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/);
      if (listMatch) {
        let text = listMatch[1].trim();
        let j = i + 1;
        while (j < lines.length && /^\s+\S/.test(lines[j])) {
          text += '\n' + lines[j].replace(/^\s{0,2}/, '');
          j++;
        }
        result.push({ timestamp: '00:00', text, lineIndex: i });
        i = j - 1;
        continue;
      }

      if (isSpecial(raw)) continue;

      // 2) Paragraph that starts with a timestamp: `08:37 ...`.
      const tsMatch = tsRe.exec(raw.trim());
      if (tsMatch) {
        let text = tsMatch[tsMatch.length - 1].trim();
        let j = i + 1;
        while (
          j < lines.length &&
          lines[j].trim() &&
          !/^[-*+]\s+/.test(lines[j]) &&
          !isSpecial(lines[j])
        ) {
          text += '\n' + lines[j].trim();
          j++;
        }
        result.push({ timestamp: tsMatch[1], text, lineIndex: i });
        i = j - 1;
        continue;
      }

      // 3) Plain paragraph — group consecutive non-list, non-structural lines.
      let text = raw.trim();
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j].trim() &&
        !/^[-*+]\s+/.test(lines[j]) &&
        !isSpecial(lines[j])
      ) {
        text += '\n' + lines[j].trim();
        j++;
      }
      result.push({ timestamp: '00:00', text, lineIndex: i });
      i = j - 1;
    }
    return result;
  }

  // ── Favorites timeline mode ─────────────────────────────────────────────

  /**
   * Render the flat favorites list into the shared timeline: reconcile stored
   * favorites against their daily notes (dropping entries whose file is gone
   * or whose line no longer matches), then render one row per favorite, newest
   * favorited first.
   */
  private async loadFavorites(): Promise<void> {
    const version = ++this.favoritesVersion;
    // A reload (refresh button, change elsewhere) keeps what was searched.
    const query = this.favoritesBoard?.currentQuery() ?? '';
    // Tear down any previously rendered board (e.g. re-loading after an edit)
    // so its MarkdownRenderer scopes are released.
    this.disposeDays();
    this.timelineEl.empty();

    if (!appHasDailyNotesPluginLoaded()) {
      this.renderTopLevelMessage(t('notice.dailyNotesRequired'));
      return;
    }

    // Reconcile against the live notes: resolve each favorite's file by date,
    // re-parse its section, and keep only entries that still exist. Deleting an
    // entry above a favorite shifts its lineIndex, so fall back to matching the
    // timestamp when the stored lineIndex no longer points at it.
    const favs = this.plugin.settings.favorites;
    const allNotes = getAllDailyNotes();
    const survivors: FavoriteCard[] = [];
    let relocated = false;
    let stale = 0;

    for (const fav of favs) {
      const file = getDailyNote(moment(fav.date, 'YYYY-MM-DD'), allNotes);
      if (!(file instanceof TFile)) {
        stale++;
        continue;
      }
      try {
        const content = await this.app.vault.cachedRead(file);
        const section = findSection(
          content,
          this.plugin.settings.targetHeading,
          this.plugin.settings.headingLevel,
        );
        let entries: JournalEntry[] = [];
        if (section) {
          const sectionText = content.slice(section.from, section.to);
          // Standard `- HH:MM …` parsing first. Fall back to the loose parser
          // (used by random review) so favorites taken from historical notes
          // without timestamps can still be relocated instead of being pruned.
          entries = parseJournalEntries(sectionText, getTimestampPattern(this.plugin.settings));
          if (entries.length === 0) {
            entries = this.parseLooseEntries(sectionText);
          }
        }
        const matches = entries.filter(e => e.timestamp === fav.timestamp && e.text === fav.text);
        const match = matches.find(e => e.lineIndex === fav.lineIndex)
          ?? (matches.length === 1 ? matches[0] : undefined);
        if (match) {
          const reconciled = { ...fav, filePath: file.path, lineIndex: match.lineIndex };
          relocated ||= fav.filePath !== file.path || fav.lineIndex !== match.lineIndex;
          survivors.push({ favorite: reconciled, entry: match });
        } else {
          stale++;
        }
      } catch (err) {
        console.error('[Journal Partner] favorites reconcile failed', file.path, err);
        stale++;
      }
    }

    const current = () => this.timelineMode === 'favorites' && version === this.favoritesVersion;
    if (!current()) return;
    if (stale > 0 || relocated) {
      this.plugin.settings.favorites = survivors.map(row => row.favorite);
      await this.plugin.saveSettings();
      if (stale > 0) new Notice(t('favorites.staleRemoved', { n: stale }));
      if (!current()) return;
    }

    // One scope owns every card's rendered Markdown; disposeDays releases it.
    const day: DaySection = {
      date: moment(),
      el: createDiv({ cls: 'jp-fav-board-host' }),
      scope: new Component(),
      filePath: null,
    };
    day.scope.load();
    this.timelineEl.addClass('jp-timeline--board');
    this.timelineEl.appendChild(day.el);
    this.days = [day];

    this.favoritesBoard = new FavoritesBoard(day.el, {
      toDate: key => moment(key, 'YYYY-MM-DD'),
      refresh: () => void this.loadFavorites(),
      renderBody: (el, card) => {
        void MarkdownRenderer.render(this.app, card.entry.text, el, card.favorite.filePath, day.scope)
          .then(() => this.hookUpLinks(el, card.favorite.filePath));
      },
      showDay: card => this.showDate(moment(card.favorite.date, 'YYYY-MM-DD')),
      openNote: card => void this.openDailyNoteByDate(moment(card.favorite.date, 'YYYY-MM-DD')),
      copy: card => void this.copyEntry(card.entry),
      share: card => this.shareEntry(this.cardDay(card), card.entry),
      remove: async card => {
        const key = favoriteKey(card.favorite);
        this.plugin.settings.favorites = this.plugin.settings.favorites
          .filter(f => favoriteKey(f) !== key);
        await this.saveFavoritesAndSync();
      },
      restore: async card => {
        const key = favoriteKey(card.favorite);
        if (!this.plugin.settings.favorites.some(f => favoriteKey(f) === key)) {
          this.plugin.settings.favorites.push(card.favorite);
        }
        await this.saveFavoritesAndSync();
      },
    });
    if (query) this.favoritesBoard.setQuery(query);
    this.favoritesBoard.setCards(survivors);
  }

  /** A day handle for actions that take one (share) on a favorite card. */
  private cardDay(card: FavoriteCard): DaySection {
    return this.pickDay({ date: moment(card.favorite.date, 'YYYY-MM-DD'), filePath: card.favorite.filePath });
  }

  /** A day handle for an entry shown outside the timeline. */
  private pickDay(pick: { date: moment.Moment; filePath: string }): DaySection {
    return { date: pick.date.clone(), el: this.timelineEl, scope: this, filePath: pick.filePath };
  }

  /** Persist the favorites list and repaint hearts and panels everywhere. */
  private async saveFavoritesAndSync(): Promise<void> {
    // Called by the favorites page itself, which already shows the change.
    try {
      await this.plugin.saveSettings();
    } catch (err) {
      console.error('[Journal Partner] save favorites failed', err);
      new Notice(t('favorites.toggleFailed'));
      throw err;
    }
    this.syncFavoritesAcrossViews(true);
  }

  /**
   * Re-sync hearts in this and every other open capture view, and reload any
   * favorites page that is showing.
   * @param fromBoard the change came from this view's favorites page, which
   *   updated its cards in place; reloading it would drop the undo toast.
   */
  private syncFavoritesAcrossViews(fromBoard = false): void {
    for (const type of [CAPTURE_VIEW_TYPE, HOME_VIEW_TYPE]) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        if (leaf.view instanceof JournalCaptureView) {
          leaf.view.refreshFavoriteHearts(!(fromBoard && leaf.view === this));
        }
      }
    }
  }

  // ── Card box ────────────────────────────────────────────────────────────

  /**
   * Render the card box: every card in the card folder, newest first, with a
   * search box and a type filter. The index is built from Obsidian's metadata
   * cache — no file is read for the list itself; bodies are read only for the
   * rows on screen and for a body search.
   */
  private async loadCards(refresh = false): Promise<void> {
    const version = ++this.cardsVersion;
    const folder = (this.plugin.settings.cardFolder ?? '').trim().replace(/^\/+|\/+$/g, '') || 'Cards';
    const files = this.app.vault.getMarkdownFiles().filter(file => isCardPath(file.path, folder));
    const notes = files
      .map(file => this.cardNoteFromCache(file))
      .sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));
    if (version !== this.cardsVersion) return;
    this.cardNotes = notes;

    // A refresh keeps what the user is looking at: same board, same query.
    if (refresh && this.cardsListEl) {
      this.renderCards();
      return;
    }

    this.disposeDays();
    this.timelineEl.empty();
    if (files.length === 0) {
      const exists = this.app.vault.getAbstractFileByPath(folder) !== null;
      this.renderTopLevelMessage(exists ? t('cards.empty') : t('cards.noFolder', { folder }));
      return;
    }

    this.cardBodies.clear();
    this.cardsQuery = '';
    this.cardsType = '';
    this.cardsMatches = null;
    this.cardsSearching = false;
    this.cardsShown = CARDS_PAGE_SIZE;
    this.timelineEl.addClass('jp-timeline--board');
    this.buildCardsBoard();
    this.renderCards();
  }

  /** Keep the card box honest when a card is created, edited or removed. */
  private refreshCardsForFile(file: TFile): void {
    if (this.timelineMode !== 'cards') return;
    const folder = (this.plugin.settings.cardFolder ?? '').trim().replace(/^\/+|\/+$/g, '') || 'Cards';
    if (!isCardPath(file.path, folder)) return;
    this.cardBodies.delete(file.path);
    void this.loadCards(true);
  }

  /** One index entry, from the metadata cache only (zero IO). */
  private cardNoteFromCache(file: TFile): CardNote & { sortKey: string } {
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;
    const { id, title } = cardNameParts(file);
    const text = (value: unknown): string =>
      typeof value === 'string' ? value : value instanceof Date ? value.toISOString() : '';
    const tags = Array.isArray(fm.tags)
      ? fm.tags.map(tag => String(tag).replace(/^#/, '')).filter(Boolean)
      : typeof fm.tags === 'string' ? [fm.tags.replace(/^#/, '')] : [];
    const links = [...new Set((cache?.links ?? []).map(link => link.link).filter(Boolean))];
    const created = text(fm.created);
    const daily = text(fm.daily);
    return {
      path: file.path,
      id,
      title,
      type: text(fm.type),
      tags,
      source: text(fm.source),
      created,
      daily: /\d{4}-\d{2}-\d{2}/.exec(daily)?.[0] ?? null,
      content: '',
      links,
      // Newest first: the written timestamp, then the id, then the file mtime.
      sortKey: `${created || id || ''}|${String(file.stat.mtime).padStart(16, '0')}`,
    };
  }

  private buildCardsBoard(): void {
    const board = this.timelineEl.createDiv({ cls: 'jp-cards-board' });

    const toolbar = board.createDiv({ cls: 'jp-cards-toolbar' });
    const search = toolbar.createEl('input', {
      cls: 'jp-cards-search',
      attr: { type: 'text', placeholder: t('cards.searchPlaceholder') },
    });
    search.addEventListener('input', () => {
      if (this.cardsSearchTimer !== null) window.clearTimeout(this.cardsSearchTimer);
      this.cardsSearchTimer = window.setTimeout(() => {
        this.cardsSearchTimer = null;
        void this.runCardsSearch(search.value.trim());
      }, 300);
    });
    this.cardsTypesEl = toolbar.createDiv({ cls: 'jp-cards-types' });
    this.cardsCountEl = board.createDiv({ cls: 'jp-cards-count' });
    this.cardsListEl = board.createDiv({ cls: 'jp-cards-list' });
    this.cardsMoreEl = board.createEl('button', { cls: 'jp-cards-more', text: t('cards.loadMore') });
    this.cardsMoreEl.addEventListener('click', () => {
      this.cardsShown += CARDS_PAGE_SIZE;
      this.renderCards();
    });
  }

  /** Cards matching the type filter and the current query. */
  private filteredCards(): Array<CardNote & { sortKey: string }> {
    const query = this.cardsQuery.toLowerCase();
    return this.cardNotes.filter(card => {
      if (this.cardsType && card.type !== this.cardsType) return false;
      if (query.length === 0) return true;
      const fields = [card.title, card.id, card.type, card.source, ...card.tags, ...card.links];
      if (fields.some(field => field.toLowerCase().includes(query))) return true;
      // The body is only known once it has been read (list rows, or a search).
      if (this.cardsMatches !== null) return this.cardsMatches.has(card.path);
      return (this.cardBodies.get(card.path) ?? '').toLowerCase().includes(query);
    });
  }

  private renderCards(): void {
    if (!this.cardsListEl) return;
    this.renderCardTypes();

    const filtered = this.filteredCards();
    this.cardsCountEl?.setText(
      this.cardsSearching ? t('cards.searching') : t('cards.count', { n: filtered.length }),
    );
    this.cardsListEl.empty();
    if (filtered.length === 0) {
      this.cardsListEl.createDiv({
        cls: 'jp-cards-empty',
        text: this.cardsQuery.length > 0 ? t('cards.none') : t('cards.empty'),
      });
      this.cardsMoreEl?.hide();
      return;
    }

    const shown = filtered.slice(0, this.cardsShown);
    for (const card of shown) this.renderCardRow(card);
    this.cardsMoreEl?.toggle(filtered.length > shown.length);
    void this.fillCardBodies(shown.map(card => card.path));
  }

  private renderCardTypes(): void {
    if (!this.cardsTypesEl) return;
    this.cardsTypesEl.empty();
    const types = [...new Set([
      ...(this.plugin.settings.cardTypes ?? []),
      ...this.cardNotes.map(card => card.type).filter(type => type.length > 0),
    ])];
    const host = this.cardsTypesEl;
    const chip = (label: string, value: string): void => {
      const button = host.createEl('button', {
        cls: `jp-cards-type${this.cardsType === value ? ' is-active' : ''}`,
        text: label,
        attr: { type: 'button', 'aria-pressed': String(this.cardsType === value) },
      });
      button.addEventListener('click', () => {
        this.cardsType = this.cardsType === value ? '' : value;
        this.cardsShown = CARDS_PAGE_SIZE;
        this.renderCards();
      });
    };
    chip(t('cards.typeAll'), '');
    for (const type of types) chip(cardTypeLabel(type), type);
  }

  private renderCardRow(card: CardNote & { sortKey: string }): void {
    const list = this.cardsListEl;
    if (!list) return;
    const row = list.createDiv({ cls: 'jp-card-row' });
    row.setAttr('data-path', card.path);

    const head = row.createDiv({ cls: 'jp-card-row-head' });
    head.createSpan({ cls: 'jp-card-row-title', text: card.title || card.id });
    if (card.type) head.createSpan({ cls: 'jp-card-row-type', text: cardTypeLabel(card.type) });
    head.createSpan({ cls: 'jp-card-row-date', text: card.created.replace('T', ' ') });

    const actions = head.createDiv({ cls: 'jp-card-row-actions' });
    const open = actions.createEl('button', {
      cls: 'clickable-icon',
      attr: { type: 'button', 'aria-label': t('cards.open'), title: t('cards.open') },
    });
    setIcon(open, 'file-text');
    open.addEventListener('click', evt => {
      evt.stopPropagation();
      void this.openCardFile(card.path);
    });
    const copy = actions.createEl('button', {
      cls: 'clickable-icon',
      attr: { type: 'button', 'aria-label': t('cards.copyLink'), title: t('cards.copyLink') },
    });
    setIcon(copy, 'link');
    copy.addEventListener('click', evt => {
      evt.stopPropagation();
      void this.copyCardLink(card.path);
    });

    if (card.source) {
      row.createDiv({ cls: 'jp-card-row-source', text: card.source });
    }
    const snippet = row.createDiv({ cls: 'jp-card-row-snippet' });
    const body = this.cardBodies.get(card.path);
    if (body !== undefined) snippet.setText(this.cardSnippet(body));

    if (card.tags.length > 0 || card.links.length > 0) {
      const foot = row.createDiv({ cls: 'jp-card-row-foot' });
      for (const tag of card.tags) foot.createSpan({ cls: 'jp-card-tag', text: `#${tag}` });
      if (card.links.length > 0) {
        foot.createSpan({ cls: 'jp-card-links-count', text: t('cards.links', { n: card.links.length }) });
      }
    }

    row.addEventListener('click', () => void this.openCardFile(card.path));
  }

  /** First lines of the card body, as plain text. */
  private cardSnippet(body: string, max = 160): string {
    const text = body
      .replace(/!\[\[[^\]]*\]\]/g, '')
      .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias?: string) => alias ?? target)
      .replace(/[#>*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  /** Read the bodies of the cards on screen so their snippets show up. */
  private async fillCardBodies(paths: string[]): Promise<void> {
    const version = this.cardsVersion;
    const missing = paths.filter(path => !this.cardBodies.has(path));
    for (const path of missing) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      try {
        const card = cardFromFile(file.path, await this.app.vault.cachedRead(file));
        if (version !== this.cardsVersion) return;
        this.cardBodies.set(path, card.content);
        const snippet = this.cardsListEl?.querySelector<HTMLElement>(
          `.jp-card-row[data-path="${CSS.escape(path)}"] .jp-card-row-snippet`,
        );
        snippet?.setText(this.cardSnippet(card.content));
      } catch (err) {
        console.error('[Journal Partner] card read failed', path, err);
      }
    }
  }

  /**
   * Search card bodies. Metadata (title, type, source, tags, links) is matched
   * instantly; bodies need a read, so the result arrives a moment later.
   */
  private async runCardsSearch(query: string): Promise<void> {
    const version = this.cardsVersion;
    this.cardsQuery = query;
    this.cardsShown = CARDS_PAGE_SIZE;
    if (query.length === 0) {
      this.cardsMatches = null;
      this.cardsSearching = false;
      this.renderCards();
      return;
    }

    const needle = query.toLowerCase();
    // A metadata-only match can be rendered right away.
    this.cardsMatches = new Set<string>();
    this.cardsSearching = true;
    this.renderCards();
    for (const card of this.cardNotes) {
      const file = this.app.vault.getAbstractFileByPath(card.path);
      if (!(file instanceof TFile)) continue;
      try {
        let body = this.cardBodies.get(card.path);
        if (body === undefined) {
          body = cardFromFile(file.path, await this.app.vault.cachedRead(file)).content;
          this.cardBodies.set(card.path, body);
        }
        if (version !== this.cardsVersion) return;
        if (body.toLowerCase().includes(needle)) this.cardsMatches.add(card.path);
      } catch (err) {
        console.error('[Journal Partner] card search failed', card.path, err);
      }
    }
    if (version !== this.cardsVersion) return;
    this.cardsSearching = false;
    this.renderCards();
  }

  private async openCardFile(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    // Desktop: a new tab, so opening a card from the sidebar never replaces the
    // note the user is reading. Mobile keeps its single pane.
    const leaf = this.app.workspace.getLeaf(Platform.isMobile ? false : 'tab');
    await leaf.openFile(file, { active: true });
  }

  private async copyCardLink(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    try {
      await navigator.clipboard.writeText(`[[${file.basename}]]`);
      new Notice(t('cards.linkCopied'));
    } catch (err) {
      console.error('[Journal Partner] copy card link failed', err);
    }
  }

  /**
   * Command / context menu: open this view in card mode, ready to write.
   *
   * @returns `false` while the composer is not mounted yet, so the caller can
   *   ask again; `true` once card mode was entered (or nothing is left to do).
   */
  public beginCard(prefill: { content?: string; source?: string } = {}): boolean {
    if (!this.plugin.settings.cardsEnabled) return true;
    if (!this.composer) return false;
    if (this.currentTab !== 'capture') this.switchTab('capture', { skipCaptureRebuild: true });
    if (this.timelineMode !== 'daily') this.restoreDailyMode();
    this.composer?.beginCard(prefill);
    this.focusInputOnOpen(true);
    return true;
  }

  // ── Stats pane ──────────────────────────────────────────────────────────

  /** Build the static scaffold of the stats pane (toolbar + body). */
  private buildStatsPane() {
    // Toolbar with title
    this.statsToolbarEl = this.statsPaneEl.createDiv({ cls: 'jp-stats-toolbar' });
    const back = this.statsToolbarEl.createEl('button', {
      cls: 'clickable-icon',
      attr: { type: 'button', title: t('capture.backToTimeline'), 'aria-label': t('capture.backToTimeline') },
    });
    setIcon(back, 'arrow-left');
    back.addEventListener('click', () => {
      this.switchTab('capture');
      if (this.timelineMode !== 'daily') this.restoreDailyMode();
    });
    this.statsRangeEl = this.statsToolbarEl.createDiv({ cls: 'jp-stats-range' });

    const periods = this.statsToolbarEl.createDiv({ cls: 'jp-stats-periods' });
    for (const period of ['week', 'month', 'year', 'all'] as const) {
      const button = periods.createEl('button', {
        text: t(`stats.${period}`),
        attr: { type: 'button', 'aria-pressed': String(period === this.statsPeriod) },
      });
      button.addEventListener('click', () => {
        this.statsPeriod = period;
        for (const item of Array.from(periods.children)) item.setAttr('aria-pressed', String(item === button));
        if (this.allTimeStats && !this.statsLoading) this.renderStatsContent();
        this.saveViewState();
      });
    }

    // Body container
    this.statsBodyEl = this.statsPaneEl.createDiv({ cls: 'jp-stats-body' });
  }

  /** Debounced reload, used in response to vault mutations. */
  private scheduleStatsRefresh() {
    // Only do the expensive full re-scan when the stats pane is the thing on
    // screen. (Its scaffold may exist without ever having been opened, because
    // the wide-layout side panel reuses `loadAllStats` for its own numbers —
    // in that case the panel's incremental update is the cheaper path.)
    if (this.currentTab !== 'stats') return;
    if (this.statsRefreshTimer !== null) {
      window.clearTimeout(this.statsRefreshTimer);
    }
    this.statsRefreshTimer = window.setTimeout(() => {
      this.statsRefreshTimer = null;
      void this.loadAllStats();
    }, 300);
  }

  /** Load + render stats for all available years; one scan at a time. */
  private loadAllStats(): Promise<void> {
    if (this.statsLoadPromise !== null) return this.statsLoadPromise;
    const run = this.scanAllStats().finally(() => {
      if (this.statsLoadPromise === run) this.statsLoadPromise = null;
    });
    this.statsLoadPromise = run;
    return run;
  }

  private async scanAllStats(): Promise<void> {
    this.statsLoading = true;

    this.renderStatsLoading();

    try {
      if (!appHasDailyNotesPluginLoaded()) {
        this.renderStatsError(t('notice.dailyNotesRequired'));
        return;
      }

      const all = getAllDailyNotes();
      const yearMap = new Map<number, Array<{ key: string; sectionText: string }>>();

      // Group all daily notes by year.
      // The scan reads every daily note, so it is split into chunks: without a
      // periodic yield the loop holds the main thread for its whole duration
      // (the wide layout triggers this the first time it appears, which made
      // resizing feel like a freeze on large vaults).
      let processed = 0;
      for (const file of Object.values(all)) {
        if (!(file instanceof TFile)) continue;
        const d = getDateFromFile(file, 'day');
        if (!d) continue;
        const year = d.year();
        const key = d.format('YYYY-MM-DD');

        let sectionText = '';
        try {
          const content = await this.app.vault.cachedRead(file);
          const section = findSection(
            content,
            this.plugin.settings.targetHeading,
            this.plugin.settings.headingLevel,
          );
          if (section) {
            sectionText = content.slice(section.from, section.to);
          }
        } catch (err) {
          console.error('[Journal Partner] stats read failed', file.path, err);
        }

        if (!yearMap.has(year)) yearMap.set(year, []);
        yearMap.get(year).push({ key, sectionText });

        if (++processed % 30 === 0) {
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        }
      }

      // Compute stats for each year
      this.allYearStats.clear();
      for (const [year, dayInputs] of yearMap) {
        const ys = computeYearStats(year, dayInputs, getTimestampPattern(this.plugin.settings), getTimestampFormats(this.plugin.settings));
        this.allYearStats.set(year, ys);
      }

      // Compute all-time stats
      this.allTimeStats = computeAllTimeStats([...this.allYearStats.values()]);

      this.renderStatsContent();
      // The side panel and the rail calendar read the same numbers.
      if (this.isWideLayout) this.paintSidePanel(false);
    } catch (err) {
      console.error('[Journal Partner] stats load failed', err);
      this.renderStatsError(t('notice.statsLoadFailed', { msg: err instanceof Error ? err.message : String(err) }));
    } finally {
      this.statsLoading = false;
    }
  }

  /**
   * Scan every daily note in `year` and return per-day raw journal-section text.
   *
   * The stats layer works off raw section text (not parsed entries) so we
   * can count plain-paragraph memos from older journals that never used the
   * `- HH:MM ...` convention. Days whose section is empty (or whose file
   * has no `## Journal` heading at all) still appear in the result with an
   * empty string, so the heatmap can render them as level-0.
   */
  private renderStatsLoading() {
    this.statsBodyEl.empty();
    const loading = this.statsBodyEl.createDiv({ cls: 'jp-stats-loading' });
    loading.createDiv({ cls: 'jp-stats-spinner' });
    loading.createDiv({
      text: t('stats.loading'),
      cls: 'jp-stats-loading-text',
    });
  }

  private renderStatsError(msg: string) {
    this.statsBodyEl.empty();
    this.statsBodyEl.createDiv({ cls: 'jp-stats-empty', text: msg });
  }

  private renderStatsContent() {
    this.statsBodyEl.empty();
    const allTime = this.allTimeStats;
    if (!allTime) return;

    const period = this.statsPeriod;
    const years = [...this.allYearStats.values()];
    const today = moment().startOf('day');
    const unit = period === 'week' ? 'isoWeek' : period === 'all' ? 'year' : period;
    const start = this.statsDate.clone().startOf(unit);
    const end = this.statsDate.clone().endOf(unit);
    const summarize = (from: moment.Moment, to: moment.Moment) =>
      summarizeStatsPeriod(years, from.format('YYYY-MM-DD'), to.format('YYYY-MM-DD'));
    const scoped = period === 'all' ? null : summarize(start, end);

    // Toolbar: the period title with its arrows, or the year range overall.
    this.statsRangeEl.empty();
    if (period === 'all') {
      const span = allTime.yearsWithData;
      this.statsRangeEl.createSpan({
        cls: 'jp-stats-range-title',
        text: span.length ? t('stats.yearsRange', { start: span[0], end: span[span.length - 1] }) : t('stats.noData'),
      });
    } else {
      const step = (direction: -1 | 1) => {
        const label = t(direction === -1 ? 'stats.previous' : 'stats.next');
        const button = this.statsRangeEl.createEl('button', { cls: 'clickable-icon', attr: { type: 'button', 'aria-label': label, title: label } });
        setIcon(button, direction === -1 ? 'chevron-left' : 'chevron-right');
        button.addEventListener('click', () => {
          this.statsDate = start.clone().add(direction, period);
          this.renderStatsContent();
          this.statsRangeEl.querySelectorAll<HTMLButtonElement>('button')[direction === -1 ? 0 : 1]?.focus();
        });
        return button;
      };
      step(-1);
      const title = period === 'year' ? start.format(isChinese() ? 'YYYY 年' : 'YYYY') : period === 'month'
        ? start.format(isChinese() ? 'YYYY年M月' : 'MMMM YYYY') : `${formatDate(start)} – ${end.year() !== start.year() ? formatDate(end) : end.format(isChinese() ? (start.month() === end.month() ? 'D日' : 'M月D日') : 'MMM D')}`;
      this.statsRangeEl.createSpan({ cls: 'jp-stats-range-title', text: title });
      // Nothing to see after the current period.
      step(1).disabled = start.clone().add(1, period).isAfter(today, 'day');
    }

    // 1. Summary, compared with the previous period.
    const previousStart = start.clone().subtract(1, period === 'all' ? 'year' : period);
    const previousEnd = previousStart.clone().endOf(unit);
    renderSummaryCard(this.statsBodyEl, {
      summary: scoped ?? allTime,
      caption: t(period === 'all' ? 'stats.wordsAllTime' : 'stats.wordsPeriod'),
      previous: period === 'all' ? undefined : summarize(previousStart, previousEnd),
      previousLabel: period === 'all' ? undefined : t(`stats.prev.${period}`),
      hasRecordings: allTime.totalAudios > 0,
    });

    // 2. The period's chart. Clicking a day shows it in the timeline.
    const openDay = (day: moment.Moment) => this.showDate(day);
    if ((period === 'week' || period === 'month') && scoped) {
      renderStatsPeriodChart(this.statsBodyEl, period, start, end, scoped.dailyMap, openDay);
      return;
    }
    const yearList = period === 'year'
      ? [start.year()]
      : [...this.allYearStats.keys()].sort((a, b) => b - a);
    for (const year of yearList) {
      this.renderStatsYearCard(year, today, openDay);
      if (period === 'year') {
        const dailyMap = this.allYearStats.get(year)?.dailyMap ?? new Map<string, DayStats>();
        renderMonthBars(this.statsBodyEl, monthlyEntryCounts(dailyMap, year), year, today, month => {
          this.statsPeriod = 'month';
          this.statsDate = moment({ year, month, day: 1 });
          this.syncStatsPeriodButtons();
          this.renderStatsContent();
        });
      }
    }
  }

  /** Reflect `statsPeriod` on the toolbar's segmented control. */
  private syncStatsPeriodButtons(): void {
    if (!this.statsToolbarEl) return;
    const order = ['week', 'month', 'year', 'all'];
    const buttons = Array.from(this.statsToolbarEl.querySelectorAll<HTMLButtonElement>('.jp-stats-periods button'));
    buttons.forEach((button, index) => button.setAttr('aria-pressed', String(order[index] === this.statsPeriod)));
  }

  /** One year's heatmap card, with that year's totals in its header. */
  private renderStatsYearCard(year: number, today: moment.Moment, openDay: (day: moment.Moment) => void): void {
    const stats = this.allYearStats.get(year)
      ?? computeYearStats(year, [], this.plugin.settings.timestampPattern);
    const card = this.statsBodyEl.createDiv({ cls: 'jp-stats-card jp-stats-heatmap-section' });
    const head = card.createDiv({ cls: 'jp-stats-card-head' });
    head.createSpan({ cls: 'jp-stats-card-title', text: isChinese() ? `${year} 年` : String(year) });
    const words = isChinese() ? formatChineseWordCount(stats.totalWords).replace(' ', '') : stats.totalWords.toLocaleString('en-US');
    head.createSpan({
      cls: 'jp-stats-card-note',
      text: t('stats.yearNote', { days: stats.writingDays, words, entries: stats.totalEntries }),
    });
    renderYearHeatmap(card, { year, dailyMap: stats.dailyMap, today }, openDay);
    renderHeatmapLegend(card);
  }

  /** Add a locate button to the right side of a day header card. */
  private addOpenNoteBtn(headerCard: HTMLElement, day: DaySection) {
    if (!day.filePath) return;
    const btn = headerCard.createEl('button', {
      cls: 'jp-timeline-open-btn',
      attr: { 'aria-label': t('capture.openNote') },
    });
    setIcon(btn, 'crosshair');
    btn.addEventListener('click', () => void this.openDailyNoteByDate(day.date));
  }

  /** Open the daily note holding `entry`, with the cursor on its line. */
  private async openEntryInNote(filePath: string, entry: JournalEntry): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      new Notice(t('notice.fileNotFound'));
      return;
    }
    let line = 0;
    try {
      const content = await this.app.vault.cachedRead(file);
      const section = findSection(content, this.plugin.settings.targetHeading, this.plugin.settings.headingLevel);
      // Entry line indices count from the section start, like the task toggle.
      if (section) line = content.slice(0, section.from).split('\n').length - 1 + entry.lineIndex;
    } catch (err) {
      console.error('[Journal Partner] locate entry failed', err);
    }
    try {
      await this.app.workspace.getLeaf(false).openFile(file, { active: true, eState: { line } });
    } catch (err) {
      console.error('[Journal Partner] open daily note failed', err);
      new Notice(t('notice.openFailed'));
    }
  }

  /** Open the daily note for `date` in a new center tab. */
  private async openDailyNoteByDate(date: moment.Moment): Promise<void> {
    try {
      const file = getDailyNote(date, getAllDailyNotes());
      if (!file) {
        new Notice(t('notice.noFileForDate', { date: formatDate(date) }));
        return;
      }
      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
    } catch (err) {
      console.error('[Journal Partner] open daily note failed', err);
      new Notice(t('notice.openFailed'));
    }
  }

  // ── Mobile input auto-focus (raise the on-screen keyboard) ───────────────

  /**
   * Focus the capture input so the user can start typing immediately.
   *
   * On mobile, iOS only raises the keyboard for a `focus()` that happens inside
   * a user gesture, so the first attempt runs synchronously — callers on the tap
   * path (ribbon / command / tab) invoke this before any `await`. A cold view
   * mount is asynchronous, though, so we retry over the next few seconds until
   * the input is focused; each attempt bails out if the view isn't visible, a
   * modal opened, or the user has moved focus to another editable field. Any
   * real user tap cancels the remaining retries so we never steal focus.
   *
   * On desktop this fixes the sidebar's "first click just activates the pane,
   * you have to click the box again" behaviour by focusing the input as soon
   * as the view is opened/activated (see the `force` flag).
   *
   * Safe to call repeatedly (onOpen + activateCaptureView + foreground +
   * tab switch) — once the input is focused the remaining timers are cancelled.
   */
  public focusInputOnOpen(force = false): void {
    if (!this.plugin.settings.autoFocusInput) return;
    if (this.currentTab !== 'capture') return;
    // The random-review page folds the input away — nothing to focus.
    if (this.timelineMode === 'review') return;

    // On desktop the view often lives in a sidebar that stays restored in the
    // background. Only take focus when it's the active leaf, or when the open
    // was user-initiated (`force`) — otherwise a startup restore would yank the
    // caret out of the note the user was editing.
    if (!Platform.isMobile && !force && this.app.workspace.activeLeaf !== this.leaf) {
      return;
    }

    const input = this.composer?.input;
    if (!input) return;

    this.clearAutoFocusTimers();

    let nativeRequested = false;

    const attempt = (): boolean => {
      // Stop if the view was closed / the input was rebuilt under us.
      if (this.composer?.input !== input || !input.el.isConnected) return true;
      // Only focus while our view is actually on screen. During app launch the
      // leaf can exist before it's painted, so keep retrying rather than
      // giving up on the first pass.
      if (!this.isCaptureViewVisible()) return false;

      const doc = input.el.ownerDocument;
      const active = doc.activeElement as HTMLElement | null;
      // Already focused inside the capture input (CM contenteditable, or the
      // textarea fallback)? Then we're done.
      if (active && input.el.contains(active)) return true;
      // Never yank focus away from another editable field the user deliberately
      // focused (inline search, edit dialog, etc.).
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
      ) {
        return true;
      }
      // A modal (e.g. clear/delete confirmation) sits above the view — leave
      // focus where it is.
      if (doc.querySelector('.modal-container')) return true;

      try {
        // Announce the capture box as the workspace's active editor so
        // Obsidian's mobile editing machinery treats it as a real editor.
        input.markActive();
        input.focus();
        // Fallback: if the editor's own focus() didn't move the caret (some iOS
        // builds are picky), focus the underlying editable DOM directly.
        const nowActive = doc.activeElement;
        if (!nowActive || !input.el.contains(nowActive)) {
          const domTarget = input.el.querySelector<HTMLElement>(
            'textarea, [contenteditable="true"], .cm-content',
          );
          domTarget?.focus();
        }
      } catch (err) {
        console.error('[Journal Partner] focus capture input failed', err);
      }

      const focused = doc.activeElement;
      const isFocused = !!(focused && input.el.contains(focused));
      if (isFocused && !nativeRequested) {
        nativeRequested = true;
        // Best-effort native keyboard request. Android implements `show()`;
        // iOS stock Capacitor leaves it unimplemented, in which case the
        // rejected promise is swallowed here.
        this.requestNativeKeyboard();
      }
      return isFocused;
    };

    // Synchronous first try: this is the one that counts as "inside the user
    // gesture" when the caller is a tap handler.
    if (attempt()) return;

    // Cancel pending retries as soon as the user interacts with the view.
    this.armAutoFocusCancel();

    // Cold mount / slow app launch / foreground wake: retry while the leaf
    // paints and the OS keyboard subsystem settles. The list stays bounded and
    // any user tap clears it.
    const delays = [0, 60, 150, 300, 550, 900, 1400, 2000, 3000, 4500];
    for (const delay of delays) {
      const id = window.setTimeout(() => {
        if (attempt()) this.clearAutoFocusTimers();
      }, delay);
      this.autoFocusTimers.push(id);
    }
  }

  /**
   * Foreground / layout-ready entry point: focus only when this view is the
   * one currently on screen, so switching away (or restoring a background
   * leaf) never yanks focus.
   */
  private focusForForeground(): void {
    if (!Platform.isMobile) return;
    if (!this.isCaptureViewVisible()) return;
    const activeLeaf = this.app.workspace.activeLeaf;
    if (activeLeaf && activeLeaf !== this.leaf) return;
    this.focusInputOnOpen();
  }

  /** True when the capture view's container is attached and displayed. */
  private isCaptureViewVisible(): boolean {
    try {
      if (this.containerEl.isShown()) return true;
    } catch {
      /* fall through to the rect check */
    }
    return this.containerEl.getClientRects().length > 0;
  }

  /**
   * Ask the native shell to raise the keyboard, if it exposes a working bridge.
   * Wrapped in feature checks so it is a harmless no-op everywhere else.
   */
  private requestNativeKeyboard(): void {
    type KeyboardBridge = { show?: () => Promise<unknown> };
    type CapacitorWindow = { Capacitor?: { Plugins?: { Keyboard?: KeyboardBridge } } };
    try {
      const win = this.containerEl.ownerDocument.defaultView as
        | (Window & CapacitorWindow)
        | null;
      const keyboard = win?.Capacitor?.Plugins?.Keyboard;
      if (!keyboard || typeof keyboard.show !== 'function') return;
      // `show()` may resolve or reject (stock iOS Capacitor leaves it
      // unimplemented) — swallow both without letting a rejection go unhandled.
      void Promise.resolve(keyboard.show()).catch(() => undefined);
    } catch {
      /* bridge absent or unsupported — ignore */
    }
  }

  /** Cancel pending auto-focus retries on the user's next interaction. */
  private armAutoFocusCancel(): void {
    if (this.autoFocusCancel) return;
    const doc = this.containerEl.ownerDocument;
    const cancel = (): void => this.clearAutoFocusTimers();
    doc.addEventListener('pointerdown', cancel, true);
    doc.addEventListener('touchstart', cancel, { capture: true, passive: true });
    doc.addEventListener('keydown', cancel, true);
    this.autoFocusCancel = () => {
      doc.removeEventListener('pointerdown', cancel, true);
      doc.removeEventListener('touchstart', cancel, true);
      doc.removeEventListener('keydown', cancel, true);
    };
  }

  private clearAutoFocusTimers(): void {
    for (const id of this.autoFocusTimers) window.clearTimeout(id);
    this.autoFocusTimers = [];
    if (this.autoFocusCancel) {
      this.autoFocusCancel();
      this.autoFocusCancel = null;
    }
  }

  // ── Entry context menu (copy / delete) ──────────────────────────────────

  private entryActions(day: DaySection, entry: JournalEntry) {
    const actions: Array<{ label: string; icon: string; run: () => void }> = [
      { label: t('common.copy'), icon: 'copy', run: () => void this.copyEntry(entry) },
      { label: t('share.open'), icon: 'share-2', run: () => this.shareEntry(day, entry) },
    ];
    // Historical free-form entries can be copied. The section writers only
    // support timestamped memo and task heads produced by parseJournalEntries.
    if (!entry.type) return actions;

    const audio = extractAudioEmbeds(entry.text);
    actions.push(
      { label: t('common.edit'), icon: 'pencil', run: () => void this.openEditEntry(day, entry) },
      {
        label: audio.length ? t('menu.deleteMemoAndAudio') : t('menu.deleteMemo'),
        icon: 'trash-2',
        run: () => this.confirmAndDelete(day, entry, audio.length ? 'memo+audio' : 'memo', audio),
      },
    );
    if (audio.length) actions.push({
      label: audio.length === 1 ? t('menu.deleteAudioOnly') : t('menu.deleteAudioOnlyPlural', { n: audio.length }),
      icon: 'mic-off',
      run: () => this.confirmAndDelete(day, entry, 'audio-only', audio),
    });
    return actions;
  }

  private openEntryMenu(evt: MouseEvent, day: DaySection, entry: JournalEntry) {
    const menu = new Menu();
    // Right-clicking an image: the card swallows the native menu, so surface
    // preview / copy here — otherwise the picture can't be enlarged or copied.
    const image = findImageTarget(evt.target);
    if (image) {
      const sourcePath = day.filePath ?? '';
      menu.addItem(item => item.setTitle(t('image.preview')).setIcon('maximize-2')
        .onClick(() => openImageLightbox(this.app, image, sourcePath)));
      menu.addItem(item => item.setTitle(t('image.copy')).setIcon('copy')
        .onClick(() => void copyImageToClipboard(this.app, image, sourcePath)));
      // Only remote images have a link worth copying; vault images don't.
      if (resolveRemoteImageUrl(image)) {
        menu.addItem(item => item.setTitle(t('image.copyLink')).setIcon('link')
          .onClick(() => void copyImageLinkToClipboard(image)));
      }
      menu.addSeparator();
    }
    for (const action of this.entryActions(day, entry)) {
      if (action.icon === 'trash-2') menu.addSeparator();
      menu.addItem(item => item.setTitle(action.label).setIcon(action.icon).onClick(action.run));
    }
    menu.showAtMouseEvent(evt);
  }

  /** Copy the raw markdown body of the entry (without `- HH:MM` prefix). */
  private async copyEntry(entry: JournalEntry): Promise<void> {
    try {
      await navigator.clipboard.writeText(entry.text);
      new Notice(t('notice.copied'));
    } catch (err) {
      console.error('[Journal Partner] copy failed', err);
      new Notice(t('notice.copyFailed', { msg: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async mutateEntry(
    file: TFile, entry: JournalEntry, deleting: boolean, rewrite: (content: string) => string,
  ): Promise<boolean> {
    const settings = this.plugin.settings;
    const parse = (content: string) => {
      const section = findSection(content, settings.targetHeading, settings.headingLevel);
      return section ? parseJournalEntries(content.slice(section.from, section.to), settings.timestampPattern) : [];
    };
    const stale = new Error('Entry changed');
    let before: JournalEntry[] = [];
    let after: JournalEntry[] = [];
    let lineDelta = 0;
    try {
      await this.app.vault.process(file, content => {
        before = parse(content);
        const live = before.find(e => e.lineIndex === entry.lineIndex);
        if (!live || live.timestamp !== entry.timestamp || live.text !== entry.text ||
          live.type !== entry.type || live.completed !== entry.completed) throw stale;
        const next = rewrite(content);
        if (next === content) throw stale;
        after = parse(next);
        lineDelta = next.split('\n').length - content.split('\n').length;
        return next;
      });
    } catch (err) {
      if (err !== stale) throw err;
      await this.refreshEntryView(file.path);
      return false;
    }

    let favoritesChanged = false;
    for (const fav of [...settings.favorites]) {
      if (fav.filePath !== file.path) continue;
      const matches = before.filter(e => e.timestamp === fav.timestamp && e.text === fav.text);
      const original = matches.find(e => e.lineIndex === fav.lineIndex)
        ?? (matches.length === 1 ? matches[0] : undefined);
      if (!original) continue;
      const target = original.lineIndex === entry.lineIndex;
      const index = original.lineIndex + (original.lineIndex > entry.lineIndex ? lineDelta : 0);
      const updated = after.find(e => e.lineIndex === index);
      if (target && (deleting || !updated)) {
        settings.favorites.splice(settings.favorites.indexOf(fav), 1);
        favoritesChanged = true;
      } else if (updated && updated.timestamp === original.timestamp &&
        (target || updated.text === original.text) && (fav.lineIndex !== index || fav.text !== updated.text)) {
        Object.assign(fav, { lineIndex: index, text: updated.text, timestamp: updated.timestamp });
        favoritesChanged = true;
      }
    }
    try {
      if (favoritesChanged) await this.plugin.saveSettings();
      await this.refreshEntryView(file.path);
    } catch (err) {
      // The note write already succeeded. Finish any requested audio cleanup.
      console.error('[Journal Partner] refresh after entry change failed', err);
      new Notice(t('notice.saveFailed', { msg: err instanceof Error ? err.message : String(err) }));
    }
    return true;
  }

  private async refreshEntryView(path: string) {
    if (this.timelineMode === 'favorites') await this.loadFavorites();
    else if (this.timelineMode === 'search') {
      this.restoreSentinel();
      await this.runSearch(this.searchQuery);
    } else if (this.timelineMode === 'tag') this.setTimelineMode('tag');
    else {
      const day = this.days.find(d => d.filePath === path);
      if (day) await this.refreshDay(day);
    }
  }

  /**
   * Open a modal pre-filled with the entry's body text. On save, rewrite the
   * entry's head + continuation lines in the daily note via
   * `editEntryInSection`, preserving the original list marker and timestamp.
   */
  private async openEditEntry(day: DaySection, entry: JournalEntry): Promise<void> {
    if (!day.filePath) {
      new Notice(t('notice.fileNotFound'));
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(day.filePath);
    if (!(file instanceof TFile)) {
      new Notice(t('notice.fileNotFound'));
      return;
    }
    new EditEntryModal(this.app, entry, file.path, async newText => {
      if (newText === entry.text) return;
      try {
        const changed = await this.mutateEntry(file, entry, false, content =>
          editEntryInSection(content, this.plugin.settings, entry.lineIndex, newText));
        if (!changed) throw new Error(t('notice.contentChanged'));
        new Notice(t('notice.updated'));
      } catch (err) {
        console.error('[Journal Partner] edit entry failed', err);
        throw err;
      }
    }, this.plugin.settings.presetTags).open();
  }

  /**
   * Show a confirmation modal (when `settings.confirmDelete` is on) listing
   * what will be deleted, then execute the deletion on confirm. When the
   * setting is off, the action executes immediately.
   *
   * Audio files are moved to Obsidian's configured trash via
   * `fileManager.trashFile` so they remain recoverable regardless of which
   * mode is picked.
   */
  private confirmAndDelete(
    day: DaySection,
    entry: JournalEntry,
    mode: DeleteMode,
    audioPaths: string[],
  ) {
    const run = () => {
      void this.executeDelete(day, entry, mode, audioPaths);
    };

    new DeleteConfirmModal(this.app, {
      title:
        mode === 'memo'
          ? t('menu.deleteMemo')
          : mode === 'memo+audio'
            ? t('menu.deleteMemoAndAudio')
            : t('menu.deleteAudio'),
      preview: this.buildEntryPreview(entry),
      timestamp: entry.timestamp,
      audioPaths: mode === 'memo' ? [] : audioPaths,
      mode,
      onConfirm: run,
    }).open();
  }

  /** Compact preview text for the confirm modal (≤ 80 chars, single line). */
  private buildEntryPreview(entry: JournalEntry): string {
    const raw = entry.text.replace(/\s+/g, ' ').trim();
    return raw.length > 80 ? raw.slice(0, 80) + '…' : raw;
  }

  /**
   * Perform the actual deletion. Rewrites the daily note via
   * `vault.modify`, then (when relevant) trashes audio files. Audio
   * failures are logged but don't roll back the text deletion — they're
   * independent pieces of state and the user explicitly opted into both.
   *
   * Modes:
   *   - 'memo'       : drop entry head + continuation lines
   *   - 'memo+audio' : same as above, plus trash audio files
   *   - 'audio-only' : keep memo text but strip ![[...]] audio embeds,
   *                    plus trash audio files
   */
  private async executeDelete(
    day: DaySection,
    entry: JournalEntry,
    mode: DeleteMode,
    audioPaths: string[],
  ): Promise<void> {
    if (!day.filePath) {
      new Notice(t('notice.fileNotFound'));
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(day.filePath);
    if (!(file instanceof TFile)) {
      new Notice(t('notice.fileNotFound'));
      return;
    }

    try {
      const changed = await this.mutateEntry(file, entry, mode !== 'audio-only', content =>
        mode === 'audio-only'
          ? removeAudioEmbedsFromEntry(content, this.plugin.settings, entry.lineIndex)
          : deleteEntryFromSection(content, this.plugin.settings, entry.lineIndex));
      if (!changed) {
        new Notice(t('notice.contentChanged'));
        return;
      }
    } catch (err) {
      console.error('[Journal Partner] delete entry failed', err);
      new Notice(t('notice.saveFailed', { msg: err instanceof Error ? err.message : String(err) }));
      return;
    }

    // Trash embedded audio files when the mode calls for it.
    const trashAudio = mode === 'memo+audio' || mode === 'audio-only';
    let trashed = 0;
    let missing = 0;
    if (trashAudio) {
      for (const path of audioPaths) {
        const af = this.app.vault.getAbstractFileByPath(path);
        if (!(af instanceof TFile)) {
          missing++;
          continue;
        }
        try {
          await this.app.fileManager.trashFile(af);
          trashed++;
        } catch (err) {
          console.error(`[Journal Partner] trash audio failed: ${path}`, err);
        }
      }
    }

    // User-visible toast — tuned per mode so the message is unambiguous.
    if (mode === 'memo') {
      new Notice(t('notice.deleted'));
    } else if (mode === 'memo+audio') {
      if (missing === audioPaths.length) {
        new Notice(t('notice.memoDeletedNoAudio'));
      } else if (trashed === audioPaths.length) {
        new Notice(t('notice.memoAndAudioDeleted', { trashed }));
      } else {
        new Notice(t('notice.memoDeletedTrashed', { trashed, total: audioPaths.length }));
      }
    } else {
      // audio-only
      if (missing === audioPaths.length) {
        new Notice(t('notice.audioLinkRemoved'));
      } else if (trashed === audioPaths.length) {
        new Notice(t('notice.audioDeletedKeepMemo', { trashed }));
      } else {
        new Notice(t('notice.audioLinkRemovedTrashed', { trashed, total: audioPaths.length }));
      }
    }
  }

}

/** One row of the related-card picker. */
interface CardLinkCandidate {
  /** What goes between `[[ ]]` — the shortest link Obsidian can resolve. */
  link: string;
  title: string;
  /** Secondary line: type and date for a card, the folder for another note. */
  meta: string;
  basename: string;
  extra: string;
  recency: number;
}

/** The capture card owns its editor, draft, attachments and recording lifecycle. */
class CaptureComposer extends Component {
  inputCardEl!: HTMLElement;
  /** Capture text input — embedded Live Preview editor (textarea fallback). */
  input!: CaptureInput;
  private submitBtn!: HTMLButtonElement;
  private submitLabel!: HTMLSpanElement;
  private taskBtn!: HTMLButtonElement;
  private isTaskMode = false;
  private submitIconEl!: HTMLElement;
  // ── Card mode ──
  // The same input writes either a journal entry (the default) or a card note:
  // one Markdown file per idea. A two-way switch at the start of the action
  // row flips the whole composer: the type chips slide in above the content,
  // source / related slide in below it, and the card takes on the accent.
  private modeSwitchEl!: HTMLElement;
  private isCardMode = false;
  /** Card mode was opened by the Cards tab rather than chosen — closes with it. */
  private cardModeFromTab = false;
  /** Task mode as it was when card mode hid the task button; restored on the way back. */
  private taskModeBeforeCard = false;
  /** The card's type: a pill in the top-right corner, level with the tags. */
  private cardTypeBtn!: HTMLButtonElement;
  private cardTypeLabelEl!: HTMLElement;
  private cardType = '';
  /** Collapsible strip below the content: source and related cards. */
  private cardMetaEl!: HTMLElement;
  private cardSourceEl!: HTMLInputElement;
  /** Search box of the related-cards field; picked cards become chips. */
  private cardLinksEl!: HTMLInputElement;
  private cardLinksFieldEl!: HTMLElement;
  private cardLinkChipsEl!: HTMLElement;
  /** Related cards picked so far, as file base names. */
  private cardLinks: string[] = [];
  private cardLinkSuggestEl!: HTMLElement;
  private cardLinkMatches: CardLinkCandidate[] = [];
  private cardLinkIndex = 0;
  /** Search the whole vault instead of only the card folder. Off until asked for. */
  private cardLinkScopeVault = false;
  // Tag picker — opened from the "+" that follows the chips, so the card has
  // a single tag entry point at the top-left.
  private tagPickerEl!: HTMLElement;
  private tagPickerActive = false;
  /** Tags selected for the entry being composed, shown as chips above the textarea. */
  private selectedTags: string[] = [];
  private tagChipsRowEl!: HTMLElement;
  /** Chips row plus the picker hanging below it — the picker's positioning context. */
  private tagBarEl!: HTMLElement;
  /** "+" button after the chips; opens the picker. Rebuilt with the row. */
  private tagAddBtnEl!: HTMLButtonElement;

  // Pending images — attached to the entry, previewed below the textarea,
  // appended at the END of the text on submit.
  private pendingImages: PendingImage[] = [];
  private pendingImagesRowEl!: HTMLElement;
  /** Dedupe keys for images already in the pending strip: `r:<url>` remote, `l:<path>` local. */
  private knownImageUrls = new Set<string>();

  // ── Draft autosave ──────────────────────────────────────────────────────
  /** Crash-safe autosave of the entry being composed; null when unavailable. */
  private draftStore: CaptureDraftStore | null = null;
  private draftTimer: number | null = null;
  /** Drafts left over from an earlier session, newest first. */
  private draftPending: CaptureDraft[] = [];
  private draftBannerEl!: HTMLElement;
  /** "Autosaved HH:MM" reassurance under the input. */
  private draftStatusEl!: HTMLElement;

  // Random-quote ("金句") state
  private quoteBtn!: HTMLButtonElement;
  /** True while a pick is in flight — blocks double clicks. */
  private quoteBusy = false;
  /**
   * The text we inserted last, so a second click replaces it ("roll again")
   * instead of appending. Cleared as soon as the user edits the textarea, or
   * when the range no longer matches the current value.
   */
  private lastQuoteRange: { from: number; to: number; text: string } | null = null;
  /** Recently inserted highlight keys, so consecutive picks differ. */
  private recentQuoteKeys: string[] = [];
  /** Book of the most recent pick — the target of "another line from this book". */
  private lastQuoteBookId: string | null = null;
  /**
   * Dedupe stamp for the same-book gesture. On macOS a Ctrl+click can arrive as
   * both `contextmenu` and `click`; without this the pick would run twice.
   */
  private lastSameBookTrigger = 0;

  // Autocomplete state
  private autocompletePopupEl!: HTMLElement;
  private autocompleteItemsEl!: HTMLElement;
  private autocompleteActive = false;
  private autocompleteType: '@' | '#' | null = null;
  private autocompleteSelectedIndex = 0;
  private autocompleteSuggestions: string[] = [];
  private autocompleteStartPos = 0;  // position of @ or #
  private autocompleteQuery = '';

  // ── Quick-record via URL scheme ──────────────────────────────────────────
  /** Bound to the inner startRecording closure once buildInputCard runs. */
  startRecordingFn: (() => Promise<void>) | null = null;

  constructor(
    private readonly plugin: JournalPartnerPlugin,
    private readonly root: HTMLElement,
    private readonly onSubmitted: () => void | Promise<void>,
  ) { super(); }

  private get app() { return this.plugin.app; }
  private disposed = false;
  private submitting = false;
  private recordingBusy = false;

  isBusy(): boolean {
    return this.submitting || this.recordingBusy || this.quoteBusy;
  }

  onload(): void {
    this.buildInputCard(this.root);
    this.initDrafts();
    // The panel overlaps the editor, so it closes on any click outside itself
    // (and outside its "+" toggle) — not just outside the whole card.
    this.registerDomEvent(this.root.ownerDocument, 'click', evt => {
      if (!this.tagPickerActive) return;
      const target = evt.target as Node;
      if (this.tagPickerEl.contains(target) || this.tagAddBtnEl?.contains(target)) return;
      this.toggleTagPicker();
    });
  }

  onunload(): void {
    // Closing the view must not lose the last few keystrokes — the debounce
    // may still be pending.
    this.flushDraft();
    this.disposed = true;
    for (const image of this.pendingImages) {
      if (image.previewUrl) URL.revokeObjectURL(image.previewUrl);
    }
    this.pendingImages = [];
    this.knownImageUrls.clear();
    this.inputCardEl?.remove();
  }

  private buildInputCard(root: HTMLElement) {
    this.inputCardEl = root.createDiv({ cls: 'jp-capture-card' });

    // Recoverable draft from an earlier session — above the input, so it is
    // the first thing seen and can never be mistaken for typed text.
    this.draftBannerEl = this.inputCardEl.createDiv({ cls: 'jp-draft-banner' });
    this.draftBannerEl.hide();

    const inputWrapper = this.inputCardEl.createDiv({ cls: 'jp-capture-input-wrapper' });
    // Chips row + picker share one positioning context, so the picker drops
    // straight below the chips instead of below the whole input.
    // Tags on the left; in card mode the type pill takes the top-right corner.
    const headRow = inputWrapper.createDiv({ cls: 'jp-capture-head' });
    this.tagBarEl = headRow.createDiv({ cls: 'jp-tag-bar' });
    this.tagChipsRowEl = this.tagBarEl.createDiv({ cls: 'jp-tag-chips' });
    this.resetSelectedTags();

    this.tagPickerEl = this.tagBarEl.createDiv({ cls: 'jp-tag-picker' });
    this.buildTagPickerItems();
    this.tagPickerEl.hide();
    this.buildCardType(headRow);

    this.input = createCaptureInput(this.app, inputWrapper, this, {
      placeholder: t('capture.placeholder'),
      submitShortcut: () => this.plugin.settings.submitShortcut,
      onSubmit: () => { void this.handleSubmit(); },
      onChange: userEdit => this.onInputChanged(userEdit),
    });

    // Empty card chrome should be as easy to activate as the editor itself.
    // Keep this synchronous for the iOS keyboard, and only handle bare
    // containers: editor selections, tag chips, previews and buttons own
    // their clicks and must not have their focus/caret changed here.
    this.registerDomEvent(this.inputCardEl, 'click', evt => {
      if (evt.defaultPrevented || evt.button !== 0) return;
      const target = evt.target;
      if (
        target !== this.inputCardEl &&
        target !== inputWrapper &&
        target !== this.input.el &&
        target !== this.tagBarEl &&
        target !== this.tagChipsRowEl &&
        target !== this.pendingImagesRowEl
      ) return;
      this.input.focus();
    });

    // Images rendered inside the input (Live Preview embeds, or a link the
    // extractor left in place) preview on click, like the timeline's. Capture
    // phase on the input itself so CodeMirror never sees the click and moves
    // the caret into the embed instead.
    this.registerDomEvent(this.input.el, 'click', (evt: MouseEvent) => {
      const image = findImageTarget(evt.target);
      if (!image) return;
      evt.preventDefault();
      evt.stopPropagation();
      openImageLightbox(this.app, image, '');
    }, { capture: true });

    // Where the idea came from and what it connects to, right under its words.
    this.buildCardMeta(inputWrapper);

    // Pending-image strip — below the input, shows thumbnails of images
    // attached to the entry (links stay out of the text).
    this.pendingImagesRowEl = inputWrapper.createDiv({ cls: 'jp-pending-images' });
    this.refreshPendingImages();

    // Autosave reassurance — only visible while there is something to lose.
    this.draftStatusEl = inputWrapper.createDiv({ cls: 'jp-draft-status' });
    this.draftStatusEl.hide();

    // Our own suggestion popup — only used by the textarea fallback (the
    // embedded editor uses Obsidian's suggesters + MentionSuggest). Capture
    // phase so arrow/Enter/Escape are handled before the input sees them.
    inputWrapper.addEventListener('keydown', evt => {
      if (!this.autocompleteActive || evt.isComposing) return;
      let handled = true;
      if (evt.key === 'ArrowUp') this.navigateSuggestions('up');
      else if (evt.key === 'ArrowDown') this.navigateSuggestions('down');
      else if (evt.key === 'Enter' || evt.key === 'Tab') this.selectCurrentSuggestion();
      else if (evt.key === 'Escape') this.hideAutocompletePopup();
      else handled = false;
      if (handled) {
        evt.preventDefault();
        evt.stopPropagation();
      }
    }, true);
    // Image paste — handled by github-image-uploader when it's installed and
    // enabled: its document CAPTURE-phase listener runs first and calls
    // stopImmediatePropagation, so this listener never fires. Without the
    // uploader we fall back to staging the pasted image locally (saved to the
    // vault at submit time).
    //
    // Capture phase on the input itself: the embedded editor's own paste
    // handler would otherwise save the image as a vault attachment right away.
    // An element listener also works when the view lives in a popout window.
    this.registerDomEvent(this.input.el, 'paste', (evt: ClipboardEvent) => {
      const items = evt.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
        evt.preventDefault();
        evt.stopPropagation();
        const blob = item.getAsFile();
        if (!blob) continue;
        void (async () => {
          try {
            const saved = await this.saveImageLocallyForPending(blob);
            if (saved) new Notice(t('notice.imageStaged'));
          } catch (err) {
            new Notice(t('notice.imageFailed', { msg: err instanceof Error ? err.message : String(err) }));
          }
        })();
        return;
      }
    }, { capture: true });
    // Image drag & drop is not supported — tell the user to paste instead.
    // Capture phase so the editor doesn't import dropped files itself.
    this.registerDomEvent(this.input.el, 'drop', (e: DragEvent) => {
      const files = e.dataTransfer?.files;
      if (!files) return;
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) continue;
        e.preventDefault();
        e.stopPropagation();
        new Notice(t('notice.imageNoDrag'));
        return;
      }
    }, { capture: true });
    this.registerDomEvent(this.input.el, 'dragover', (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    }, { capture: true });

    // Autocomplete popup
    this.autocompletePopupEl = inputWrapper.createDiv({ cls: 'jp-autocomplete-popup' });
    this.autocompleteItemsEl = this.autocompletePopupEl.createDiv({ cls: 'jp-autocomplete-items' });
    this.autocompletePopupEl.addEventListener('click', (evt) => {
      const item = (evt.target as HTMLElement).closest('.jp-autocomplete-item');
      if (!item) return;
      const index = Array.from(this.autocompleteItemsEl.querySelectorAll('.jp-autocomplete-item')).indexOf(item);
      if (index >= 0) {
        this.autocompleteSelectedIndex = index;
        this.selectCurrentSuggestion();
      }
    });


    // Hidden file input for image upload
    const recBar = this.inputCardEl.createDiv({ cls: 'jp-recording-bar' });
    recBar.hide();
    const recWaveRow = recBar.createDiv({ cls: 'jp-recording-wave-row' });
    const recCanvas = recWaveRow.createEl('canvas', { cls: 'jp-recording-waveform' });
    const recMeta = recWaveRow.createDiv({ cls: 'jp-recording-meta' });
    const recTime = recMeta.createSpan({ cls: 'jp-recording-time', text: '00:00' });
    const recStatus = recMeta.createSpan({ cls: 'jp-recording-status', text: t('capture.recording') });
    // Centered stop button shown beneath the waveform while recording.
    const recStopBtn = recBar.createEl('button', {
      cls: 'jp-recording-stop',
      attr: { 'aria-label': t('common.cancel') },
    });
    setIcon(recStopBtn, 'square');

    let mediaRecorder: MediaRecorder | null = null;
    let audioChunks: Blob[] = [];
    let recordingTimeout: number | null = null;
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let rafId: number | null = null;
    let recordStartedAt = 0;
    // Realtime STT state
    let realtimeProcessor: ScriptProcessorNode | null = null;
    let realtimeTimer: number | null = null;
    let segmentFrames: Float32Array[] = []; // current VAD segment being built
    let vadSilenceSamples = 0; // consecutive silent samples within the segment
    let vadSegmentSamples = 0; // total samples in the current segment
    let lastTranscript = ''; // trailing text from the previous segment → prompt context
    let realtimeBaseCursor = 0; // insertion point for streamed text
    let realtimeRegionStart = 0; // textarea index where the streamed region begins
    let realtimeActive = false; // whether live streaming is on for this session
    let pendingFlush: Promise<void> = Promise.resolve(); // serialize segment sends
    let vadFirstSegment = true; // until the first segment flushes, allow an early first-word cut
    // Realtime STT swallows per-segment failures so one bad chunk doesn't kill
    // the session — but the user must hear about a systemic failure (wrong
    // endpoint/model/key) once, instead of "recording works, nothing appears".
    let sttErrorNotified = false;
    // VAD tuning (sample-based so it adapts to any sample rate).
    const VAD_FRAME = 4096;            // ScriptProcessor buffer size
    const VAD_ENERGY_RMS = 0.012;      // below this RMS → considered silence (lowered so brief in-speech dips aren't misread as pauses)
    const VAD_SILENCE_CUT_SAMPLES = 0.45; // 450ms of silence ends a segment — long enough to ride through mid-sentence breaths
    const VAD_MAX_SEG_SAMPLES = 4.0;   // force-cut a segment at 4s (caps worst-case latency)
    const VAD_MIN_SEG_SAMPLES = 0.8;   // drop segments shorter than 0.8s
    const VAD_FIRST_FLUSH_SAMPLES = 2.4; // first segment flushes early — but not so early it splits the opening sentence

    const formatDuration = (ms: number) => {
      const total = Math.floor(ms / 1000);
      const m = String(Math.floor(total / 60)).padStart(2, '0');
      const s = String(total % 60).padStart(2, '0');
      return `${m}:${s}`;
    };

    const teardownAnalyser = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (realtimeTimer !== null) {
        window.clearInterval(realtimeTimer);
        realtimeTimer = null;
      }
      if (realtimeProcessor) {
        try { realtimeProcessor.disconnect(); } catch { /* noop */ }
        realtimeProcessor = null;
      }
      if (audioCtx) {
        void audioCtx.close();
        audioCtx = null;
        analyser = null;
      }
      segmentFrames = [];
      vadSilenceSamples = 0;
      vadSegmentSamples = 0;
      lastTranscript = '';
    };

    // Pick the best supported recording mime, preferring m4a (mp4) and
    // gracefully degrading to webm. Chromium historically lacks audio/mp4
    // support, so探测 is mandatory rather than hard-coding.
    const pickRecordingMime = (): string => {
      const candidates = [
        'audio/mp4;codecs=mp4a.40.2',
        'audio/mp4',
        'audio/webm;codecs=opus',
        'audio/webm',
      ];
      for (const t of candidates) {
        try {
          if (MediaRecorder.isTypeSupported(t)) return t;
        } catch { /* keep probing */ }
      }
      return ''; // let the UA decide
    };

    const drawWaveform = () => {
      if (!analyser || !recCanvas) {
        rafId = null;
        return;
      }
      const ctx2d = recCanvas.getContext('2d');
      if (!ctx2d) {
        rafId = null;
        return;
      }
      const buf = new Uint8Array(analyser.fftSize);
      analyser.getByteTimeDomainData(buf);
      const w = recCanvas.width;
      const h = recCanvas.height;
      ctx2d.clearRect(0, 0, w, h);

      const stroke = getComputedStyle(recBar)
        .getPropertyValue('--jp-recording-stroke')
        .trim() || '#7c3aed';
      ctx2d.fillStyle = stroke;

      // Symmetric capsule bars mirrored around the horizontal mid-line.
      const barCount = 48;
      const gap = Math.max(1, w * 0.012);
      const barW = (w - gap * (barCount - 1)) / barCount;
      const mid = h / 2;
      const maxHalf = mid * 0.98; // let bars nearly touch the edges
      const minHalf = Math.max(1, h * 0.05); // baseline so bars always read
      const samplesPerBar = buf.length / barCount;
      const r = barW / 2; // fully rounded → capsule
      // Per-bar smoothing state, created once and reused across frames.
      const smoother = drawWaveform as unknown as { _smooth?: Float32Array };
      let smooth = smoother._smooth;
      if (!smooth) {
        smooth = new Float32Array(barCount);
        smoother._smooth = smooth;
      }
      const gain = 2.4; // amplify raw mic level (typically 0.1–0.3)

      for (let i = 0; i < barCount; i++) {
        // Peak amplitude in this bar's slice of samples.
        let peak = 0;
        const start = Math.floor(i * samplesPerBar);
        const end = Math.floor((i + 1) * samplesPerBar);
        for (let j = start; j < end; j++) {
          const v = Math.abs(buf[j] - 128) / 128; // 0..1
          if (v > peak) peak = v;
        }
        // Non-linear expansion so quiet speech still moves the bars visibly:
        // gain → clamp → sqrt curve lifts the lower end.
        const expanded = Math.sqrt(Math.min(1, peak * gain));
        // Smooth toward the new value to avoid jitter (attack/release).
        const prev = smooth[i];
        const target = expanded > prev ? expanded : prev * 0.82 + expanded * 0.18;
        smooth[i] = target;
        const half = Math.max(minHalf, target * maxHalf);
        const x = i * (barW + gap);
        // Top + bottom mirrored capsules.
        if (typeof ctx2d.roundRect === 'function') {
          ctx2d.beginPath();
          ctx2d.roundRect(x, mid - half, barW, half, r);
          ctx2d.fill();
          ctx2d.beginPath();
          ctx2d.roundRect(x, mid, barW, half, r);
          ctx2d.fill();
        } else {
          ctx2d.fillRect(x, mid - half, barW, half);
          ctx2d.fillRect(x, mid, barW, half);
        }
      }

      recTime.setText(formatDuration(performance.now() - recordStartedAt));
      rafId = window.requestAnimationFrame(drawWaveform);
    };

    const stopRecording = async () => {
      if (!mediaRecorder || mediaRecorder.state === 'inactive') return;
      // Freeze the live UI immediately so the waveform/duration stop the
      // moment the user clicks stop — don't wait for onstop or network.
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (realtimeTimer !== null) {
        window.clearInterval(realtimeTimer);
        realtimeTimer = null;
      }
      if (realtimeProcessor) {
        try { realtimeProcessor.disconnect(); } catch { /* noop */ }
        realtimeProcessor = null;
      }
      mediaRecorder.stop();
      mediaRecorder.stream.getTracks().forEach(track => track.stop());
      if (recordingTimeout !== null) {
        window.clearTimeout(recordingTimeout);
        recordingTimeout = null;
      }
    };

    const sttConfigured = () => {
      const s = this.plugin.settings;
      return s.sttEnabled && s.sttEndpoint.trim().length > 0 && s.sttApiKey.trim().length > 0;
    };

    const wantRealtime = () => sttConfigured() && this.plugin.settings.sttRealtime;

    // Append streamed text right after the streaming cursor, keeping the
    // caret at the end so the next chunk lands next to it.
    const appendStreamedText = (text: string) => {
      // Clamp: the user may have deleted text while dictation was running.
      const pos = Math.min(realtimeBaseCursor, this.input.getValue().length);
      this.input.replaceRange(text, pos, pos);
      realtimeBaseCursor = pos + text.length;
    };

    // Encode captured Float32 PCM frames into a standalone 16-bit PCM WAV
    // blob — independently decodable, so every chunk transcribes on its own.
    const encodeWav = (frames: Float32Array[], sampleRate: number): Blob => {
      const total = frames.reduce((n, f) => n + f.length, 0);
      if (total === 0) return new Blob([], { type: 'audio/wav' });
      const buffer = new ArrayBuffer(44 + total * 2);
      const view = new DataView(buffer);
      const writeStr = (off: number, s: string) => {
        for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
      };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + total * 2, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);          // PCM
      view.setUint16(22, 1, true);          // mono
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, total * 2, true);
      let off = 44;
      for (const frame of frames) {
        for (let i = 0; i < frame.length; i++) {
          let s = Math.max(-1, Math.min(1, frame[i]));
          view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
          off += 2;
        }
      }
      return new Blob([buffer], { type: 'audio/wav' });
    };

    // RMS energy of a PCM frame → drives voice-activity detection.
    const frameRms = (frame: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      return Math.sqrt(sum / frame.length);
    };

    // Transcribe one VAD segment with the previous segment's trailing text as
    // `prompt` context, then append the result. Serialized so segments are
    // sent in order even if transcription outpaces real time.
    const transcribeSegment = (frames: Float32Array[], sr: number) => {
      pendingFlush = pendingFlush.then(async () => {
        if (this.disposed) return;
        const wav = encodeWav(frames, sr);
        if (wav.size < 4000) return; // too short → unstable transcript, skip
        try {
          // Feed the tail of the prior transcript as context so cross-segment
          // homophones / word-boundary carryover resolve correctly.
          const promptText = lastTranscript.slice(-64);
          const t = (await this.transcribeAudio(wav, promptText)).trim();
          if (!this.disposed && t.length > 0) {
            appendStreamedText(t);
            lastTranscript = (lastTranscript + t).slice(-256);
          }
        } catch (err) {
          // A failed segment shouldn't kill the live session — drop and continue,
          // but surface the first failure so a bad endpoint/model/key isn't a
          // silent dead end.
          if (!sttErrorNotified) {
            sttErrorNotified = true;
            new Notice(
              t('notice.sttFailed', {
                msg: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }
      });
    };

    // Flush whatever is currently accumulated in the segment buffer. Used both
    // by the max-length force-cut and by the final flush on stop.
    const flushCurrentSegment = () => {
      if (!audioCtx) return;
      if (segmentFrames.length === 0) return;
      const sr = audioCtx.sampleRate;
      const seg = segmentFrames;
      segmentFrames = [];
      vadSegmentSamples = 0;
      vadSilenceSamples = 0;
      if (seg.reduce((n, f) => n + f.length, 0) / sr < VAD_MIN_SEG_SAMPLES) return;
      vadFirstSegment = false;
      void transcribeSegment(seg, sr);
    };

    // Inspect an incoming PCM frame for voice activity; either accumulate it
    // into the current segment or cut at a silence boundary and transcribe.
    const ingestFrame = (frame: Float32Array) => {
      if (!audioCtx) return;
      const sr = audioCtx.sampleRate;
      segmentFrames.push(new Float32Array(frame));
      vadSegmentSamples += frame.length;

      const silent = frameRms(frame) < VAD_ENERGY_RMS;
      vadSilenceSamples = silent ? vadSilenceSamples + frame.length : 0;

      // Cut after a pause (natural phrase boundary) — best accuracy per send.
      if (vadSilenceSamples >= VAD_SILENCE_CUT_SAMPLES * sr
          && vadSegmentSamples >= VAD_MIN_SEG_SAMPLES * sr) {
        flushCurrentSegment();
        return;
      }
      // First segment flushes early (before any pause) so the user sees the
      // first words quickly instead of waiting for a silence boundary.
      if (vadFirstSegment && vadSegmentSamples >= VAD_FIRST_FLUSH_SAMPLES * sr) {
        flushCurrentSegment();
        return;
      }
      // Force-cut overly long segments so latency stays bounded.
      if (vadSegmentSamples >= VAD_MAX_SEG_SAMPLES * sr) {
        flushCurrentSegment();
      }
    };

    const insertAtCursor = (text: string) => {
      const { from, to } = this.input.getSelection();
      this.input.replaceRange(text + ' ', from, to);
    };

    this.register(() => {
      this.startRecordingFn = null;
      if (mediaRecorder) {
        mediaRecorder.onstop = null;
        mediaRecorder.ondataavailable = null;
        if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
        mediaRecorder.stream.getTracks().forEach(track => track.stop());
      }
      if (recordingTimeout !== null) window.clearTimeout(recordingTimeout);
      teardownAnalyser();
    });

    const startRecording = async () => {
      if (this.disposed || this.recordingBusy) return;
      this.recordingBusy = true;
      let stream: MediaStream | undefined;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (this.disposed) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        audioChunks = [];
        const mime = pickRecordingMime();
        mediaRecorder = mime
          ? new MediaRecorder(stream, { mimeType: mime })
          : new MediaRecorder(stream);
        const outType = mime.startsWith('audio/mp4') ? 'audio/mp4' : 'audio/webm';

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) audioChunks.push(e.data);
        };

        mediaRecorder.onstop = async () => {
          // Flush the tail segment and snapshot the in-flight chain BEFORE
          // any await. We must insert the audio embed *after* every queued
          // segment's `appendStreamedText` has run, otherwise a slow final
          // segment would land AFTER the embed (re-ordering the text).
          //
          // We capture `pendingFlush` here and await it (no timeout race) so
          // the chain fully drains. The waveform is torn down immediately so
          // the UI doesn't appear stuck; only the final text append waits on
          // the network. A genuinely-hung segment is rare; if it happens the
          // user can reload the plugin and the text already on screen is kept.
          if (realtimeActive && audioCtx) flushCurrentSegment();
          const flushChain = pendingFlush;
          teardownAnalyser();
          const audioBlob = new Blob(audioChunks, { type: outType });
          const wantSTT = sttConfigured();
          // Keep the recBar visible with a breathing effect while we finish
          // the final transcription. The stop button is hidden (recording
          // already stopped) and the icon group + NOTE button stay hidden
          // until the final text has landed (so the user sees the result
          // appear together with the action buttons coming back).
          recStatus.setText(t('capture.transcribing'));
          recBar.addClass('is-transcribing');
          recBar.show();
          try {
            const audioEmbed = await this.saveAudioToVault(audioBlob);
            if (this.disposed) return;
            let text = '';
            // In realtime mode, keep the streamed draft as-is (faster, no
            // extra API call) and just append audio. In non-realtime mode,
            // transcribe the full recording now.
            if (!realtimeActive && wantSTT) {
              try {
                text = (await this.transcribeAudio(audioBlob)).trim();
              } catch (err) {
                new Notice(t('notice.sttFailed', { msg: err instanceof Error ? err.message : String(err) }));
              }
            }
            // Drain any still-in-flight live segments before we touch the
            // text again. This guarantees the embed lands at the end of the
            // streamed text, never in the middle.
            await flushChain;
            if (this.disposed) return;
            if (realtimeActive) {
              // Keep the live draft; append the audio embed after it.
              appendStreamedText(` ${audioEmbed}`);
            } else {
              insertAtCursor(text.length > 0 ? `${text} ${audioEmbed}` : audioEmbed);
            }
          } catch (err) {
            new Notice(t('notice.recSaveFailed', { msg: err instanceof Error ? err.message : String(err) }));
          } finally {
            this.recordingBusy = false;
            // RecBar fades out and the action bar (icon group + NOTE button)
            // comes back together — the user sees the result and the controls
            // to act on it arrive in the same beat.
            recBar.removeClass('is-transcribing');
            recBar.removeClass('jp-bar-entering');
            recBar.hide();
            actions.removeClass('is-recording');
          }
        };

        mediaRecorder.start();

        // Decide live-streaming for this session.
        realtimeActive = wantRealtime();

        // Wire up the live waveform + duration. Do NOT connect analyser to
        // destination — that would route mic back to speakers and cause feedback.
        try {
          const Ctor = window.AudioContext
            || (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!Ctor) throw new Error('AudioContext unavailable');
          audioCtx = new Ctor();
          const source = audioCtx.createMediaStreamSource(stream);
          analyser = audioCtx.createAnalyser();
          analyser.fftSize = 1024;
          source.connect(analyser);

          // Realtime capture: tap the same source via a ScriptProcessor and
          // segment by voice activity (silence boundaries) for transcription.
          if (realtimeActive) {
            realtimeRegionStart = this.input.getSelection().from;
            realtimeBaseCursor = realtimeRegionStart;
            lastTranscript = '';
            segmentFrames = [];
            vadSilenceSamples = 0;
            vadSegmentSamples = 0;
            vadFirstSegment = true;
            const sp = audioCtx.createScriptProcessor(VAD_FRAME, 1, 1);
            sp.onaudioprocess = (ev: AudioProcessingEvent) => {
              ingestFrame(ev.inputBuffer.getChannelData(0));
            };
            source.connect(sp);
            // ScriptProcessor must connect somewhere to fire; analyser suffices.
            sp.connect(analyser);
            realtimeProcessor = sp;
          }

          // Reveal the bar FIRST, then measure — reading clientWidth while
          // display:none returns 0 and the canvas ends up 1px wide (invisible).
          // The `jp-bar-entering` class triggers a one-shot fade+slide
          // animation; we remove it after hide so the next show replays it.
          recStatus.setText(realtimeActive ? t('capture.realtimeTranscribing') : t('capture.recording'));
          recBar.show();
          recBar.addClass('jp-bar-entering');
          const dpr = window.devicePixelRatio || 1;
          recCanvas.width = Math.max(1, recCanvas.clientWidth) * dpr;
          recCanvas.height = Math.max(1, recCanvas.clientHeight) * dpr;
          recordStartedAt = performance.now();
          rafId = window.requestAnimationFrame(drawWaveform);
        } catch {
          // Analyser/realtime are optional — recording still works without them.
        }

        // Switch the mic icon to a stop square first so the user gets
        // immediate click feedback, then add the is-recording class so the
        // colour change is animated (not a flash). Trigger the focus-
        // recording mode (icon group + submit collapse) at the same time
        // as the recBar reveal so the two animations overlap and feel like
        // a single transition rather than a sequence.
        setIcon(micBtn, 'square');
        micBtn.addClass('is-recording');
        actions.addClass('is-recording');

        recordingTimeout = window.setTimeout(() => {
          void stopRecording();
          new Notice(t('notice.recAutoStopped'));
        }, 5 * 60 * 1000);
      } catch (err) {
        this.recordingBusy = false;
        stream?.getTracks().forEach(track => track.stop());
        if (this.disposed) return;
        new Notice(t('notice.micFailed', { msg: err instanceof Error ? err.message : String(err) }));
      }
    };

    // Expose to beginRecording() so the URL handler can trigger recording.
    this.startRecordingFn = startRecording;

    const actions = this.inputCardEl.createDiv({ cls: 'jp-capture-actions' });

    const buttonRow = actions.createDiv({ cls: 'jp-capture-button-row' });

    // Journal entry ⇄ card note — the first choice, so it leads the row.
    this.buildModeSwitch(buttonRow);

    // Random-quote button — pulls one highlight from WeRead and inserts it
    // into the textarea (the "golden sentence" shortcut). Ctrl/Cmd+click (or
    // right-click) draws another line from the same book.
    this.quoteBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-quote-btn',
      attr: {
        'aria-label': t('capture.randomQuote'),
        title: this.plugin.settings.quoteSameBookReroll
          ? t('capture.randomQuoteHint')
          : t('capture.randomQuote'),
      },
    });
    setIcon(this.quoteBtn, 'book-open');
    this.refreshQuoteButton();
    this.quoteBtn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      const sameBook = this.plugin.settings.quoteSameBookReroll
        && (evt.ctrlKey || evt.metaKey);
      void this.insertRandomQuote(sameBook);
    });
    // macOS turns Ctrl+click into a context menu and never fires `click`, so
    // the same gesture has to come through here. The button has no context menu
    // of its own, so hijacking it costs nothing.
    this.quoteBtn.addEventListener('contextmenu', (evt) => {
      if (!this.plugin.settings.quoteSameBookReroll) return;
      evt.preventDefault();
      evt.stopPropagation();
      void this.insertRandomQuote(true);
    });

    // Image button — opens the hidden file picker. The selected file is
    // handled by github-image-uploader when it's installed: it registers a
    // capture-phase `change` listener on document that runs BEFORE this
    // input's own target-phase listener and calls stopImmediatePropagation,
    // so its upload/local-save modal takes over. When the uploader is NOT
    // installed, our own listener below fires instead and saves the image to
    // the vault — the button works for everyone.
    const imageBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-image-btn',
      attr: { 'aria-label': t('capture.uploadImage') },
    });
    setIcon(imageBtn, 'image');
    imageBtn.addEventListener('click', () => {
      // Point workspace.activeEditor at the capture box so an uploader that
      // inserts via the editor API writes here, not into the open note.
      this.input.markActive();
      imageFileInput.click();
    });

    // Hidden file input for image upload — triggers the file picker only.
    const imageFileInput = this.inputCardEl.createEl('input', {
      cls: 'jp-capture-image-input',
      attr: {
        type: 'file',
        accept: 'image/*',
      },
    });
    imageFileInput.hide();
    // Fallback handler when github-image-uploader isn't installed (see above).
    imageFileInput.addEventListener('change', runAsync(async () => {
      const files = imageFileInput.files;
      if (!files || files.length === 0) return;
      const file = files[0];
      imageFileInput.value = '';
      if (!file.type.startsWith('image/')) return;
      try {
        const saved = await this.saveImageLocallyForPending(file);
        if (saved) new Notice(t('notice.imageSavedLocal'));
      } catch (err) {
        new Notice(t('notice.imageFailed', { msg: err instanceof Error ? err.message : String(err) }));
      }
    }));

    // Microphone button
    const micBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-mic-btn',
      attr: { 'aria-label': t('capture.record') },
    });
    setIcon(micBtn, 'mic');

    // Shared stop path: stop recording + restore the idle UI (icon group,
    // submit button) with a smooth transition. The actual text insert /
    // transcription runs async in onstop, independent of this UI restore.
    //
    // We deliberately keep `actions.is-recording` set here so the icon group
    // and NOTE button stay hidden until the final text has been written. The
    // recBar is switched to its "transcribing" state by onstop, and only
    // removed from .is-recording once the last segment has landed.
    const doStop = async () => {
      await stopRecording();
      micBtn.removeClass('is-recording');
      setIcon(micBtn, 'mic');
    };

    micBtn.addEventListener('click', runAsync(async () => {
      if (!mediaRecorder || mediaRecorder.state === 'inactive') {
        await startRecording();
      } else {
        await doStop();
      }
    }));

    // Stop button centered under the waveform.
    recStopBtn.addEventListener('click', () => void doStop());

    // Task button
    this.taskBtn = buttonRow.createEl('button', {
      cls: 'jp-capture-task-btn',
      attr: { 'aria-label': t('capture.toggleTask') },
    });
    this.setTaskMode(this.isTaskMode);
    this.taskBtn.addEventListener('click', () => {
      this.setTaskMode(!this.isTaskMode);
    });

    this.submitBtn = actions.createEl('button', {
      cls: 'jp-capture-submit',
    });
    this.submitIconEl = this.submitBtn.createSpan({ attr: { 'aria-hidden': 'true' } });
    this.submitLabel = this.submitBtn.createSpan();
    this.renderSubmitLabel();
    this.submitBtn.addEventListener('click', () => {
      void this.handleSubmit();
    });

    this.refreshSubmitState();
  }

  /**
   * A strip that folds open in card mode. It stays in the layout (so it can
   * animate) but is inert while closed: no tab stops, hidden from readers.
   */
  private createCardCollapse(parent: HTMLElement, cls: string): { outer: HTMLElement; inner: HTMLElement } {
    const outer = parent.createDiv({ cls: `jp-card-collapse ${cls}` });
    outer.setAttr('inert', '');
    outer.setAttr('aria-hidden', 'true');
    return { outer, inner: outer.createDiv({ cls: 'jp-card-collapse-inner' }) };
  }

  private setCardCollapseOpen(el: HTMLElement, open: boolean): void {
    el.toggleClass('is-open', open);
    if (open) {
      el.removeAttribute('inert');
      el.removeAttribute('aria-hidden');
    } else {
      el.setAttr('inert', '');
      el.setAttr('aria-hidden', 'true');
    }
  }

  /** Two-segment switch: journal entry or card note. */
  private buildModeSwitch(parent: HTMLElement): void {
    this.modeSwitchEl = parent.createDiv({
      cls: 'jp-mode-switch',
      attr: { role: 'radiogroup', 'aria-label': t('card.toggle') },
    });
    this.modeSwitchEl.createSpan({ cls: 'jp-mode-switch-thumb', attr: { 'aria-hidden': 'true' } });
    const option = (card: boolean, icon: string, label: string): void => {
      const btn = this.modeSwitchEl.createEl('button', {
        cls: 'jp-mode-switch-option',
        attr: { type: 'button', role: 'radio', 'aria-label': label, title: label },
      });
      btn.dataset.mode = card ? 'card' : 'note';
      setIcon(btn, icon);
      btn.addEventListener('click', evt => {
        evt.stopPropagation();
        if (this.isCardMode !== card) this.setCardMode(card);
        // Switching mid-thought: keep typing where the caret was.
        this.input.focus();
      });
    };
    option(false, 'pencil', t('card.modeNote'));
    option(true, 'sticky-note', t('card.modeCard'));
    // Arrow keys move between the two options, as in any radio group.
    this.registerDomEvent(this.modeSwitchEl, 'keydown', (evt: KeyboardEvent) => {
      if (evt.key !== 'ArrowLeft' && evt.key !== 'ArrowRight') return;
      evt.preventDefault();
      this.setCardMode(evt.key === 'ArrowRight');
      this.modeSwitchEl
        .querySelector<HTMLElement>(`[data-mode="${this.isCardMode ? 'card' : 'note'}"]`)
        ?.focus();
    });
    parent.createSpan({ cls: 'jp-capture-button-divider', attr: { 'aria-hidden': 'true' } });
    this.syncModeSwitch();
  }

  private syncModeSwitch(): void {
    this.modeSwitchEl.dataset.mode = this.isCardMode ? 'card' : 'note';
    this.modeSwitchEl.querySelectorAll<HTMLElement>('.jp-mode-switch-option').forEach(btn => {
      const checked = (btn.dataset.mode === 'card') === this.isCardMode;
      btn.setAttr('aria-checked', String(checked));
      btn.tabIndex = checked ? 0 : -1;
    });
  }

  /** Type pill in the top-right corner; opens a menu of the configured types. */
  private buildCardType(parent: HTMLElement): void {
    this.cardTypeBtn = parent.createEl('button', {
      cls: 'jp-card-type-pill',
      attr: { type: 'button', 'aria-haspopup': 'menu', 'aria-label': t('card.type'), title: t('card.type') },
    });
    this.cardTypeLabelEl = this.cardTypeBtn.createSpan({ cls: 'jp-card-type-label' });
    setIcon(this.cardTypeBtn.createSpan({ cls: 'jp-card-type-caret', attr: { 'aria-hidden': 'true' } }), 'chevron-down');
    this.cardTypeBtn.addEventListener('click', evt => {
      evt.stopPropagation();
      const menu = new Menu();
      for (const type of this.plugin.settings.cardTypes ?? []) {
        menu.addItem(item => item
          .setTitle(cardTypeLabel(type))
          .setChecked(type === this.cardType)
          .onClick(() => {
            this.cardType = type;
            this.syncCardType();
            this.scheduleDraftSave();
            this.input.focus();
          }));
      }
      const rect = this.cardTypeBtn.getBoundingClientRect();
      menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: false });
    });
    this.syncCardType();
  }

  /** Keep the chosen type valid against the settings and show it on the pill. */
  private syncCardType(): void {
    const types = this.plugin.settings.cardTypes ?? [];
    if (!types.includes(this.cardType)) this.cardType = types[0] ?? '';
    this.cardTypeLabelEl.setText(this.cardType ? cardTypeLabel(this.cardType) : t('card.type'));
  }

  /** Source and related-card fields below the content, shown in card mode. */
  private buildCardMeta(parent: HTMLElement): void {
    const { outer, inner } = this.createCardCollapse(parent, 'jp-card-meta');
    this.cardMetaEl = outer;

    const sourceRow = inner.createEl('label', { cls: 'jp-card-meta-field' });
    setIcon(sourceRow.createSpan({ cls: 'jp-card-meta-icon', attr: { 'aria-hidden': 'true' } }), 'quote');
    this.cardSourceEl = sourceRow.createEl('input', {
      cls: 'jp-card-source',
      attr: { type: 'text', placeholder: t('card.sourcePlaceholder'), 'aria-label': t('card.source') },
    });

    // Related cards: chips for what is linked, a search box for adding more.
    this.cardLinksFieldEl = inner.createDiv({ cls: 'jp-card-meta-field jp-card-links-field' });
    setIcon(this.cardLinksFieldEl.createSpan({ cls: 'jp-card-meta-icon', attr: { 'aria-hidden': 'true' } }), 'link');
    this.cardLinkChipsEl = this.cardLinksFieldEl.createDiv({ cls: 'jp-card-link-chips' });
    this.cardLinksEl = this.cardLinksFieldEl.createEl('input', {
      cls: 'jp-card-links',
      attr: {
        type: 'text',
        placeholder: t('card.linksPlaceholder'),
        'aria-label': t('card.links'),
        autocomplete: 'off',
      },
    });
    this.renderCardLinkChips();

    // Suggestions live outside the folding strip (which clips its content), in
    // the wrapper that every other popup of this card is positioned against.
    this.cardLinkSuggestEl = parent.createDiv({ cls: 'jp-card-link-suggest' });
    this.cardLinkSuggestEl.hide();
    this.registerDomEvent(this.cardLinkSuggestEl, 'mousedown', evt => evt.preventDefault());

    this.registerDomEvent(this.cardSourceEl, 'input', () => this.scheduleDraftSave());
    this.registerDomEvent(this.cardLinksEl, 'input', () => this.refreshCardLinkSuggest());
    this.registerDomEvent(this.cardLinksEl, 'focus', () => this.refreshCardLinkSuggest());
    this.registerDomEvent(this.cardLinksEl, 'blur', () => this.hideCardLinkSuggest());
    this.registerDomEvent(this.cardLinksEl, 'keydown', (evt: KeyboardEvent) => this.onCardLinkKey(evt));
    // Enter in the source line submits, the same as the shortcut in the body.
    this.registerDomEvent(this.cardSourceEl, 'keydown', (evt: KeyboardEvent) => {
      if (evt.key !== 'Enter' || evt.isComposing) return;
      evt.preventDefault();
      void this.handleSubmit();
    });
  }

  /** Notes that can be linked and are not yet, best match first. */
  private findCardLinkCandidates(query: string): CardLinkCandidate[] {
    const folder = (this.plugin.settings.cardFolder ?? '').trim();
    const linked = new Set(this.cardLinks);
    const all = this.cardLinkScopeVault;
    const items: CardLinkCandidate[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const isCard = isCardPath(file.path, folder);
      if (!all && !isCard) continue;
      const link = this.app.metadataCache.fileToLinktext(file, '');
      if (linked.has(link) || linked.has(file.basename)) continue;
      if (isCard) {
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
        const type = typeof fm?.type === 'string' ? fm.type : '';
        const { id, title } = cardNameParts(file);
        const when = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(id);
        items.push({
          link,
          basename: file.basename,
          title: title || id,
          meta: [type ? cardTypeLabel(type) : '', when ? `${when[2]}-${when[3]} ${when[4]}:${when[5]}` : '']
            .filter(Boolean).join(' · '),
          extra: [fm?.tags, fm?.source, type].flat().filter(v => typeof v === 'string').join(' '),
          recency: file.stat.ctime,
        });
      } else {
        const parent = file.parent?.path ?? '';
        items.push({
          link,
          basename: file.basename,
          title: file.basename,
          meta: parent === '/' ? '' : parent,
          extra: parent,
          recency: file.stat.mtime,
        });
      }
    }
    return matchLinkCandidates(items, query, 8);
  }

  private refreshCardLinkSuggest(): void {
    if (!this.isCardMode) return;
    const query = this.cardLinksEl.value;
    this.cardLinkMatches = this.findCardLinkCandidates(query);
    this.cardLinkIndex = Math.min(this.cardLinkIndex, Math.max(0, this.cardLinkMatches.length - 1));
    const box = this.cardLinkSuggestEl;
    box.empty();

    // Scope: the card folder, or — one switch away — the whole vault.
    const head = box.createDiv({ cls: 'jp-card-link-head' });
    head.createSpan({
      cls: 'jp-card-link-scope',
      text: this.cardLinkScopeVault ? t('card.scopeVault') : t('card.scopeCards'),
    });
    const toggle = head.createDiv({
      cls: `checkbox-container jp-card-link-switch${this.cardLinkScopeVault ? ' is-enabled' : ''}`,
      attr: {
        role: 'switch',
        'aria-checked': String(this.cardLinkScopeVault),
        'aria-label': t('card.scopeSwitch'),
        title: t('card.scopeSwitch'),
      },
    });
    toggle.addEventListener('click', () => {
      this.cardLinkScopeVault = !this.cardLinkScopeVault;
      this.cardLinkIndex = 0;
      this.cardLinksEl.focus();
      this.refreshCardLinkSuggest();
    });

    if (this.cardLinkMatches.length === 0) {
      box.createDiv({
        cls: 'jp-card-link-empty',
        text: query.trim().length > 0
          ? t('card.linksNone')
          : this.cardLinkScopeVault ? t('card.linksNoNotes') : t('card.linksNoCards'),
      });
    }
    this.cardLinkMatches.forEach((item, index) => {
      const row = box.createDiv({
        cls: `jp-card-link-item${index === this.cardLinkIndex ? ' is-selected' : ''}`,
      });
      row.createDiv({ cls: 'jp-card-link-item-title', text: item.title });
      if (item.meta) row.createDiv({ cls: 'jp-card-link-item-meta', text: item.meta });
      row.addEventListener('click', () => this.addCardLink(item.link));
      row.addEventListener('mousemove', () => {
        if (this.cardLinkIndex === index) return;
        this.cardLinkIndex = index;
        this.refreshCardLinkSelection();
      });
    });

    // A compact panel under the field it belongs to, inside the card.
    box.show();
    const field = this.cardLinksFieldEl;
    const room = (box.offsetParent as HTMLElement | null)?.clientWidth ?? box.offsetWidth;
    // The field is right-aligned, so the panel lines up with its right edge.
    const left = Math.max(0, Math.min(field.offsetLeft + field.offsetWidth - box.offsetWidth, room - box.offsetWidth));
    box.setCssProps({
      top: `${field.offsetTop + field.offsetHeight + 4}px`,
      left: `${left}px`,
    });
  }

  private refreshCardLinkSelection(): void {
    this.cardLinkSuggestEl.querySelectorAll('.jp-card-link-item').forEach((row, index) => {
      row.toggleClass('is-selected', index === this.cardLinkIndex);
    });
  }

  private hideCardLinkSuggest(): void {
    this.cardLinkSuggestEl?.hide();
    this.cardLinkIndex = 0;
  }

  private onCardLinkKey(evt: KeyboardEvent): void {
    if (evt.isComposing) return;
    const open = this.cardLinkSuggestEl.isShown() && this.cardLinkMatches.length > 0;
    if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
      if (!open) {
        this.refreshCardLinkSuggest();
      } else {
        const step = evt.key === 'ArrowDown' ? 1 : -1;
        const count = this.cardLinkMatches.length;
        this.cardLinkIndex = (this.cardLinkIndex + step + count) % count;
        this.refreshCardLinkSelection();
      }
      evt.preventDefault();
    } else if (evt.key === 'Enter' || evt.key === 'Tab') {
      const pick = open ? this.cardLinkMatches[this.cardLinkIndex] : undefined;
      if (pick) {
        evt.preventDefault();
        this.addCardLink(pick.link);
      } else if (evt.key === 'Enter') {
        // Nothing to pick: a typed `[[name]]` still counts, otherwise ignore.
        evt.preventDefault();
        this.absorbTypedCardLinks();
      }
    } else if (evt.key === 'Escape' && open) {
      evt.preventDefault();
      evt.stopPropagation();
      this.hideCardLinkSuggest();
    } else if (evt.key === 'Backspace' && this.cardLinksEl.value.length === 0 && this.cardLinks.length > 0) {
      // Backspace in an empty box takes back the last pick, like any chip input.
      this.removeCardLink(this.cardLinks[this.cardLinks.length - 1]);
    }
  }

  /** Turn `[[name]]` typed (or pasted) into the box into chips. */
  private absorbTypedCardLinks(): void {
    const typed = extractWikilinks(this.cardLinksEl.value);
    if (typed.length === 0) return;
    for (const name of typed) {
      if (!this.cardLinks.includes(name)) this.cardLinks.push(name);
    }
    this.cardLinksEl.value = '';
    this.renderCardLinkChips();
    this.refreshCardLinkSuggest();
    this.scheduleDraftSave();
  }

  private addCardLink(name: string): void {
    if (!this.cardLinks.includes(name)) this.cardLinks.push(name);
    this.cardLinksEl.value = '';
    this.cardLinkIndex = 0;
    this.renderCardLinkChips();
    // Stay in the box: linking several cards in a row is the common case.
    this.cardLinksEl.focus();
    this.refreshCardLinkSuggest();
    this.scheduleDraftSave();
  }

  private removeCardLink(name: string): void {
    this.cardLinks = this.cardLinks.filter(link => link !== name);
    this.renderCardLinkChips();
    this.refreshCardLinkSuggest();
    this.scheduleDraftSave();
  }

  private setCardLinks(names: string[]): void {
    this.cardLinks = [...new Set(names)];
    this.cardLinksEl.value = '';
    this.renderCardLinkChips();
  }

  private renderCardLinkChips(): void {
    this.cardLinkChipsEl.empty();
    for (const name of this.cardLinks) {
      // A link may carry a folder (`Notes/Idea`); the chip shows the note's name.
      const file = this.app.metadataCache.getFirstLinkpathDest(name, '');
      const { id, title } = file instanceof TFile
        ? cardNameParts(file)
        : parseCardBaseName(name.split('/').pop() ?? name);
      const chip = this.cardLinkChipsEl.createSpan({ cls: 'jp-card-link-chip', attr: { title: name } });
      chip.createSpan({ cls: 'jp-card-link-chip-text', text: title || id });
      const remove = chip.createEl('button', {
        cls: 'jp-card-link-chip-remove',
        attr: { type: 'button', 'aria-label': t('card.linkRemove') },
      });
      setIcon(remove, 'x');
      remove.addEventListener('click', evt => {
        evt.stopPropagation();
        this.removeCardLink(name);
      });
    }
  }

  /** Related cards as saved in a draft: `[[a]] [[b]]`. */
  private cardLinksText(): string {
    return this.cardLinks.map(name => `[[${name}]]`).join(' ');
  }

  private renderSubmitLabel(): void {
    setIcon(this.submitIconEl, this.isCardMode ? 'sticky-note' : 'send');
    this.submitLabel.setText(this.isCardMode ? t('card.submit') : 'NOTE');
  }

  /**
   * Flip the composer between journal entry and card note. What was typed
   * stays. Card and task are different kinds of entry, so the task button
   * steps aside in card mode and its state comes back on the way out.
   */
  private setCardMode(enabled: boolean): void {
    // Any switch other than the tab's own is the user's choice and sticks.
    this.cardModeFromTab = false;
    const changed = this.isCardMode !== enabled;
    const leavingTags = this.modeDefaultTags();
    this.isCardMode = enabled;
    if (changed) {
      // Each mode starts from its own tags; whatever the user picked stays.
      this.selectedTags = swapDefaultTags(this.selectedTags, leavingTags, this.modeDefaultTags());
      this.refreshTagChips();
    }
    if (changed && enabled) {
      this.taskModeBeforeCard = this.isTaskMode;
      if (this.isTaskMode) this.setTaskMode(false);
    } else if (changed && this.taskModeBeforeCard) {
      this.taskModeBeforeCard = false;
      this.setTaskMode(true);
    }
    // Types may have been edited in settings since the last time.
    if (enabled) this.syncCardType();
    this.inputCardEl.toggleClass('is-card-mode', enabled);
    this.setCardCollapseOpen(this.cardMetaEl, enabled);
    if (!enabled) this.hideCardLinkSuggest();
    this.syncModeSwitch();
    this.input.setPlaceholder(enabled ? t('card.placeholder') : t('capture.placeholder'));
    this.renderSubmitLabel();
    this.refreshSubmitState();
    this.scheduleDraftSave();
  }

  /**
   * The Cards tab opens card mode, and leaving it closes it again — unless the
   * user chose the mode themselves or has already started writing a card.
   */
  public followCardsTab(onTab: boolean): void {
    if (this.disposed || !this.plugin.settings.cardsEnabled) return;
    if (onTab) {
      if (this.isCardMode) return;
      this.setCardMode(true);
      this.cardModeFromTab = true;
      return;
    }
    if (!this.cardModeFromTab) return;
    this.cardModeFromTab = false;
    const started = this.input.getValue().trim().length > 0
      || this.cardSourceEl.value.trim().length > 0
      || this.cardLinks.length > 0
      || this.pendingImages.length > 0;
    if (this.isCardMode && !started) this.setCardMode(false);
  }

  /** Card notes were switched off while a card was being written: back to a plain entry. */
  public refreshCardsEnabled(): void {
    if (this.disposed || this.plugin.settings.cardsEnabled) return;
    if (this.isCardMode) this.setCardMode(false);
  }

  /** The tags a new entry starts with in the current mode. */
  private modeDefaultTags(card = this.isCardMode): string[] {
    return (card ? this.plugin.settings.cardDefaultTags : this.plugin.settings.defaultTags) ?? [];
  }

  /** Enter card mode from outside (command palette, editor context menu). */
  public beginCard(prefill: { content?: string; source?: string } = {}): void {
    if (this.disposed || !this.plugin.settings.cardsEnabled) return;
    this.setCardMode(true);
    if (prefill.content && this.input.getValue().trim().length === 0) {
      this.input.setValue(prefill.content);
    }
    if (prefill.source !== undefined) this.cardSourceEl.value = prefill.source;
    this.input.focus();
  }

  /** Keep the task-mode value and its button presentation in sync. */
  private setTaskMode(enabled: boolean): void {
    this.isTaskMode = enabled;
    this.taskBtn.toggleClass('is-active', enabled);
    setIcon(this.taskBtn, enabled ? 'square-check' : 'list');
    this.scheduleDraftSave();
  }

  // ── Random quote ("金句") ────────────────────────────────────────────────

  /**
   * Pull one random WeRead highlight and drop it into the input.
   *
   * Repeat clicks *replace* the previously inserted quote, so the button reads
   * as "roll again". As soon as the user edits the textarea, quotes are
   * inserted at the caret instead and their own text is never overwritten.
   *
   * @param sameBook draw another line from the book of the previous pick
   *                 (Ctrl/Cmd+click). Falls back to a normal pick when there is
   *                 no previous book, e.g. on the very first click.
   */
  private async insertRandomQuote(sameBook = false): Promise<void> {
    if (this.disposed || this.quoteBusy) return;

    const settings = this.plugin.settings;
    if (settings.wereadApiKey.trim().length === 0) {
      new Notice(t('quote.noApiKey'));
      return;
    }

    const pluginDir = this.plugin.manifest.dir;
    if (!pluginDir) {
      new Notice(t('quote.failed', { msg: t('quote.noPluginDir') }));
      return;
    }

    // Collapse the macOS Ctrl+click double gesture (contextmenu + click).
    if (sameBook) {
      const now = Date.now();
      if (now - this.lastSameBookTrigger < 300) return;
      this.lastSameBookTrigger = now;
    }

    const bookId = sameBook && this.lastQuoteBookId ? this.lastQuoteBookId : undefined;
    const wantSameBook = bookId !== undefined;

    // Keep the tooltip honest when the setting was toggled after the view opened.
    this.quoteBtn.setAttr('title', settings.quoteSameBookReroll
      ? t('capture.randomQuoteHint')
      : t('capture.randomQuote'));

    this.quoteBusy = true;
    this.quoteBtn.addClass('is-loading');
    try {
      const quote = await pickRandomQuote(
        this.app,
        pluginDir,
        settings,
        this.recentQuoteKeys,
        { bookId },
      );
      if (this.disposed) return;
      if (!quote) {
        new Notice(t(wantSameBook ? 'quote.sameBookEmpty' : 'quote.none'));
        return;
      }
      this.lastQuoteBookId = quote.bookId;
      this.recentQuoteKeys.push(quote.key);
      if (this.recentQuoteKeys.length > 30) this.recentQuoteKeys.shift();
      this.applyQuoteTag(settings);
      this.insertQuoteText(formatQuoteInsertion(this.app, quote, settings));
    } catch (err) {
      console.error('[Journal Partner] random quote failed', err);
      new Notice(t('quote.failed', { msg: err instanceof Error ? err.message : String(err) }));
    } finally {
      this.quoteBusy = false;
      this.quoteBtn.removeClass('is-loading');
    }
  }

  /**
   * Select the tag configured for reviewed quotes (`quoteTag`, e.g.
   * `#log/reading`) so the entry lands tagged without typing it. The chip row
   * above the textarea shows it, and `handleSubmit` prepends it like any other
   * selected tag.
   *
   * This **replaces** the current selection — a reviewed quote is a reading
   * entry, so the tags seeded from `defaultTags` (e.g. the daily
   * `#log/thinking`) are dropped rather than stacked on top.
   */
  private applyQuoteTag(settings: JournalPartnerSettings): void {
    const tag = normalizeTag(settings.quoteTag ?? '');
    if (tag.length === 0) return;
    if (this.selectedTags.length === 1 && this.selectedTags[0] === tag) return;
    this.selectedTags = [tag];
    this.refreshTagChips();
  }

  /**
   * Replace the last inserted quote when it is still untouched, otherwise
   * insert at the caret. Writes through the input adapter report
   * `userEdit=false`, so they don't trigger the "user edited" reset.
   */
  private insertQuoteText(text: string): void {
    const value = this.input.getValue();
    const previous = this.lastQuoteRange;
    const untouched =
      previous !== null && value.slice(previous.from, previous.to) === previous.text;

    if (untouched && previous) {
      this.input.replaceRange(text, previous.from, previous.to);
      this.lastQuoteRange = { from: previous.from, to: previous.from + text.length, text };
    } else {
      const { from, to } = this.input.getSelection();
      this.input.replaceRange(text, from, to);
      this.lastQuoteRange = { from, to: from + text.length, text };
    }

    this.input.focus();
  }

  /** Show the quote button only when the feature is enabled in settings. */
  public refreshQuoteButton(): void {
    // A class, not .toggle(): the button's display is set with !important.
    this.quoteBtn?.toggleClass('jp-hidden', !this.plugin.settings.quoteEnabled);
  }

  /**
   * Resolve the full vault path to save an attachment at.
   *
   * - No configured folder → defer entirely to Obsidian's
   *   `getAvailablePathForAttachment`: it reads the real "Files & links →
   *   Default location for new attachments" setting (`attachmentFolderPath`,
   *   NOT the new-file setting), honours the `.` (same folder as note) and
   *   `/` (vault root) special values, creates the parent dir, and de-dupes.
   * - Configured folder (or `/` for vault root) → de-dupe the base name
   *   against THAT folder and ensure it exists. `getAvailablePathForAttachment`
   *   can't be reused here: it de-dupes against the *attachment*-setting
   *   folder, so when the two differ the suffix would be wrong — it would
   *   skip a name that collides in our folder, or append one needlessly.
   *
   * Note: `FileManager.getNewFileParent` reads the *new-note* location
   * (`newFileLocation` / `newFileFolderPath`), a different setting from the
   * attachment folder — using it here was a bug that landed files in the
   * new-note folder instead of the attachment folder.
   */
  private async resolveAttachmentPath(configuredFolder: string, baseName: string): Promise<string> {
    const configured = configuredFolder.trim();
    if (configured.length === 0) {
      const todayNote = getDailyNote(moment(), getAllDailyNotes());
      const sourcePath = todayNote?.path ?? '';
      return this.app.fileManager.getAvailablePathForAttachment(baseName, sourcePath);
    }
    // User-configured folder (`/` → vault root). De-dupe against it directly.
    const folder = configured === '/' ? '' : configured;
    const prefix = folder ? `${folder}/` : '';
    let candidate = `${prefix}${baseName}`;
    if (this.app.vault.getAbstractFileByPath(candidate)) {
      const dot = baseName.lastIndexOf('.');
      const stem = dot === -1 ? baseName : baseName.slice(0, dot);
      const ext = dot === -1 ? '' : baseName.slice(dot);
      let n = 1;
      candidate = `${prefix}${stem} ${n}${ext}`;
      while (this.app.vault.getAbstractFileByPath(candidate)) {
        n++;
        candidate = `${prefix}${stem} ${n}${ext}`;
      }
    }
    await this.ensureAttachmentFolder(folder);
    return candidate;
  }

  /**
   * Create `folder` and any missing parents. `vault.createFolder` only
   * creates a single level, so a nested configured path like `Assets/Audio`
   * would fail if `Assets` doesn't exist yet. No-op for empty (vault root).
   */
  private async ensureAttachmentFolder(folder: string): Promise<void> {
    if (!folder) return;
    let current = '';
    for (const part of folder.split('/').filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private async saveAudioToVault(blob: Blob): Promise<string> {
    const ext = blob.type === 'audio/mp4' ? 'm4a' : 'webm';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const baseName = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
    const filePath = await this.resolveAttachmentPath(this.plugin.settings.recordingFolder, baseName);
    const buffer = await blob.arrayBuffer();
    const file = await this.app.vault.createBinary(filePath, buffer);
    return `![[${file.path}]]`;
  }

  // ── Pending-image helpers ────────────────────────────────────────────────

  /**
   * Re-render the pending-image strip from `pendingImages`. Each image gets a
   * small thumbnail, a local/remote badge, and a remove button. Hidden when
   * there are no pending images.
   */
  private refreshPendingImages(): void {
    this.pendingImagesRowEl.empty();
    if (this.pendingImages.length === 0) {
      this.pendingImagesRowEl.hide();
      return;
    }
    this.pendingImagesRowEl.show();

    this.pendingImages.forEach((img, index) => {
      const thumb = this.pendingImagesRowEl.createDiv({ cls: 'jp-pending-image' });

      // Local vault files need getResourcePath to produce a displayable src.
      // Unsaved picked files use their objectURL preview.
      let src = img.url;
      if (img.previewUrl) {
        src = img.previewUrl;
      } else if (!img.isRemote && img.vaultPath) {
        const file = this.app.vault.getAbstractFileByPath(img.vaultPath);
        if (file instanceof TFile) src = this.app.vault.getResourcePath(file);
      }
      const thumbImg = thumb.createEl('img', {
        cls: 'jp-pending-image-thumb jp-zoomable-image',
        attr: {
          src,
          alt: '',
          title: t('image.preview'),
          // The lightbox resolves the vault file behind an image from the
          // embed wrapper or `data-src`; a strip thumbnail has no wrapper.
          ...(img.vaultPath ? { 'data-src': img.vaultPath } : {}),
        },
      });
      // A thumbnail is there to be looked at — clicking it opens the same
      // lightbox the timeline uses (the strip's only other action is "remove",
      // and that button is a sibling, so it is unaffected).
      thumbImg.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        openImageLightbox(this.app, thumbImg, '');
      });

      const remove = thumb.createEl('button', {
        cls: 'jp-pending-image-remove',
        attr: { 'aria-label': t('capture.removeImage') },
      });
      setIcon(remove, 'x');
      remove.addEventListener('click', (evt) => {
        evt.stopPropagation();
        this.pendingImages.splice(index, 1);
        // Revoke the object URL for unsaved local files.
        if (img.previewUrl) URL.revokeObjectURL(img.previewUrl);
        // Forget the dedupe key so the same link can be pasted again later.
        const key = img.file
          ? `l:${img.file.name}:${img.file.size}`
          : img.isRemote ? `r:${img.url}` : `l:${img.vaultPath ?? img.url}`;
        this.knownImageUrls.delete(key);
        this.refreshPendingImages();
        this.refreshSubmitState();
        this.scheduleDraftSave();
        // Images newly saved to the vault this session are removed from the
        // vault too (into Obsidian's trash) — removing the thumbnail should
        // not leave an orphan file behind.
        if (img.deleteOnRemove && img.vaultPath) {
          const af = this.app.vault.getAbstractFileByPath(img.vaultPath);
          if (af instanceof TFile) {
            void this.app.fileManager.trashFile(af).catch(err => {
              console.error('[Journal Partner] trash image failed', img.vaultPath, err);
            });
          }
        }
      });

      const badge = thumb.createDiv({
        cls: 'jp-pending-image-badge' + (img.isRemote ? ' is-remote' : ' is-local'),
      });
      badge.setText(img.isRemote ? t('common.remote') : t('common.local'));
    });
  }

  /**
   * Fallback used when github-image-uploader isn't installed: register the
   * picked image with the pending strip WITHOUT writing to the vault yet.
   * The File is held on the pending entry and saved to the vault only at
   * submit time (see handleSubmit). Returns false if already pending (dedupe).
   */
  private async saveImageLocallyForPending(file: File): Promise<boolean> {
    const key = `l:${file.name}:${file.size}`;
    if (this.knownImageUrls.has(key)) return false;
    this.knownImageUrls.add(key);
    const previewUrl = URL.createObjectURL(file);
    this.pendingImages.push({
      markdown: '', // filled in at submit once the vault path is known
      url: previewUrl,
      previewUrl,
      isRemote: false,
      file,
    });
    this.refreshPendingImages();
    this.refreshSubmitState();
    this.scheduleDraftSave();
    return true;
  }

  /**
   * Write a deferred local image (picked but not yet saved) to the vault at
   * submit time. Returns the final markdown link, or null on failure (the
   * caller skips the image rather than aborting the whole entry).
   */
  private async savePendingFileToVault(img: PendingImage): Promise<string | null> {
    if (!img.file) return null;
    const ext = img.file.type === 'image/png' ? 'png'
      : img.file.type === 'image/gif' ? 'gif'
      : img.file.type === 'image/webp' ? 'webp'
      : img.file.type === 'image/jpeg' ? 'jpg' : 'png';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const baseName = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
    try {
      const filePath = await this.resolveAttachmentPath(this.plugin.settings.imageFolder, baseName);
      const buffer = await img.file.arrayBuffer();
      const vaultFile = await this.app.vault.createBinary(filePath, buffer);
      img.vaultPath = vaultFile.path;
      img.url = vaultFile.path;
      // Use a wiki embed rather than `![](vault-relative-path)`: markdown image
      // links resolve relative to the *note's* folder, so a vault-root path
      // breaks whenever the attachment folder differs from the daily-note
      // folder (spaces/Chinese in the path make it worse). Wiki embeds resolve
      // against the vault root and are what `saveAudioToVault` already uses.
      img.markdown = `![[${vaultFile.path}]]`;
      // Free the object URL — the thumbnail now renders via getResourcePath.
      if (img.previewUrl) {
        URL.revokeObjectURL(img.previewUrl);
        img.previewUrl = undefined;
      }
      return img.markdown;
    } catch (err) {
      console.error('[Journal Partner] save pending image failed', err);
      new Notice(t('notice.imageFailed', { msg: err instanceof Error ? err.message : String(err) }));
      return null;
    }
  }

  /**
   * Pull image links out of the textarea and into the pending strip.
   *
   * github-image-uploader writes `![alt](url)` into our textarea (via
   * textarea.value + a bubbling `input` event) — we detect it here and move
   * it out of the text, keeping the input box clean. We also recognise:
   *   - `![[path.png]]` wikilink embeds of image files (local thumbnails)
   *   - bare `https://…` URLs ending in an image extension (remote)
   * Anything else (audio embeds, plain notes, non-image URLs) is left alone.
   *
   * Decoupling note: this never uploads or saves anything itself — it only
   * reads what's in the textarea. Two plugins stay independent.
   */
  private extractImageLinksFromText(): void {
    const value = this.input.getValue();
    if (value.length === 0) return;

    const imageExt = '(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)';
    // `![alt](url)` — any URL: http(s) = remote, otherwise local vault path.
    const reMd = new RegExp('!\\[([^\\]]*)\\]\\(([^)\\s]+)\\)', 'g');
    // `![[path]]` wikilink — only extracted when the target has an image extension.
    const reWiki = new RegExp('!\\[\\[([^\\]|#]+?)(?:\\|.*?)?\\]\\]', 'g');
    // Bare http(s) URL ending in an image extension. The URL body excludes
    // `?`/`#` so the required `.<ext>` stays anchored to the filename, then an
    // optional `?query`/`#fragment` may follow (e.g. `…p.jpg?w=100&h=200`).
    const reBare = new RegExp(`(?<![\\w./-])(https?:\\/\\/[^\\s<>"')\\]?#]+)(?:\\.${imageExt})(?:[?#][^\\s<>"')\\]]*)?(?![\\w-])`, 'g');

    interface Found {
      start: number;
      end: number;
      token: string;
      kind: 'md' | 'wiki' | 'bare';
    }

    const found: Found[] = [];

    const scan = (re: RegExp, kind: Found['kind']): void => {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(value)) !== null) {
        found.push({ start: m.index, end: m.index + m[0].length, token: m[0], kind });
      }
    };

    // Scan all three forms on the ORIGINAL value (positions stay valid).
    scan(reMd, 'md');
    scan(reWiki, 'wiki');
    scan(reBare, 'bare');

    // A bare-URL match can sit inside a markdown-image match (`![x](https://…)`).
    // Keep the enclosing markdown/wikilink match, drop the nested bare one.
    const bareOnly = found.filter(f => f.kind === 'bare');
    const nestedIn = (f: Found): boolean =>
      found.some(o => o.kind !== 'bare' && o.start <= f.start && f.end <= o.end);
    const keepBare = bareOnly.filter(f => !nestedIn(f));

    const spans = found.filter(f => f.kind !== 'bare').concat(keepBare);
    if (spans.length === 0) return;

    // Rebuild the text minus every span, then register each image. Spans are
    // sorted by start; because they never overlap after the bare-nesting
    // filter, removing them left-to-right keeps positions consistent.
    spans.sort((a, b) => a.start - b.start);
    let cleaned = '';
    let cursor = 0;
    for (const span of spans) {
      cleaned += value.slice(cursor, span.start);
      // Wikilinks only when the target is an image file (audio embeds stay).
      const keep = span.kind === 'wiki' && !this.isImageExt(span.token);
      if (keep) {
        cleaned += span.token; // non-image embeds (e.g. audio) stay in the text
      } else {
        this.addDetectedImage(span.token, span.kind);
      }
      cursor = span.end;
    }
    cleaned += value.slice(cursor);

    // Rewrite the text and push the cursor to the end. The adapter reports
    // this as a non-user edit, so onInputChanged won't re-enter this method.
    this.input.setValue(cleaned);
    this.refreshPendingImages();
  }

  /**
   * Register a detected image token with the pending strip. `kind` tells us
   * how to resolve it:
   *   - 'md'   : markdown image — http(s) URL = remote, anything else = local vault path
   *   - 'wiki' : wikilink embed — always a local vault file path
   *   - 'bare' : bare image URL — always remote
   * Dedupes by the resolved key (`r:<url>` / `l:<path>`), so pasting the same
   * link twice yields a single thumbnail and both text occurrences are removed.
   */
  private addDetectedImage(token: string, kind: 'md' | 'wiki' | 'bare'): void {
    let markdown: string;
    let url: string;
    let vaultPath: string | undefined;
    let isRemote: boolean;

    if (kind === 'md') {
      const inner = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
      const target = inner ? inner[2] : '';
      if (target.startsWith('http://') || target.startsWith('https://')) {
        markdown = token;
        url = target;
        isRemote = true;
      } else {
        // Local vault path — validate it exists before showing a thumbnail.
        const file = this.app.vault.getAbstractFileByPath(decodeURIComponent(target));
        if (!(file instanceof TFile)) return;
        markdown = token;
        url = target;
        vaultPath = file.path;
        isRemote = false;
      }
    } else if (kind === 'wiki') {
      const inner = /^!\[\[([^\]|#]+?)(?:\|.*?)?\]\]$/.exec(token);
      const target = inner ? inner[1] : '';
      const file = this.app.vault.getAbstractFileByPath(decodeURIComponent(target));
      if (!(file instanceof TFile)) return;
      markdown = token;
      url = target;
      vaultPath = file.path;
      isRemote = false;
    } else {
      // Bare URL — always remote.
      markdown = `![image](${token})`;
      url = token;
      isRemote = true;
    }

    // Locally-saved images carry a generated filename (timestamped, from
    // github-image-uploader's generateImageFilename). Treat those as
    // "newly saved this session" so removing the thumbnail also removes the
    // vault file. Pre-existing images keep their file.
    const deleteOnRemove = !isRemote && vaultPath !== undefined && this.isGeneratedImageName(vaultPath);

    const key = isRemote ? `r:${url}` : `l:${vaultPath ?? url}`;
    if (this.knownImageUrls.has(key)) return;
    this.knownImageUrls.add(key);
    this.pendingImages.push({ markdown, url, isRemote, vaultPath, deleteOnRemove });
  }

  /** Matches github-image-uploader's generated filename (timestamp + random). */
  private isGeneratedImageName(path: string): boolean {
    const name = path.split('/').pop() ?? '';
    return /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[a-z0-9]{5}\.(?:png|jpe?g|gif|webp|svg|bmp)$/i.test(name);
  }

  /** True when a `![[…]]` token targets an image file (vs audio/other embeds). */
  private isImageExt(token: string): boolean {
    const inner = /^!\[\[([^\]|#]+?)(?:\|.*?)?\]\]$/.exec(token);
    const path = inner ? inner[1] : '';
    const extMatch = /\.[A-Za-z0-9]+$/.exec(path);
    const ext = extMatch ? extMatch[0].slice(1).toLowerCase() : '';
    return /^(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)$/.test(ext);
  }

  /**
   * Transcribe an audio blob via an OpenAI-compatible /audio/transcriptions
   * endpoint. Builds the multipart/form-data body by hand because Obsidian's
   * `requestUrl` has no multipart helper. Returns the plain-text transcript.
   */
  private async transcribeAudio(blob: Blob, prompt = ''): Promise<string> {
    const s = this.plugin.settings;
    if (!s.sttEnabled) return '';
    const endpoint = s.sttEndpoint.trim();
    const apiKey = s.sttApiKey.trim();
    if (endpoint.length === 0 || apiKey.length === 0) return '';

    const boundary = '----JPBoundary' + Math.floor(Math.random() * 1e9).toString(16);
    const enc = new TextEncoder();
    const parts: Uint8Array[] = [];

    const field = (name: string, value: string) => {
      parts.push(
        enc.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        ),
      );
    };
    field('model', s.sttModel.trim() || 'whisper-1');
    field('response_format', 'json');
    const lang = s.sttLanguage.trim();
    if (lang.length > 0) field('language', lang);
    // Prior-segment context — improves cross-boundary word accuracy. Whisper
    // and SenseVoice both honour the `prompt` field as a style/context hint.
    const promptText = prompt.trim();
    if (promptText.length > 0) field('prompt', promptText);

    const fileBytes = new Uint8Array(await blob.arrayBuffer());
    // Derive filename from the blob's mime so the endpoint sees a sensible ext.
    const ext = blob.type.includes('mp4') ? 'm4a'
      : blob.type.includes('wav') ? 'wav' : 'webm';
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\nContent-Type: ${blob.type || 'audio/webm'}\r\n\r\n`,
      ),
    );
    parts.push(fileBytes);
    parts.push(enc.encode(`\r\n--${boundary}--\r\n`));

    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      body.set(p, offset);
      offset += p.length;
    }

    const resp = await requestUrl({
      url: endpoint,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body: body.buffer,
    });
    const payload = resp.json as
      | { text?: unknown; error?: { message?: unknown } | string }
      | undefined;
    if (typeof payload?.text === 'string') return payload.text;
    // Some OpenAI-compatible providers return `{ error: … }` with a 200, or a
    // shape we don't understand. Throw with the provider's message so callers
    // can show it instead of silently producing an empty transcript.
    const errField = payload?.error;
    const errMessage =
      typeof errField === 'string'
        ? errField
        : errField && typeof errField === 'object' && typeof errField.message === 'string'
          ? errField.message
          : 'Transcription response has no "text" field';
    throw new Error(errMessage);
  }

  private refreshSubmitState() {
    // A pending image alone makes the entry submittable (image-only entry).
    const hasContent =
      this.input.getValue().trim().length > 0 || this.pendingImages.length > 0;
    this.submitBtn.toggleClass('jp-capture-submit--disabled', !hasContent);
    this.submitBtn.disabled = this.submitting || !hasContent;
  }

  // ── Draft autosave ──────────────────────────────────────────────────────
  //
  // The entry only reaches the daily note on submit, so everything typed
  // before that lives in `localStorage` — synchronously, a few hundred ms
  // after each edit — and comes back as a recoverable draft on the next mount.

  private initDrafts(): void {
    this.draftStore = new CaptureDraftStore(resolveDraftStorage());
    // Anything autosaved by a previous session becomes a draft on offer: the
    // input starts empty, so nothing the user typed is at risk.
    // A card draft's own tags are the card defaults, an entry's the usual ones.
    const defaultsOf = (draft: CaptureDraft): string[] => this.modeDefaultTags(draft.card?.mode === true);
    const stored = pendingDrafts(this.draftStore.promote());
    this.draftPending = stored.filter(draft => !isRedundantDraft(draft, defaultsOf(draft)));
    // What is not worth offering must not come back on the next open either.
    for (const draft of stored.filter(d => isRedundantDraft(d, defaultsOf(d)))) {
      this.draftStore.resolve(draft);
    }
    this.refreshDraftBanner();
    // The debounce can still be pending when the window closes — flush then,
    // while `localStorage` is still writable.
    const win = this.root.ownerDocument.defaultView ?? window;
    this.registerDomEvent(win, 'beforeunload', () => this.flushDraft());
  }

  /** Debounced autosave — typing stays cheap, the write is never far behind. */
  private scheduleDraftSave(): void {
    if (!this.draftStore?.available || this.disposed) return;
    if (this.draftTimer !== null) window.clearTimeout(this.draftTimer);
    this.draftTimer = window.setTimeout(() => {
      this.draftTimer = null;
      this.writeDraft();
    }, 300);
  }

  /**
   * Save a pending autosave right now (view closing, window unloading).
   *
   * Only when this composer actually has unflushed changes: the sidebar and the
   * main-area tab share one draft slot, and an idle composer writing its empty
   * state on close would wipe what the other one is still writing — or store a
   * blank draft just because the default tags were selected.
   */
  private flushDraft(): void {
    if (this.draftTimer === null) return;
    window.clearTimeout(this.draftTimer);
    this.draftTimer = null;
    this.writeDraft();
  }

  /** Write the composer state to storage right now (synchronous). */
  private writeDraft(): void {
    if (!this.draftStore?.available) return;
    let draft: CaptureDraft | null = null;
    try {
      draft = this.snapshotDraft();
    } catch (err) {
      // The input may already be torn down while the view closes.
      console.error('[Journal Partner] draft snapshot failed', err);
      return;
    }
    this.draftStore.setCurrent(draft);
    if (draft) {
      this.draftStatusEl?.setText(t('draft.saved', { time: moment(draft.savedAt).format('HH:mm') }));
      this.draftStatusEl?.show();
    } else {
      this.draftStatusEl?.hide();
    }
  }

  /** What is being composed, or null when there is nothing worth keeping. */
  private snapshotDraft(): CaptureDraft | null {
    const images: DraftImage[] = [];
    let droppedImages = 0;
    for (const img of this.pendingImages) {
      // A picked file that was never written to the vault has no path to
      // rebuild a thumbnail from — count it instead of saving a broken entry.
      if (img.markdown.length === 0 || (img.isRemote ? img.url.length === 0 : !img.vaultPath)) {
        droppedImages++;
        continue;
      }
      images.push({
        markdown: img.markdown,
        url: img.url,
        isRemote: img.isRemote,
        ...(img.vaultPath ? { vaultPath: img.vaultPath } : {}),
      });
    }
    const draft: CaptureDraft = {
      text: this.input.getValue(),
      tags: [...this.selectedTags],
      taskMode: this.isTaskMode,
      images,
      droppedImages,
      savedAt: Date.now(),
      // Card fields only travel with a card: a journal draft must not come
      // back as one.
      ...(this.isCardMode
        ? {
          card: {
            mode: true,
            type: this.cardType,
            source: this.cardSourceEl?.value ?? '',
            links: this.cardLinksText(),
          },
        }
        : {}),
    };
    if (isEmptyDraft(draft)) return null;
    // The tags the settings re-apply on their own are not content: a cleared
    // input with the default tags back would otherwise be saved after every
    // submit and offered again as an empty draft.
    if (isRedundantDraft(draft, this.modeDefaultTags())) return null;
    return draft;
  }

  /** Offer the newest unresolved draft above the input, if there is one. */
  private refreshDraftBanner(): void {
    if (!this.draftBannerEl) return;
    this.draftBannerEl.empty();
    const draft = this.draftPending[0];
    if (!draft) {
      this.draftBannerEl.hide();
      return;
    }
    this.draftBannerEl.show();

    const icon = this.draftBannerEl.createSpan({ cls: 'jp-draft-banner-icon' });
    setIcon(icon, 'history');
    const body = this.draftBannerEl.createDiv({ cls: 'jp-draft-banner-body' });
    // Say what the draft actually holds — "0 chars" for an image-only or
    // tag-only draft reads like a bug.
    const chars = draft.text.trim().length;
    const images = draft.images.length + draft.droppedImages;
    const time = moment(draft.savedAt).format('MM-DD HH:mm');
    body.createDiv({
      cls: 'jp-draft-banner-text',
      text: chars > 0
        ? t('draft.banner', { n: chars, time })
        : images > 0
          ? t('draft.bannerImages', { n: images, time })
          : draft.card && (draft.card.source.trim() || draft.card.links.trim())
            ? t('draft.bannerCardFields', { time })
            : t('draft.bannerTags', { time }),
    });
    if (draft.droppedImages > 0) {
      body.createDiv({
        cls: 'jp-draft-banner-note',
        text: t('draft.imagesSkipped', { n: draft.droppedImages }),
      });
    }

    const actions = this.draftBannerEl.createDiv({ cls: 'jp-draft-banner-actions' });
    const restore = actions.createEl('button', {
      cls: 'jp-draft-banner-btn jp-draft-banner-restore',
      text: t('draft.restore'),
    });
    restore.addEventListener('click', () => this.restoreDraft(draft));
    const discard = actions.createEl('button', {
      cls: 'jp-draft-banner-btn jp-draft-banner-discard',
      text: t('draft.discard'),
    });
    discard.addEventListener('click', () => this.settleDraft(draft, 'draft.discarded'));
  }

  /** Pull a draft back into the composer (text, tags, task mode, images). */
  private restoreDraft(draft: CaptureDraft): void {
    const current = this.input.getValue();
    // Never destroy what was typed after opening: append instead of replacing.
    const text = current.trim().length > 0
      ? `${current.replace(/\s+$/, '')}\n${draft.text}`
      : draft.text;
    this.input.setValue(text);

    // Card mode first: switching swaps the default tags, which must not
    // remove tags the draft itself carries.
    if (draft.card?.mode && this.plugin.settings.cardsEnabled) {
      if (draft.card.type) this.cardType = draft.card.type;
      this.setCardMode(true);
      this.cardSourceEl.value = draft.card.source;
      this.setCardLinks(extractWikilinks(draft.card.links));
    }
    for (const tag of draft.tags) {
      if (!this.selectedTags.includes(tag)) this.selectedTags.push(tag);
    }
    this.refreshTagChips();
    if (draft.taskMode && !this.isCardMode) this.setTaskMode(true);

    for (const img of draft.images) {
      const key = img.isRemote ? `r:${img.url}` : `l:${img.vaultPath ?? img.url}`;
      if (this.knownImageUrls.has(key)) continue;
      this.knownImageUrls.add(key);
      // `deleteOnRemove` stays off: a restored image predates this session, so
      // removing its thumbnail must not trash the vault file.
      this.pendingImages.push({
        markdown: img.markdown,
        url: img.url,
        isRemote: img.isRemote,
        vaultPath: img.vaultPath,
      });
    }
    this.refreshPendingImages();
    this.refreshSubmitState();

    this.settleDraft(draft, 'draft.restored');
    this.input.focus();
  }

  /** Mark a draft as handled (restored or discarded) and re-render the offer. */
  private settleDraft(draft: CaptureDraft, noticeKey: string): void {
    this.draftPending = this.draftPending.filter(
      d => !(d.savedAt === draft.savedAt && d.text === draft.text),
    );
    this.draftStore?.resolve(draft);
    this.refreshDraftBanner();
    new Notice(t(noticeKey));
  }

  /** Drop the autosave after the entry reached the daily note. */
  private clearDraft(): void {
    if (this.draftTimer !== null) {
      window.clearTimeout(this.draftTimer);
      this.draftTimer = null;
    }
    this.draftStore?.setCurrent(null);
    this.draftStatusEl?.hide();
  }

  // ── Quick-tag picker ────────────────────────────────────────────────────

  /**
   * Re-render the picker from settings: the preset tags to toggle, and a row
   * for typing a tag that isn't in the list. The new tag is only used for the
   * entry being composed — nothing is written to the preset tags.
   */
  private buildTagPickerItems() {
    this.tagPickerEl.empty();

    // Header row: title + a close button that collapses the picker. The picker
    // is a small popover; users expect an explicit way to dismiss it besides
    // clicking elsewhere.
    const header = this.tagPickerEl.createDiv({ cls: 'jp-tag-picker-header' });
    header.createSpan({ cls: 'jp-tag-picker-title', text: t('capture.tagPickerTitle') });
    const closeBtn = header.createEl('button', {
      cls: 'jp-tag-picker-close',
      attr: { 'aria-label': t('capture.tagPickerClose') },
    });
    setIcon(closeBtn, 'x');
    closeBtn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      this.toggleTagPicker();
    });

    const list = this.tagPickerEl.createDiv({ cls: 'jp-tag-picker-list' });

    // Skip empty entries — a tag the user typed then cleared shouldn't show
    // as a blank row in the picker.
    const tags = (this.plugin.settings.presetTags ?? []).filter(t => t.trim().length > 0);
    if (tags.length === 0) {
      list.createDiv({
        cls: 'jp-tag-picker-empty',
        text: t('capture.noPresetTags'),
      });
    }
    for (const rawTag of tags) {
      // Same normalisation as togglePresetTag, so the selected highlight
      // matches even when the setting value omits the leading #.
      const tag = rawTag.startsWith('#') ? rawTag : `#${rawTag}`;
      const selected = this.selectedTags.includes(tag);
      const item = list.createDiv({
        cls: 'jp-tag-picker-item' + (selected ? ' is-selected' : ''),
        attr: { role: 'button', 'aria-pressed': String(selected) },
      });
      const icon = item.createSpan({ cls: 'jp-tag-picker-item-icon' });
      setIcon(icon, selected ? 'check' : 'tag');
      const text = item.createSpan({ cls: 'jp-tag-picker-item-text' });
      text.setText(tag);
      item.addEventListener('click', () => {
        this.togglePresetTag(tag);
      });
    }

    // New tag — the one thing the `#` button could never do.
    const add = this.tagPickerEl.createDiv({ cls: 'jp-tag-picker-add' });
    setIcon(add.createSpan({ cls: 'jp-tag-picker-add-icon' }), 'plus');
    const input = add.createEl('input', {
      cls: 'jp-tag-picker-add-input',
      attr: {
        type: 'text',
        placeholder: t('capture.addTagPlaceholder'),
        'aria-label': t('capture.addTag'),
        maxlength: '80',
      },
    });
    const commit = () => {
      const raw = input.value;
      const tag = normalizeTag(raw);
      input.value = '';
      if (!tag) {
        if (raw.trim().length > 0) new Notice(t('capture.invalidTag', { tag: raw.trim() }));
        return;
      }
      // Already on the entry (preset or custom)? Nothing to add.
      if (this.selectedTags.includes(tag)) return;
      this.selectedTags.push(tag);
      this.refreshTagChips();
      // Keep the picker open so several tags can be added in a row; its
      // preset list and chips are already up to date.
    };
    input.addEventListener('keydown', (evt) => {
      // Keep the card's own shortcuts (submit, autocomplete) out of this field.
      evt.stopPropagation();
      if (evt.isComposing) return;
      if (evt.key === 'Enter') {
        evt.preventDefault();
        commit();
      } else if (evt.key === 'Escape') {
        evt.preventDefault();
        this.toggleTagPicker();
      }
    });
    input.addEventListener('click', (evt) => evt.stopPropagation());
  }

  /** Toggle the picker's visibility; re-syncs items in case settings changed. */
  private toggleTagPicker() {
    this.tagPickerActive = !this.tagPickerActive;
    this.tagAddBtnEl?.setAttr('aria-expanded', String(this.tagPickerActive));
    if (this.tagPickerActive) {
      // Rebuild so newly-added settings tags appear without reloading.
      this.buildTagPickerItems();
      this.tagPickerEl.show();
      this.tagAddBtnEl?.addClass('is-active');
      // Type-first: the new-tag row is the reason to open this panel.
      this.tagPickerEl.querySelector<HTMLInputElement>('.jp-tag-picker-add-input')?.focus();
    } else {
      this.tagPickerEl.hide();
      this.tagAddBtnEl?.removeClass('is-active');
    }
  }

  /**
   * Toggle a preset tag in/out of the selected set. Selected tags are shown
   * as chips above the textarea (not in the text itself) and are prepended to
   * the entry's text only at submit time — so the tag isn't editable while
   * composing, and the textarea stays clean.
   */
  private togglePresetTag(rawTag: string) {
    // Normalise to a valid hashtag token for stable identity.
    const tag = rawTag.startsWith('#') ? rawTag : `#${rawTag}`;
    const idx = this.selectedTags.indexOf(tag);
    if (idx >= 0) {
      this.selectedTags.splice(idx, 1);
    } else {
      this.selectedTags.push(tag);
    }
    this.refreshTagChips();
    this.refreshTagPickerKeepingDraft();
    this.scheduleDraftSave();
  }

  /**
   * Rebuild the open picker's list without losing what the user has typed in
   * the new-tag row (a rebuild replaces that input).
   */
  private refreshTagPickerKeepingDraft() {
    const before = this.tagPickerEl.querySelector<HTMLInputElement>('.jp-tag-picker-add-input');
    if (!before) {
      this.buildTagPickerItems();
      return;
    }
    const draft = before.value;
    const hadFocus = before.ownerDocument.activeElement === before;
    this.buildTagPickerItems();
    const after = this.tagPickerEl.querySelector<HTMLInputElement>('.jp-tag-picker-add-input');
    if (!after) return;
    after.value = draft;
    if (hadFocus) after.focus();
  }

  /** Re-render the chips row above the textarea from `selectedTags`. */
  private refreshTagChips() {
    this.tagChipsRowEl.empty();
    for (const tag of this.selectedTags) {
      const chip = this.tagChipsRowEl.createDiv({ cls: 'jp-tag-chip' });
      chip.createSpan({ cls: 'jp-tag-chip-text', text: tag });
      // Remove button — clicking it deselects the tag.
      const remove = chip.createEl('button', {
        cls: 'jp-tag-chip-remove',
        attr: { 'aria-label': t('capture.removeTag', { tag }) },
      });
      setIcon(remove, 'x');
      remove.addEventListener('click', (evt) => {
        evt.stopPropagation();
        this.togglePresetTag(tag);
      });
    }

    // Follows the chips: the single entry point for tags. It opens the
    // picker, where presets are toggled and new tags are typed. Icon-only —
    // the tooltip names it.
    this.tagAddBtnEl = this.tagChipsRowEl.createEl('button', {
      cls: 'jp-tag-add' + (this.tagPickerActive ? ' is-active' : ''),
      attr: {
        type: 'button',
        'aria-label': t('capture.tagPickerTitle'),
        'aria-expanded': String(this.tagPickerActive),
        title: t('capture.tagPickerTitle'),
      },
    });
    setIcon(this.tagAddBtnEl, 'plus');
    this.tagAddBtnEl.addEventListener('click', (evt) => {
      evt.stopPropagation();
      this.toggleTagPicker();
    });
  }

  /**
   * Reset the tag selection to the configured defaults (called after a
   * successful submit). If `settings.defaultTags` is set, those tags come
   * back automatically so the user doesn't re-select them every entry;
   * otherwise the selection clears to nothing.
   */
  public resetSelectedTags() {
    const defaults = this.modeDefaultTags().filter(t => t.trim().length > 0);
    this.selectedTags = defaults.map(t => (t.startsWith('#') ? t : `#${t}`));
    this.refreshTagChips();
  }

  /**
   * Confirm-then-clear the capture textarea. Any `![[*.m4a]]` audio embeds
   * in the text are extracted and their files moved to Obsidian's trash
   * (recoverable), matching the timeline's delete-with-audio behaviour.
   * Image embeds are text-only cleared (no file deletion) — clearing is for
   * discarding a draft, not housekeeping attachments.
   */
  private async confirmClearInput(value: string): Promise<void> {
    const audioPaths = extractAudioEmbeds(value);
    const modal = new Modal(this.app);
    modal.titleEl.setText(t('capture.clearTitle'));
    modal.contentEl.addClass('jp-clear-confirm');
    modal.contentEl.createEl('p', {
      cls: 'jp-clear-confirm-question',
      text: audioPaths.length > 0
        ? t('capture.clearConfirmWithAudio', { n: audioPaths.length })
        : t('capture.clearConfirm'),
    });
    if (audioPaths.length > 0) {
      const list = modal.contentEl.createEl('ul', { cls: 'jp-clear-confirm-list' });
      for (const p of audioPaths) list.createEl('li', { text: p });
    }
    const actions = modal.contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', { cls: 'jp-delete-confirm-cancel', text: t('common.cancel') });
    cancelBtn.addEventListener('click', () => modal.close());
    const confirmBtn = actions.createEl('button', {
      cls: 'mod-warning jp-delete-confirm-confirm',
      text: t('common.clear'),
    });
    confirmBtn.addEventListener('click', runAsync(async () => {
      modal.close();
      // Trash embedded audio files (recoverable via Obsidian trash).
      let trashed = 0;
      for (const path of audioPaths) {
        const af = this.app.vault.getAbstractFileByPath(path);
        if (!(af instanceof TFile)) continue;
        try {
          await this.app.fileManager.trashFile(af);
          trashed++;
        } catch (err) {
          console.error(`[Journal Partner] trash audio failed: ${path}`, err);
        }
      }
      this.input.clear();
      // Clear pending images too — a cleared draft shouldn't carry them.
      for (const img of this.pendingImages) {
        if (img.previewUrl) URL.revokeObjectURL(img.previewUrl);
      }
      this.pendingImages = [];
      this.knownImageUrls.clear();
      this.refreshPendingImages();
      this.refreshSubmitState();
      new Notice(
        audioPaths.length > 0
          ? t('notice.clearedWithTrash', { trashed, total: audioPaths.length })
          : t('notice.cleared'),
      );
    }));
    window.setTimeout(() => cancelBtn.focus(), 0);
    modal.open();
  }

  /**
   * Runs after every change to the capture input (typing, paste, our own
   * inserts). github-image-uploader / Obsidian may drop image links straight
   * into the text — pull them into the pending strip so the two stay decoupled.
   */
  private onInputChanged(userEdit: boolean) {
    if (userEdit) {
      this.extractImageLinksFromText();
      // Any manual edit invalidates the "roll again replaces it" range.
      this.lastQuoteRange = null;
      this.updateAutocompleteSuggestions();
    } else {
      this.hideAutocompletePopup();
    }
    this.refreshSubmitState();
    this.scheduleDraftSave();
  }

  // ── Submit / write path ─────────────────────────────────────────────────

  private async handleSubmit(): Promise<void> {
    if (this.disposed || this.isBusy()) return;
    const raw = this.input.getValue();
    // An entry needs text, a selected tag, or pending images — any one makes
    // it a valid entry (e.g. a pure image or a note that's just `#log/code`).
    // A card is stricter: it is one idea, so it needs words (or a picture).
    if (this.isCardMode) {
      if (raw.trim().length === 0 && this.pendingImages.length === 0) {
        new Notice(t('card.empty'));
        return;
      }
    } else if (raw.trim().length === 0 && this.selectedTags.length === 0 && this.pendingImages.length === 0) {
      return;
    }

    if (!this.isCardMode && !appHasDailyNotesPluginLoaded()) {
      new Notice(t('notice.dailyNotesRequired'));
      return;
    }

    this.submitting = true;
    this.submitBtn.disabled = true;
    this.submitBtn.addClass('jp-capture-submit--disabled');
    this.submitLabel.setText(this.isCardMode ? t('card.submitting') : t('capture.submitting'));

    try {
      // Images append at the END of the entry, after all text. Locally-picked
      // files that weren't saved yet are written to the vault here.
      const imageMarkdowns: string[] = [];
      for (const img of this.pendingImages) {
        if (img.file) {
          const saved = await this.savePendingFileToVault(img);
          if (saved) imageMarkdowns.push(saved);
        } else if (img.markdown) {
          imageMarkdowns.push(img.markdown);
        }
      }

      if (this.isCardMode) {
        const content = [raw.trim(), ...imageMarkdowns].filter(Boolean).join('\n\n');
        // A `[[name]]` still sitting in the search box was meant as a link.
        this.absorbTypedCardLinks();
        const file = await this.plugin.createCard({
          type: this.cardType,
          tags: [...this.selectedTags],
          source: this.cardSourceEl.value,
          links: [...this.cardLinks],
          content,
        });
        if (!file || this.disposed) return;
        new Notice(t('card.created', { name: file.basename }));
      } else {
        // Selected tags are prepended to the entry's text here (and only here),
        // so the textarea stays clean while composing and the tags render at the
        // very front of the timeline entry (`- HH:MM #log/fitness 内容`).
        const tagsPrefix = this.selectedTags.length > 0
          ? `${this.selectedTags.join(' ')} `
          : '';

        // Format entry based on mode
        let text: string;
        if (this.isTaskMode) {
          // Task format: "[ ] tags text" — writeToTodayJournal will add the
          // "- HH:MM" prefix. Tags go AFTER the checkbox so task detection in
          // writeToTodayJournal still sees the leading "[ ]" marker.
          text = `[ ] ${tagsPrefix}${raw}`;
        } else {
          text = `${tagsPrefix}${raw}`;
        }
        const ok = await this.plugin.writeToTodayJournal(
          text,
          undefined,
          undefined,
          imageMarkdowns,
        );
        if (!ok || this.disposed) return;
      }

      this.input.clear();
      this.lastQuoteRange = null;
      // The panel showed the previous entry's selection — start the next one clean.
      if (this.tagPickerActive) this.toggleTagPicker();
      this.resetSelectedTags();
      if (this.isCardMode) {
        // Source and related cards belong to the card just written.
        this.cardSourceEl.value = '';
        this.setCardLinks([]);
      }
      // Free object URLs for any deferred local images (already saved above).
      for (const img of this.pendingImages) {
        if (img.previewUrl) URL.revokeObjectURL(img.previewUrl);
      }
      this.pendingImages = [];
      this.knownImageUrls.clear();
      this.refreshPendingImages();
      // The text is in the daily note now — the autosave has nothing to protect.
      this.clearDraft();

      await this.onSubmitted();
    } catch (err) {
      console.error('[Journal Partner] submit failed', err);
      new Notice(t('notice.writeFailed', { msg: err instanceof Error ? err.message : String(err) }));
    } finally {
      this.submitting = false;
      if (!this.disposed) {
        this.renderSubmitLabel();
        this.refreshSubmitState();
      }
    }
  }

  // ── Autocomplete ───────────────────────────────────────────────────────────

  /**
   * Called on every input event. Detects @ or # trigger and updates suggestions.
   */
  private updateAutocompleteSuggestions(): void {
    const trigger = this.getTriggerInfo();
    if (!trigger) {
      this.hideAutocompletePopup();
      return;
    }

    const { type, query, pos } = trigger;
    // Store type as @ or #, treat [[ as @
    this.autocompleteType = type === '[[' ? '@' : type;
    this.autocompleteQuery = query;
    this.autocompleteStartPos = pos;
    this.autocompleteSelectedIndex = 0;

    let suggestions: string[] = [];
    if (type === '@' || type === '[[') {
      suggestions = this.getFileSuggestions(query);
    } else if (type === '#') {
      suggestions = this.getTagSuggestions(query);
    }

    if (suggestions.length === 0) {
      this.hideAutocompletePopup();
    } else {
      this.showAutocompletePopup(type, suggestions);
    }
  }

  /**
   * Find the nearest @ or # to the cursor, working backwards from current position.
   * Returns null if no trigger found or if # is at line start (markdown heading).
   */
  /**
   * Find the nearest @, #, or [[ to the cursor, working backwards from current position.
   * For @ and [[: always trigger (file mention)
   * For #: trigger unless it's a markdown heading (i.e., followed by space at line start)
   */
  private getTriggerInfo(): { type: '@' | '#' | '[['; query: string; pos: number } | null {
    const cursorPos = this.input.getSelection().from;
    const text = this.input.getValue();
    // The embedded editor gets `[[` / `#` from Obsidian and `@` from
    // MentionSuggest — this popup only serves the textarea fallback.
    if (this.input.nativeSuggest) return null;

    // Scan backwards to find @, #, or [[
    for (let i = cursorPos - 1; i >= 0; i--) {
      const char = text[i];
      const nextChar = text[i + 1];

      // Check for [[ trigger
      if (char === '[' && nextChar === '[') {
        // [[ can trigger anywhere for file mention
        const rawQuery = text.slice(i + 2, cursorPos);
        // Only trigger if no ] closes the bracket yet and no spaces
        if (!/[\]\s]/.test(rawQuery)) {
          return { type: '[[', query: rawQuery, pos: i };
        }
        break;
      } else if (char === '@') {
        // @ can trigger anywhere
        const rawQuery = text.slice(i + 1, cursorPos);
        // Only trigger if no spaces between @ and cursor
        if (!/\s/.test(rawQuery)) {
          return { type: '@', query: rawQuery, pos: i };
        }
        break;
      } else if (char === '#') {
        // Check if this is a markdown heading: "# " at line start
        // Only skip if: it's at line start AND immediately followed by space
        const lineStart = text.lastIndexOf('\n', i) + 1;
        const beforeTrigger = text.slice(lineStart, i);
        const afterTrigger = text[i + 1];

        const isLineStart = /^\s*$/.test(beforeTrigger);
        const hasSpaceAfter = afterTrigger === ' ' || afterTrigger === '\t';
        const isMarkdownHeading = isLineStart && hasSpaceAfter;

        if (isMarkdownHeading) {
          // This looks like "# " at line start, skip and continue searching
          continue;
        }

        // This # can trigger tag suggestion
        const rawQuery = text.slice(i + 1, cursorPos);
        if (!/\s/.test(rawQuery)) {
          return { type: '#', query: rawQuery, pos: i };
        }
        break;
      } else if (char === '\n') {
        // Hit newline, stop searching
        break;
      } else if (char === ' ' || char === '\t') {
        // Hit whitespace, stop searching
        break;
      }
    }

    return null;
  }

  /**
   * Get file suggestions matching the query.
   * Returns paths like "folder/file" (without extension).
   */
  private getFileSuggestions(query: string): string[] {
    const lower = query.toLowerCase();
    const suggestions: string[] = [];

    try {
      const allFiles = this.app.vault.getFiles();

      // If query is empty, just return first 8 files
      if (lower.length === 0) {
        return allFiles.slice(0, 8).map(f => f.path);
      }

      // Otherwise, search all files and return matching ones (up to 8)
      for (const file of allFiles) {
        const basename = file.basename.toLowerCase();
        const fullPath = file.path.toLowerCase();

        // Match against both basename and full path for better search
        if (basename.includes(lower) || fullPath.includes(lower)) {
          suggestions.push(file.path);
          if (suggestions.length >= 8) break;
        }
      }
    } catch (err) {
      console.error('[Journal Partner] getFileSuggestions error', err);
    }

    return suggestions;
  }

  /**
   * Get tag suggestions matching the query.
   * Returns tags like "tag-name" (without the # prefix).
   */
  private getTagSuggestions(query: string): string[] {
    const lower = query.toLowerCase();
    const suggestions: Set<string> = new Set();

    try {
      const cache = this.app.metadataCache;
      const allFiles = this.app.vault.getFiles();

      for (const file of allFiles) {
        const metadata = cache.getFileCache(file);
        if (!metadata) continue;

        // Check inline tags in the file content
        // metadata.tags is an array of { tag: '#mytag', position: ... }
        if (metadata.tags && Array.isArray(metadata.tags)) {
          for (const tagObj of metadata.tags) {
            if (typeof tagObj !== 'object' || !tagObj.tag) continue;

            // tagObj.tag is like "#mytag" or "#parent/child"
            let tagName = tagObj.tag;
            if (tagName.startsWith('#')) {
              tagName = tagName.slice(1);
            }

            const tagLower = tagName.toLowerCase();
            if (lower.length === 0 || tagLower.includes(lower)) {
              suggestions.add(tagName);
              if (suggestions.size >= 8) break;
            }
          }
        }

        // Also check frontmatter tags
        if (metadata.frontmatter?.tags) {
          const fm = metadata.frontmatter.tags as string | string[];
          const tagsArray: string[] = [];

          if (typeof fm === 'string') {
            tagsArray.push(fm);
          } else if (Array.isArray(fm)) {
            for (const item of fm) {
              if (typeof item === 'string') {
                tagsArray.push(item);
              }
            }
          }

          for (const tag of tagsArray) {
            const tagLower = tag.toLowerCase();
            if (lower.length === 0 || tagLower.includes(lower)) {
              suggestions.add(tag);
              if (suggestions.size >= 8) break;
            }
          }
        }

        if (suggestions.size >= 8) break;
      }
    } catch (err) {
      console.error('[Journal Partner] getTagSuggestions error', err);
    }

    return Array.from(suggestions);
  }

  /**
   * Display the autocomplete popup with suggestions.
   */
  private showAutocompletePopup(type: '@' | '#' | '[[', suggestions: string[]): void {
    this.autocompleteSuggestions = suggestions;
    this.autocompleteItemsEl.empty();

    for (let i = 0; i < suggestions.length; i++) {
      const suggestion = suggestions[i];
      const item = this.autocompleteItemsEl.createDiv({
        cls: 'jp-autocomplete-item' + (i === 0 ? ' is-active' : ''),
      });

      // Only show icon for tags
      if (type === '#') {
        const icon = item.createSpan({ cls: 'jp-autocomplete-item-icon' });
        icon.setText('#');
      }

      const text = item.createSpan({ cls: 'jp-autocomplete-item-text' });
      text.setText(suggestion);
    }

    this.autocompleteActive = true;
    this.autocompletePopupEl.addClass('is-active');
  }

  /**
   * Hide the autocomplete popup.
   */
  private hideAutocompletePopup(): void {
    this.autocompleteActive = false;
    this.autocompletePopupEl.removeClass('is-active');
    this.autocompleteItemsEl.empty();
  }

  /**
   * Navigate suggestions up or down.
   */
  private navigateSuggestions(direction: 'up' | 'down'): void {
    if (!this.autocompleteActive || this.autocompleteSuggestions.length === 0) return;

    // Remove active class from current
    const items = this.autocompleteItemsEl.querySelectorAll('.jp-autocomplete-item');
    if (items[this.autocompleteSelectedIndex]) {
      items[this.autocompleteSelectedIndex].removeClass('is-active');
    }

    // Move index
    if (direction === 'down') {
      this.autocompleteSelectedIndex = (this.autocompleteSelectedIndex + 1) % items.length;
    } else {
      this.autocompleteSelectedIndex = (this.autocompleteSelectedIndex - 1 + items.length) % items.length;
    }

    // Add active class to new current
    if (items[this.autocompleteSelectedIndex]) {
      items[this.autocompleteSelectedIndex].addClass('is-active');
      items[this.autocompleteSelectedIndex].scrollIntoView({ block: 'nearest' });
    }
  }

  /**
   * Insert the selected suggestion into the textarea.
   */
  private selectCurrentSuggestion(): void {
    if (!this.autocompleteActive || this.autocompleteSelectedIndex < 0) return;

    const suggestion = this.autocompleteSuggestions[this.autocompleteSelectedIndex];
    if (!suggestion) return;

    this.insertSuggestion(suggestion, this.autocompleteType || '@');
  }

  /**
   * Replace the trigger + query with the formatted suggestion.
   */
  private insertSuggestion(suggestion: string, type: '@' | '#'): void {
    const trigger = this.getTriggerInfo();
    if (!trigger) return;

    const startPos = trigger.pos;
    const endPos = this.input.getSelection().from;

    // Replace @query or #query with the suggestion
    let replacement = '';
    if (type === '@') {
      replacement = `[[${suggestion}]]`;
    } else if (type === '#') {
      replacement = `#${suggestion}`;
    }

    this.input.replaceRange(replacement + ' ', startPos, endPos);
    this.hideAutocompletePopup();
    this.input.focus();
  }
}

// ── Delete confirmation modal ──────────────────────────────────────────────

interface DeleteConfirmOptions {
  title: string;
  /** Single-line preview of the entry body. */
  preview: string;
  /** HH:MM timestamp of the entry being deleted. */
  timestamp: string;
  /** Audio file paths that will be trashed (empty = text-only delete). */
  audioPaths: string[];
  /** Which delete mode the user picked — affects copy in the dialog body. */
  mode: DeleteMode;
  onConfirm: () => void;
}

/**
 * Small confirm dialog shown before any timeline entry is deleted. Two
 * affordances:
 *   - Body preview + audio file list (so the user sees what they're about
 *     to lose before clicking 删除)
 *   - Esc / 取消 / clicking outside all dismiss
 *
 * Audio files are trashed via `fileManager.trashFile` (Obsidian-respecting
 * recycle bin), not permanently removed — the modal copy reflects that.
 */
class DeleteConfirmModal extends Modal {
  private opts: DeleteConfirmOptions;

  constructor(app: import('obsidian').App, opts: DeleteConfirmOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.opts.title);

    contentEl.addClass('jp-delete-confirm');

    contentEl.createEl('p', {
      cls: 'jp-delete-confirm-question',
      text:
        this.opts.mode === 'audio-only'
          ? t('menu.confirmDeleteWithAudio')
          : t('menu.confirmDelete'),
    });

    // Preview card — timestamp + body preview
    const preview = contentEl.createDiv({ cls: 'jp-delete-confirm-preview' });
    preview.createSpan({
      cls: 'jp-timestamp',
      text: this.opts.timestamp,
    });
    preview.createSpan({
      cls: 'jp-delete-confirm-preview-text',
      text: this.opts.preview.length > 0 ? this.opts.preview : t('menu.emptyMemo'),
    });

    // Audio file list (only when audio is being trashed)
    if (this.opts.audioPaths.length > 0) {
      const audioBlock = contentEl.createDiv({ cls: 'jp-delete-confirm-audio' });
      audioBlock.createDiv({
        cls: 'jp-delete-confirm-audio-label',
        text:
          this.opts.mode === 'audio-only'
            ? t('menu.audioToTrash')
            : t('menu.audioAlsoDeleted'),
      });
      const list = audioBlock.createEl('ul', { cls: 'jp-delete-confirm-audio-list' });
      for (const path of this.opts.audioPaths) {
        list.createEl('li', { text: path });
      }
    }

    // Action buttons
    const actions = contentEl.createDiv({ cls: 'jp-delete-confirm-actions' });
    const cancelBtn = actions.createEl('button', {
      cls: 'jp-delete-confirm-cancel',
      text: t('common.cancel'),
    });
    cancelBtn.addEventListener('click', () => this.close());

    const confirmBtn = actions.createEl('button', {
      cls: 'mod-warning jp-delete-confirm-confirm',
      text: t('common.delete'),
    });
    confirmBtn.addEventListener('click', () => {
      this.close();
      this.opts.onConfirm();
    });
    // Initial focus on cancel — safer default for a destructive dialog.
    window.setTimeout(() => cancelBtn.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * The capture view opened as a main-area tab.
 *
 * Same UI as the sidebar view — the layout follows the leaf's width — but it is
 * a separate view type, so both can be open at once, and it resumes where the
 * user left off instead of always starting on today's stream.
 */
export class JournalHomeView extends JournalCaptureView {
  getViewType(): string {
    return HOME_VIEW_TYPE;
  }

  protected persistsViewState(): boolean {
    return true;
  }

  /** Coming back to a tab that was scrolled down must not jump to the input. */
  protected focusesOnActivate(): boolean {
    return (this.containerEl.children[1]?.scrollTop ?? 0) < 8;
  }
}
