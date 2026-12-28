import {
  App,
  ButtonComponent,
  DropdownComponent,
  Editor,
  ExtraButtonComponent,
  FuzzySuggestModal,
  MarkdownPostProcessorContext,
  MarkdownView,
  Menu,
  Notice,
  ObsidianProtocolData,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  TextComponent,
  WorkspaceItem,
  WorkspaceLeaf,
  moment,
  setIcon,
} from 'obsidian';
import {
  EditorState,
  Extension,
  Prec,
  StateEffect,
  Transaction,
} from '@codemirror/state';
import {
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  keymap,
} from '@codemirror/view';
import {
  appHasDailyNotesPluginLoaded,
  createDailyNote,
  getAllDailyNotes,
  getDailyNote,
} from 'obsidian-daily-notes-interface';

import {
  DEFAULT_SETTINGS,
  HabitConfig,
  JournalPartnerSettings,
  appendToJournalSection,
  buildDecorations,
  buildEntryLine,
  buildImageRowDecorations,
  buildTaskLine,
  findSection,
  generateTimestamp,
  getTimestampRanges,
} from './section';
import { CAPTURE_VIEW_TYPE, HOME_VIEW_TYPE, JournalCaptureView, JournalHomeView } from './capture-view';
import {
  buildCardMarkdown,
  cardDay,
  cardFileName,
  cardFileNameWithSuffix,
  cardId,
  cardTraceText,
  normalizeCardTags,
  sanitizeCardKeyword,
  parseTagList,
} from './cards';
import { MentionSuggest } from './mention-suggest';
import { HABIT_ICON_CHOICES, makeHabit } from './habits';
import { clearQuoteMemo } from './quotes';
import { setLanguage, t } from './i18n';
import { getTimestampFormats, getTimestampPattern, timestampToSeconds, validateTimestampFormat } from './time-format';
import { findOrphanDefaultTags, removeDefaultTag, renameDefaultTag, toTagToken } from './default-tags';
import { registerStartupOpen } from './startup';
import { TwitterSyncModal, syncTwitterForDate, syncTwitterRecent } from './twitter-sync-runner';
import { SYNC_DAYS_MAX, SYNC_DAYS_MIN, clampSyncDays, todayKey } from './twitter-sync';

// ── CM6 utilities ───────────────────────────────────────────────────────────

/** Effect that forces decoration recomputation after settings change. */
const forceUpdateEffect = StateEffect.define<null>();

// ── Plugin ──────────────────────────────────────────────────────────────────

export default class JournalPartnerPlugin extends Plugin {
  settings: JournalPartnerSettings;

  async onload() {
    await this.loadSettings();
    this.applyCSSVariables();
    this.registerEditorExtension(this.createEditorExtensions());
    // `@` file mentions in the capture box, same behaviour as `[[`.
    this.registerEditorSuggest(new MentionSuggest(this.app));
    this.registerMarkdownPostProcessor((el, ctx) => this.postProcessor(el, ctx));
    const settingsTab = new JournalPartnerSettingTab(this.app, this);
    this.addSettingTab(settingsTab);
    this.registerDomEvent(window, 'languagechange', () => {
      if (this.settings.language !== 'system') return;
      setLanguage('system');
      if (settingsTab.containerEl.isShown()) settingsTab.display();
      this.refreshCaptureViews();
    });

    // Capture sidebar view
    this.registerView(
      CAPTURE_VIEW_TYPE,
      leaf => new JournalCaptureView(leaf, this),
    );
    // Same view as a main-area tab, with its own type so both can be open.
    this.registerView(
      HOME_VIEW_TYPE,
      leaf => new JournalHomeView(leaf, this),
    );
    if (Platform.isMobile) {
      const syncNavbar = () => this.syncMobileNavbar();
      this.registerEvent(this.app.workspace.on('active-leaf-change', syncNavbar));
      this.registerEvent(this.app.workspace.on('layout-change', syncNavbar));
      this.app.workspace.onLayoutReady(syncNavbar);
      this.register(() => document.body.removeClass('jp-hide-mobile-navbar'));
    }
    this.addCommand({
      id: 'open-capture-view',
      name: t('cmd.openSidebar'),
      callback: () => void this.activateCaptureView(),
    });
    this.addCommand({
      id: 'open-home-view',
      name: t('cmd.openHome'),
      callback: () => void this.activateHomeView(),
    });
    // Hidden from the palette while the X sync switch is off.
    this.addCommand({
      id: 'sync-twitter-today',
      name: t('cmd.syncTwitterToday'),
      checkCallback: (checking: boolean) => {
        if (!this.settings.twitterEnabled) return false;
        if (!checking) void syncTwitterRecent(this.app, this.settings);
        return true;
      },
    });
    this.addCommand({
      id: 'sync-twitter-date',
      name: t('cmd.syncTwitterDate'),
      checkCallback: (checking: boolean) => {
        if (!this.settings.twitterEnabled) return false;
        if (!checking) {
          new TwitterSyncModal(
            this.app,
            todayKey(this.settings.twitterTimezone),
            (dateKey, force) => void syncTwitterForDate(this.app, this.settings, dateKey, force),
          ).open();
        }
        return true;
      },
    });
    this.addCommand({
      id: 'new-card',
      name: t('cmd.newCard'),
      // Hidden from the palette while card notes are switched off.
      checkCallback: (checking: boolean) => {
        if (!this.settings.cardsEnabled) return false;
        if (!checking) void this.beginCard();
        return true;
      },
    });
    this.addRibbonIcon('feather', 'Journal Partner', () => void this.openDefaultView());

    // ── Editor context menu: add selection to today's Journal ──
    // Only shown when there is a non-empty text selection, so it does not
    // clutter the menu during normal editing. Writes through the same
    // `writeToTodayJournal` path used by the sidebar and URL protocol handler.
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu: Menu, editor: Editor, info) => {
        const selection = editor.getSelection().trim();
        if (selection.length === 0) return;
        menu.addItem(item =>
          item
            .setTitle(t('cmd.addSelectionToJournal'))
            .setIcon('feather')
            .onClick(() => void this.addSelectionToJournal(selection)),
        );
        if (!this.settings.cardsEnabled) return;
        menu.addItem(item =>
          item
            .setTitle(t('cmd.selectionToCard'))
            .setIcon('sticky-note')
            .onClick(() => void this.beginCard({
              content: selection,
              source: info?.file?.basename ?? '',
            })),
        );
      }),
    );

    // ── URL protocol handler (Path B: Action Button + Shortcuts) ──
    // Registers obsidian://journal-partner so that an iOS Shortcut (or any
    // tool that can open URLs) can write to today's `## Journal` section
    // without opening the capture view or any other UI.
    //
    // Usage (from a Shortcut):
    //   obsidian://journal-partner?text=<urlencoded>
    //   obsidian://journal-partner?text=<...>&time=15:30
    //
    // (`action` is reserved by Obsidian for the protocol name itself —
    // don't use it as a custom routing key.)
    this.registerObsidianProtocolHandler('journal-partner', params => {
      void this.handleProtocol(params);
    });
    registerStartupOpen(this.app.workspace, this, () => this.settings.openOnStartup,
      () => this.openDefaultView({ startup: true }), error => {
        console.error('[Journal Partner] startup open failed', error);
        new Notice(t('notice.startupOpenFailed'));
      });
  }

  /** Ribbon and startup: open whichever surface the user chose in settings. */
  async openDefaultView(options: { startup?: boolean } = {}): Promise<void> {
    if (!Platform.isMobile && this.settings.desktopOpenTarget === 'home') {
      await this.activateHomeView();
      return;
    }
    await this.activateCaptureView(options);
  }

  /** Open the main-area tab, reusing the one that is already there. */
  async activateHomeView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | undefined = workspace.getLeavesOfType(HOME_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: HOME_VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
    (leaf.view as JournalCaptureView | undefined)?.focusInputOnOpen?.(true);
  }

  /** Every open capture UI: the sidebar view and the main-area tab. */
  private captureLeaves(): WorkspaceLeaf[] {
    return [CAPTURE_VIEW_TYPE, HOME_VIEW_TYPE].flatMap(type => this.app.workspace.getLeavesOfType(type));
  }

  async activateCaptureView(options: { startup?: boolean } = {}) {
    const wantSidebar = !Platform.isMobile ||
      (Platform.isMobile && this.settings.mobileOpenInSidebar);
    const existing = this.app.workspace.getLeavesOfType(CAPTURE_VIEW_TYPE);

    // `revealLeaf` only activates a leaf in place — it never relocates it, and
    // a leaf inside the right sidebar cannot be moved back into the editor
    // area that way. So the sidebar is only reused when the current target is
    // also the sidebar AND the existing leaf already lives there. Any other
    // combination means the existing leaf is in the wrong pane and must be
    // detached before rebuilding at the intended location.
    if (existing.length > 0) {
      if (options.startup) {
        // Keep the restored pane and draft, even if it is docked differently
        // from the current open-location preference.
        await this.app.workspace.revealLeaf(existing[0]);
        (existing[0].view as JournalCaptureView).focusInputOnOpen?.(true);
        return;
      }
      if (wantSidebar && this.isInRightSidebar(existing[0])) {
        // Focus synchronously (before any await) so that when this runs inside
        // a tap gesture on mobile, iOS still treats focus() as user-initiated
        // and raises the on-screen keyboard. focusInputOnOpen() also retries
        // across the next few frames for cold / slow mounts.
        const view = existing[0].view as unknown as JournalCaptureView | undefined;
        view?.focusInputOnOpen?.(true);
        void this.app.workspace.revealLeaf(existing[0]);
        return;
      }
      if (!Platform.isMobile) {
        // Desktop has no open-location preference for this view, so a leaf
        // outside the sidebar was dragged there on purpose. Keep it (and its
        // draft) instead of tearing it down to rebuild it in the sidebar.
        void this.app.workspace.revealLeaf(existing[0]);
        (existing[0].view as JournalCaptureView | undefined)?.focusInputOnOpen?.(true);
        return;
      }
      existing[0].detach();
    }

    const leaf: WorkspaceLeaf | null = wantSidebar
      ? this.app.workspace.getRightLeaf(false)
      : this.app.workspace.getLeaf(true);
    if (!leaf) return;
    await leaf.setViewState({ type: CAPTURE_VIEW_TYPE, active: true });
    void this.app.workspace.revealLeaf(leaf);
    // The view's own onOpen() already schedules a focus; repeat here as well
    // because onOpen can run before the leaf is actually painted, and the
    // retry schedule is idempotent (it bails once the input is focused).
    const view = leaf.view as unknown as JournalCaptureView | undefined;
    view?.focusInputOnOpen?.(true);
  }

  /** True when the leaf lives somewhere inside the right sidebar / mobile drawer. */
  private isInRightSidebar(leaf: WorkspaceLeaf): boolean {
    const rightSplit = this.app.workspace.rightSplit;
    let node: WorkspaceItem | null = leaf;
    while (node && node !== rightSplit) {
      node = node.parent ?? null;
    }
    return node === rightSplit;
  }

  // ── Quick-capture write path (shared) ─────────────────────────────────────

  /**
   * Append a single entry to today's `## Journal` section.
   *
   * Used by both the in-app capture textarea and the URL protocol handler.
   * Creates today's daily note and the journal heading if they don't exist
   * yet.
   *
   * @param text     Raw user content (may contain newlines).
   * @param ts       Timestamp string in `HH:MM` form. Defaults to now.
   * @param audio    Optional vault-relative path to an audio attachment;
   *                 when provided, ` ![[path]]` is appended to the entry.
   * @returns        true on success, false if Daily Notes plugin is missing
   *                 or the write fails.
   */
  async writeToTodayJournal(text: string, ts?: string, audio?: string, images?: string[]): Promise<boolean> {
    if (!appHasDailyNotesPluginLoaded()) {
      new Notice(t('notice.dailyNotesRequired'));
      return false;
    }
    const trimmed = text.trim();
    const audioPath = audio?.trim() ?? '';
    const imageList = (images ?? []).filter(Boolean);
    // Require at least one of text / audio / images — an entry with none is junk.
    if (trimmed.length === 0 && audioPath.length === 0 && imageList.length === 0) return false;

    // Images append at the very END of the entry, inline after the text (a
    // single space, so the markdown image renders right after the words rather
    // than starting a new visual line / a separate continuation line).
    const imagesText = imageList.join(' ');
    const withImages = (body: string) => {
      const parts = [body, imagesText].filter(Boolean);
      return parts.join(' ');
    };

    const stamp = ts ?? generateTimestamp(this.settings.timestampFormat);

    // Check if this is a task entry (starts with [ ] or [x])
    const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(trimmed);
    let line: string;

    if (taskMatch) {
      // Task format: extract checkbox state and content
      const isCompleted = taskMatch[1].toLowerCase() === 'x';
      const taskContent = taskMatch[2];
      const body = audioPath.length > 0
        ? `${taskContent}${taskContent.length > 0 ? ' ' : ''}![[${audioPath}]]`
        : taskContent;
      line = buildTaskLine(withImages(body).replace(/\r\n/g, '\n'), stamp, isCompleted);
    } else {
      // Regular memo entry
      const body = audioPath.length > 0
        ? `${trimmed}${trimmed.length > 0 ? ' ' : ''}![[${audioPath}]]`
        : trimmed;
      line = buildEntryLine(withImages(body).replace(/\r\n/g, '\n'), stamp);
    }

    try {
      let file = getDailyNote(moment(), getAllDailyNotes());
      if (!file) {
        file = (await createDailyNote(moment()));
      }
      await this.app.vault.process(file, content =>
        appendToJournalSection(content, this.settings, line),
      );
      return true;
    } catch (err) {
      console.error('[Journal Partner] writeToTodayJournal failed', err);
      new Notice(t('notice.writeFailed', { msg: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  }

  /**
   * Write a text selection (from the editor context menu) to today's journal.
   * Shows a preview toast on success so the user gets immediate feedback that
   * the entry landed in today's daily note.
   */
  private async addSelectionToJournal(text: string): Promise<void> {
    const ok = await this.writeToTodayJournal(text);
    if (!ok) return;
    const previewSrc = text.trim().replace(/\s+/g, ' ');
    const preview = previewSrc.slice(0, 20);
    const ellip = previewSrc.length > 20 ? '…' : '';
    new Notice(t('notice.selectionCaptured', { preview, ellipsis: ellip }));
  }

  // ── Card notes ───────────────────────────────────────────────────────────

  /**
   * Create one card file: `<cardFolder>/<YYYYMMDD-HHmm keyword>.md`.
   *
   * A card is a file of its own, never a journal entry — the journal only gets
   * a one-line trace pointing at it (when `cardTraceInJournal` is on), so the
   * timeline keeps recording what happened while the card stays atomic.
   *
   * @returns the created file, or null when the write failed.
   */
  async createCard(input: {
    type: string;
    tags: string[];
    source: string;
    links: string[];
    content: string;
  }): Promise<TFile | null> {
    const content = input.content.trim();
    if (content.length === 0) return null;

    const folder = (this.settings.cardFolder ?? '').trim().replace(/^\/+|\/+$/g, '') || 'Cards';
    const now = new Date();
    const id = cardId(now);
    const keyword = sanitizeCardKeyword(content);
    try {
      const tags = normalizeCardTags(input.tags);
      await this.ensureCardFolder(folder);
      let path = `${folder}/${cardFileName(id, keyword)}`;
      // Two cards in the same minute would otherwise collide.
      for (let suffix = 2; this.app.vault.getAbstractFileByPath(path); suffix++) {
        path = `${folder}/${cardFileNameWithSuffix(id, keyword, suffix)}`;
      }
      const file = await this.app.vault.create(path, buildCardMarkdown({
        type: input.type,
        tags,
        source: input.source,
        links: input.links,
        content,
        created: now,
        daily: cardDay(now),
      }));
      if (this.settings.cardTraceInJournal) {
        await this.writeToTodayJournal(cardTraceText(file.basename, tags));
      }
      return file;
    } catch (err) {
      console.error('[Journal Partner] createCard failed', err);
      new Notice(t('card.failed', { msg: err instanceof Error ? err.message : String(err) }));
      return null;
    }
  }

  /** Create `folder` and any missing parents. */
  private async ensureCardFolder(folder: string): Promise<void> {
    let current = '';
    for (const part of folder.split('/').filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
    }
  }

  /** Open a capture view in card mode, optionally prefilled from a selection. */
  async beginCard(prefill: { content?: string; source?: string } = {}): Promise<void> {
    if (!this.settings.cardsEnabled) return;
    await this.openDefaultView();
    window.setTimeout(() => {
      for (const leaf of this.captureLeaves()) {
        (leaf.view as JournalCaptureView | undefined)?.beginCard?.(prefill);
      }
    }, 150);
  }

  /**
   * Handle `obsidian://journal-partner?...` URLs.
   *
   * The protocol handler is registered specifically for `journal-partner`,
   * so every invocation is implicitly the quick-capture action. We accept:
   *   - `cmd`  optional command: "record" → open sidebar and start recording
   *   - `text`  (optional if `audio` is given) — entry body
   *   - `time`  optional `HH:MM` override
   *   - `audio` optional vault-relative attachment path; rendered as
   *             `![[path]]` so Obsidian shows the inline audio player
   *
   * Note: `params.action` is reserved by Obsidian and will always equal
   * the protocol handler name (`journal-partner`) here — do NOT use it
   * as a routing key.
   */
  private async handleProtocol(params: ObsidianProtocolData): Promise<void> {
    // ── cmd=record: open sidebar and immediately start recording ──────────
    if (params.cmd === 'record') {
      await this.activateCaptureView();
      // Give Obsidian a tick to mount the leaf before we touch the view
      window.setTimeout(() => {
        const leaves = this.app.workspace.getLeavesOfType(CAPTURE_VIEW_TYPE);
        const view = leaves[0]?.view as JournalCaptureView | undefined;
        if (view) void view.beginRecording();
      }, 150);
      return;
    }

    const text = params.text ?? '';
    const audio = params.audio ?? '';

    if (text.trim().length === 0 && audio.trim().length === 0) {
      new Notice(t('notice.protocolNeedText'));
      return;
    }

    const time = params.time;
    const tsValid = typeof time === 'string'
      && timestampToSeconds(time, getTimestampFormats(this.settings)) !== null;
    const ts = tsValid ? time : undefined;

    const ok = await this.writeToTodayJournal(text, ts, audio);
    if (ok) {
      const previewSrc = text.trim().length > 0 ? text : (audio || t('common.audio'));
      const preview = previewSrc.trim().replace(/\s+/g, ' ').slice(0, 20);
      const ellip = previewSrc.length > 20 ? '…' : '';
      const tag = audio.trim().length > 0 ? '🎙️' : '📝';
      new Notice(t('notice.recorded', { tag, preview, ellipsis: ellip }));
    }
  }

  // ── Editor extension (source + live-preview) ───────────────────────────────

  private createEditorExtensions(): Extension[] {
    const getSettings = () => this.settings;

    // ViewPlugin renders timestamp decorations
    const viewPlugin = ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
          this.decorations = buildDecorations(
            view.state.doc.toString(),
            getSettings(),
          );
        }

        update(update: ViewUpdate) {
          const needsRebuild =
            update.docChanged ||
            update.viewportChanged ||
            update.transactions.some(tr =>
              tr.effects.some(e => e.is(forceUpdateEffect)),
            );
          if (needsRebuild) {
            this.decorations = buildDecorations(
              update.state.doc.toString(),
              getSettings(),
            );
          }
        }
      },
      { decorations: v => v.decorations },
    );

    // ViewPlugin tags picture-only lines of the journal, so several pictures
    // on one line read as a compact row instead of a long vertical run.
    const imageRowPlugin = ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
          this.decorations = buildImageRowDecorations(
            view.state.doc.toString(),
            getSettings(),
          );
        }

        update(update: ViewUpdate) {
          const needsRebuild =
            update.docChanged ||
            update.viewportChanged ||
            update.transactions.some(tr =>
              tr.effects.some(e => e.is(forceUpdateEffect)),
            );
          if (needsRebuild) {
            this.decorations = buildImageRowDecorations(
              update.state.doc.toString(),
              getSettings(),
            );
          }
        }
      },
      { decorations: v => v.decorations },
    );

    // Transaction filter: reject changes that overlap a timestamp range
    const readonlyFilter = EditorState.transactionFilter.of(
      (tr: Transaction) => {
        if (!this.settings.readonlyTimestamps || !tr.docChanged) return tr;

        const timestamps = getTimestampRanges(
          tr.startState.doc.toString(),
          this.settings,
        );
        let blocked = false;

        tr.changes.iterChanges((fromA, toA) => {
          if (blocked) return;
          for (const { from, to } of timestamps) {
            if (fromA < to && toA > from) {
              blocked = true;
              break;
            }
          }
        });

        if (blocked) {
          new Notice(t('notice.timestampReadonly'));
          return []; // reject the transaction
        }

        return tr;
      },
    );

    return [viewPlugin, imageRowPlugin, readonlyFilter, this.createEnterKeymap(), this.createTabKeymap()];
  }

  /**
   * Returns a high-priority keymap extension that intercepts Enter inside the
   * target section.
   */
  private createEnterKeymap(): Extension {
    return Prec.high(
      keymap.of([
        {
          key: 'Enter',
          run: (view: EditorView): boolean => {
            if (!this.settings.autoTimestamp) return false;

            const state = view.state;
            const doc = state.doc.toString();
            const section = findSection(
              doc,
              this.settings.targetHeading,
              this.settings.headingLevel,
            );
            if (!section) return false;

            const cursor = state.selection.main;
            if (cursor.head < section.from || cursor.head > section.to) {
              return false;
            }

            const line = state.doc.lineAt(cursor.head);

            const indentMatch = line.text.match(/^(\s*)/);
            const currentIndent = indentMatch?.[1] ?? '';
            const isNested = currentIndent.length > 0;

            const markerMatch = line.text.match(/^\s*([-*+]\s+)/);
            const listMarker = markerMatch ? markerMatch[1] : '';

            if (!listMarker) return false;

            let insertion: string;

            if (isNested) {
              insertion = '\n' + currentIndent + listMarker;
            } else {
              const ts = generateTimestamp(this.settings.timestampFormat);
              insertion = '\n' + listMarker + ts + ' ';
            }

            view.dispatch(
              state.update({
                changes: { from: cursor.from, to: cursor.to, insert: insertion },
                selection: { anchor: cursor.from + insertion.length },
                scrollIntoView: true,
              }),
            );

            return true;
          },
        },
      ]),
    );
  }

  /**
   * Returns a high-priority keymap extension that intercepts Tab inside the
   * target section.
   */
  private createTabKeymap(): Extension {
    return Prec.high(
      keymap.of([
        {
          key: 'Tab',
          run: (view: EditorView): boolean => {
            const state = view.state;
            const doc = state.doc.toString();
            const section = findSection(
              doc,
              this.settings.targetHeading,
              this.settings.headingLevel,
            );
            if (!section) return false;

            const cursor = state.selection.main;
            if (cursor.head < section.from || cursor.head > section.to) {
              return false;
            }

            const line = state.doc.lineAt(cursor.head);

            const indentMatch = line.text.match(/^(\s*)/);
            const currentIndent = indentMatch?.[1] ?? '';
            const isTopLevel = currentIndent.length === 0;

            if (!isTopLevel) return false;

            const timestampMatch = line.text.match(
              new RegExp(`^([-*+]\\s+)(${getTimestampPattern(this.settings)})\\s+`),
            );

            if (!timestampMatch) return false;

            const markerAndSpace = timestampMatch[1];
            const timestampText = timestampMatch[2];

            const contentAfterTimestamp = line.text.slice(timestampMatch[0].length);

            const newLinePrefix = '\t' + markerAndSpace + contentAfterTimestamp;

            const replaceEnd =
              line.from +
              markerAndSpace.length +
              timestampText.length +
              1 +
              contentAfterTimestamp.length;

            const changes = [
              { from: line.from, to: replaceEnd, insert: newLinePrefix },
            ];

            view.dispatch(
              state.update({
                changes,
                selection: { anchor: line.from + 1 + markerAndSpace.length },
                scrollIntoView: true,
              }),
            );

            return true;
          },
        },
      ]),
    );
  }

  // ── Reading-view post processor ────────────────────────────────────────────

  private postProcessor(
    el: HTMLElement,
    ctx: MarkdownPostProcessorContext,
  ) {
    const info = ctx.getSectionInfo(el);
    if (!info) return;
    if (!this.isInTargetSection(info.text, info.lineStart)) return;
    this.highlightTimestampsInElement(el);
    this.markImageRows(el);
  }

  /**
   * Tag blocks that hold nothing but two or more pictures with `jp-entry-images`,
   * so the stylesheet lays them out as a compact row. `main.ts`'s editor
   * extension does the same for Live Preview.
   */
  private markImageRows(el: HTMLElement) {
    const blocks: HTMLElement[] = el.matches('p, li') ? [el] : [];
    blocks.push(...Array.from(el.querySelectorAll<HTMLElement>('p, li')));
    for (const block of blocks) {
      if (block.textContent?.trim()) continue;
      if (block.querySelectorAll('img').length >= 2) block.addClass('jp-entry-images');
    }
  }

  private isInTargetSection(docText: string, lineStart: number): boolean {
    const section = findSection(
      docText,
      this.settings.targetHeading,
      this.settings.headingLevel,
    );
    if (!section) return false;

    const sectionStartLine =
      docText.slice(0, section.from).split('\n').length - 1;
    const sectionEndLine =
      docText.slice(0, section.to).split('\n').length - 1;

    return lineStart >= sectionStartLine && lineStart < sectionEndLine;
  }

  private highlightTimestampsInElement(el: HTMLElement) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) textNodes.push(node as Text);

    for (const textNode of textNodes) {
      const raw = textNode.textContent ?? '';
      const m = new RegExp(`(?:${getTimestampPattern(this.settings)})(?=\\s|$)`).exec(raw);
      if (!m) continue;

      const before = raw.slice(0, m.index);
      const after = raw.slice(m.index + m[0].length);
      const span = createSpan({ cls: 'jp-timestamp', text: m[0] });

      const parent = textNode.parentNode;
      if (before) parent.insertBefore(document.createTextNode(before), textNode);
      parent.insertBefore(span, textNode);
      if (after) parent.insertBefore(document.createTextNode(after), textNode);
      parent.removeChild(textNode);
    }
  }

  // ── CSS variables & settings plumbing ─────────────────────────────────────

  applyCSSVariables() {
    const root = document.documentElement;

    // Clear any legacy inline variables previously set on <html>; inline
    // styles would otherwise override the theme-scoped rules below.
    root.style.removeProperty('--jp-ts-color');
    root.style.removeProperty('--jp-ts-bg');
    root.style.removeProperty('--jp-ts-color-dark');
    root.style.removeProperty('--jp-ts-bg-dark');

    // Set the timestamp colors as CSS variables on <html>. Light values
    // define the defaults; the `.theme-dark` mapping in styles.css remaps
    // `--jp-ts-color` to `--jp-ts-color-dark` on <body>, which wins via
    // DOM inheritance when the dark theme is active.
    root.style.setProperty('--jp-ts-color', this.settings.timestampColor);
    root.style.setProperty('--jp-ts-bg', this.settings.timestampBgColor);
    root.style.setProperty('--jp-ts-color-dark', this.settings.timestampColorDark);
    root.style.setProperty('--jp-ts-bg-dark', this.settings.timestampBgColorDark);
  }

  async loadSettings() {
    const loaded = (await this.loadData()) as Partial<JournalPartnerSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...loaded };
    try { validateTimestampFormat(this.settings.timestampFormat); }
    catch { this.settings.timestampFormat = DEFAULT_SETTINGS.timestampFormat; }
    this.settings.timestampFormatHistory = getTimestampFormats(this.settings);
    if (typeof this.settings.openOnStartup !== 'boolean') this.settings.openOnStartup = false;
    if (this.settings.desktopOpenTarget !== 'home') this.settings.desktopOpenTarget = 'sidebar';
    // Cards: a folder that always resolves, and at least one type to pick.
    if (typeof this.settings.cardsEnabled !== 'boolean') this.settings.cardsEnabled = DEFAULT_SETTINGS.cardsEnabled;
    this.settings.cardDefaultTags = Array.isArray(this.settings.cardDefaultTags)
      ? parseTagList(this.settings.cardDefaultTags.map(String).join(' '))
      : [];
    if (typeof this.settings.cardFolder !== 'string' || this.settings.cardFolder.trim().length === 0) {
      this.settings.cardFolder = DEFAULT_SETTINGS.cardFolder;
    }
    if (!Array.isArray(this.settings.cardTypes) || this.settings.cardTypes.length === 0) {
      this.settings.cardTypes = [...DEFAULT_SETTINGS.cardTypes];
    } else {
      this.settings.cardTypes = this.settings.cardTypes
        .map(type => String(type).trim())
        .filter(type => type.length > 0);
      if (this.settings.cardTypes.length === 0) this.settings.cardTypes = [...DEFAULT_SETTINGS.cardTypes];
    }
    if (typeof this.settings.cardTraceInJournal !== 'boolean') {
      this.settings.cardTraceInJournal = DEFAULT_SETTINGS.cardTraceInJournal;
    }
    // Preserve STT for existing configured users; new installs start disabled.
    if (loaded?.sttEnabled === undefined) {
      this.settings.sttEnabled = Boolean(
        loaded?.sttEndpoint?.trim() && loaded?.sttApiKey?.trim(),
      );
    }
    // The auto-focus toggle shipped (pre-release) as `mobileAutoFocusInput`; it
    // now governs all platforms. Carry the old value onto the new key.
    const legacyAutoFocus = (loaded as { mobileAutoFocusInput?: unknown } | null)
      ?.mobileAutoFocusInput;
    if (
      loaded &&
      (loaded as { autoFocusInput?: unknown }).autoFocusInput === undefined &&
      typeof legacyAutoFocus === 'boolean'
    ) {
      this.settings.autoFocusInput = legacyAutoFocus;
    }
    // v2.20.1 introduced the quote template without `{date}`; anyone who already
    // saved the previous default would otherwise never pick up the highlight
    // date. Only the untouched default is migrated — a customised template is
    // left alone.
    if (this.settings.quoteTemplate === '“{quote}” —— {author}《{link}》') {
      this.settings.quoteTemplate = DEFAULT_SETTINGS.quoteTemplate;
    }
    // v2.22.0 made the quote button opt-in. Users who already configured a
    // WeRead key were using it — keep it visible for them after the upgrade.
    if (loaded && loaded.quoteEnabled === undefined && (loaded.wereadApiKey ?? '').trim().length > 0) {
      this.settings.quoteEnabled = true;
    }
    // The habit check-in tag moved from one global setting to a per-habit one.
    // Carry the old value into habits that don't have their own yet, so entries
    // written after the upgrade keep the tag they used to get.
    const legacyTag = (loaded as { habitTag?: unknown } | null)?.habitTag;
    if (typeof legacyTag === 'string' && legacyTag.trim().length > 0) {
      for (const habit of this.settings.habits) {
        if (!habit.tag) habit.tag = legacyTag.trim();
      }
      // Drop the dead key; the next saveSettings() removes it from data.json.
      delete (this.settings as unknown as Record<string, unknown>)['habitTag'];
    }
    // The X sync gained a master switch after it shipped with just a username;
    // anyone who already set a username keeps the feature on.
    if (loaded?.twitterEnabled === undefined && (loaded?.twitterHandle ?? '').trim().length > 0) {
      this.settings.twitterEnabled = true;
    }
    this.settings.twitterSyncDays = clampSyncDays(this.settings.twitterSyncDays);
    // Keep the i18n module in sync with the persisted language choice.
    setLanguage(this.settings.language);
  }

  private syncMobileNavbar(): void {
    if (!Platform.isMobile) return;
    const active = this.app.workspace.activeLeaf;
    const type = active?.view.getViewType();
    const visible = (type === CAPTURE_VIEW_TYPE || type === HOME_VIEW_TYPE) &&
      !(this.isInRightSidebar(active) && this.app.workspace.rightSplit.collapsed);
    document.body.toggleClass('jp-hide-mobile-navbar', this.settings.hideMobileNavbar && visible);
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.syncMobileNavbar();
    this.applyCSSVariables();
    this.refreshEditors();
    // Habit config and the quote-button toggle live in settings but are
    // rendered by the capture view, so push changes to any open view instead
    // of waiting for a reopen.
    this.captureLeaves().forEach(leaf => {
      const view = leaf.view;
      if (view instanceof JournalCaptureView) {
        view.refreshTodayTodosNow();
        view.refreshHabitBarNow();
        view.refreshQuoteButton();
        view.refreshTwitterButton();
        view.refreshLayoutNow();
        view.applyTimelineTheme();
        view.refreshCardsEnabled();
      }
    });
  }

  private refreshEditors() {
    this.app.workspace.iterateAllLeaves(leaf => {
      if (leaf.view instanceof MarkdownView) {
        const cm = (leaf.view.editor as unknown as { cm?: EditorView }).cm;
        cm?.dispatch({ effects: forceUpdateEffect.of(null) });
      }
    });
  }

  /**
   * Re-render any open capture sidebar views. Used after settings that affect
   * the timeline's display (e.g. sort order) change, so the new value applies
   * immediately instead of waiting for the next natural refresh.
   */
  refreshCaptureViews(timestampChanged = false): void {
    for (const leaf of this.captureLeaves()) {
      if (leaf.view instanceof JournalCaptureView) {
        if (timestampChanged) leaf.view.refreshTimestampSettingsNow();
        else void leaf.view.fullRebuild();
      }
    }
  }

  /**
   * Re-seed the tag-chip selection on every open capture view from the
   * current `defaultTags` setting — used when the default-tag setting changes
   * so the chips update immediately without a full timeline rebuild.
   */
  refreshDefaultTagsOnCaptureViews(): void {
    for (const leaf of this.captureLeaves()) {
      if (leaf.view instanceof JournalCaptureView) {
        leaf.view.resetSelectedTags();
      }
    }
  }
}

// ── Settings tab ────────────────────────────────────────────────────────────

class JournalPartnerSettingTab extends PluginSettingTab {
  plugin: JournalPartnerPlugin;

  /** Container for the preset-tag input rows in the settings tab. */
  private presetTagListEl!: HTMLElement;
  /** Container for the default-tag toggle rows in the settings tab. */
  private defaultTagListEl!: HTMLElement;
  /** Container for the habit config rows in the settings tab. */
  private habitListEl!: HTMLElement;
  /** Open habit icon popup, plus its document-level dismiss listeners. */
  private habitIconPopupEl: HTMLElement | null = null;
  private habitIconPopupCleanup: (() => void) | null = null;
  /** Debounce timer for the habit name input. */
  private habitSaveTimer: number | null = null;

  /** Disclosure state survives settings redraws, including temporarily hidden sections. */
  private settingsDetailsOpen = new Map<string, boolean>();

  private createSettingsDetails(parent: HTMLElement, key: string, title: string): HTMLDetailsElement {
    const details = parent.createEl('details', { cls: 'jp-settings-details' });
    details.dataset.jpSettingsKey = key;
    details.open = this.settingsDetailsOpen.get(key) ?? false;
    details.createEl('summary', { text: title });
    details.addEventListener('toggle', () => {
      this.settingsDetailsOpen.set(key, details.open);
    });
    return details;
  }

  constructor(app: App, plugin: JournalPartnerPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /** Collect all vault folder paths, sorted and deduplicated. */
  private getFolderPaths(): string[] {
    const folders = this.app.vault
      .getAllFolders()
      .filter((file): file is TFolder => file instanceof TFolder);
    const folderPaths = folders.map((folder) => (folder.path === '' ? '/' : folder.path));
    if (!folderPaths.includes('/')) {
      folderPaths.unshift('/');
    }
    return Array.from(new Set(folderPaths)).sort();
  }

  /** X sync options — only rendered while the master switch is on. */
  private displayTwitterSettings(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName(t('settings.twitterHandle'))
      .setDesc(t('settings.twitterHandleDesc'))
      .addText(text => text
        .setPlaceholder('Username')
        .setValue(this.plugin.settings.twitterHandle)
        .onChange(async value => {
          this.plugin.settings.twitterHandle = value.trim().replace(/^@/, '');
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.twitterSyncDays'))
      .setDesc(t('settings.twitterSyncDaysDesc'))
      .addSlider(slider => slider
        .setLimits(SYNC_DAYS_MIN, SYNC_DAYS_MAX, 1)
        .setValue(this.plugin.settings.twitterSyncDays)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.twitterSyncDays = clampSyncDays(value);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.twitterIncludeQuotes'))
      .setDesc(t('settings.twitterIncludeQuotesDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.twitterIncludeQuotes)
        .onChange(async value => {
          this.plugin.settings.twitterIncludeQuotes = value;
          await this.plugin.saveSettings();
        }));

  }

  /** WeRead quote options — only rendered while the quote button is enabled. */
  private displayQuoteSettings(containerEl: HTMLElement): void {
    let quoteKeyInputEl: HTMLInputElement | null = null;
    new Setting(containerEl)
      .setName(t('settings.quoteApiKey'))
      .setDesc(t('settings.quoteApiKeyDesc'))
      .addText(text => {
        text.inputEl.type = 'password';
        quoteKeyInputEl = text.inputEl;
        text
          .setPlaceholder('wrk-…')
          .setValue(this.plugin.settings.wereadApiKey)
          .onChange(async value => {
            this.plugin.settings.wereadApiKey = value.trim();
            await this.plugin.saveSettings();
          });
        return text;
      })
      .addExtraButton(button => {
        let isPassword = true;
        button.setIcon('eye')
          .setTooltip(t('settings.quoteApiKeyShowHide'))
          .onClick(() => {
            isPassword = !isPassword;
            if (quoteKeyInputEl) {
              quoteKeyInputEl.type = isPassword ? 'password' : 'text';
            }
            button.setIcon(isPassword ? 'eye' : 'eye-off');
          });
        return button;
      });

    new Setting(containerEl)
      .setName(t('settings.quoteTag'))
      .setDesc(t('settings.quoteTagDesc'))
      .addText(text =>
        text
          .setPlaceholder('#log/reading')
          .setValue(this.plugin.settings.quoteTag)
          .onChange(async value => {
            this.plugin.settings.quoteTag = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    const advanced = this.createSettingsDetails(containerEl, 'quote-advanced', t('settings.advanced'));

    new Setting(advanced)
      .setName(t('settings.quoteBoostPopular'))
      .setDesc(t('settings.quoteBoostPopularDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.quoteBoostPopular)
          .onChange(async value => {
            this.plugin.settings.quoteBoostPopular = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(advanced)
      .setName(t('settings.quotePopularWeight'))
      .setDesc(t('settings.quotePopularWeightDesc'))
      .addSlider(slider =>
        slider
          .setLimits(0, 10, 1)
          .setValue(this.plugin.settings.quotePopularWeight)
          .setDynamicTooltip()
          .onChange(async value => {
            this.plugin.settings.quotePopularWeight = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(advanced)
      .setName(t('settings.quoteMinBookHighlights'))
      .setDesc(t('settings.quoteMinBookHighlightsDesc'))
      .addSlider(slider =>
        slider
          .setLimits(0, 50, 1)
          .setValue(this.plugin.settings.quoteMinBookHighlights)
          .setDynamicTooltip()
          .onChange(async value => {
            this.plugin.settings.quoteMinBookHighlights = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(advanced)
      .setName(t('settings.quoteSameBookReroll'))
      .setDesc(t('settings.quoteSameBookRerollDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.quoteSameBookReroll)
          .onChange(async value => {
            this.plugin.settings.quoteSameBookReroll = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(advanced)
      .setName(t('settings.quoteTemplate'))
      .setDesc(t('settings.quoteTemplateDesc'))
      .addText(text =>
        text
          .setValue(this.plugin.settings.quoteTemplate)
          .onChange(async value => {
            this.plugin.settings.quoteTemplate = value;
            await this.plugin.saveSettings();
          }),
      )
      .addExtraButton(button => {
        button.setIcon('trash')
          .setTooltip(t('settings.quoteClearCache'))
          .onClick(() => {
            void (async () => {
              clearQuoteMemo();
              const dir = this.plugin.manifest.dir;
              if (dir) {
                try {
                  const cachePath = `${dir}/cache`;
                  if (await this.app.vault.adapter.exists(cachePath)) {
                    await this.app.vault.adapter.rmdir(cachePath, true);
                  }
                } catch (err) {
                  console.error('[Journal Partner] clearing quote cache failed', err);
                }
              }
              new Notice(t('settings.quoteCacheCleared'));
            })();
          });
        return button;
      });
  }

  /**
   * Render one timestamp color setting row with two pickers — light theme
   * (left) and dark theme (right) — plus a reset button that restores both
   * to their defaults.
   */
  private addColorSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    lightKey: 'timestampColor' | 'timestampBgColor',
    darkKey: 'timestampColorDark' | 'timestampBgColorDark',
    lightDefault: string,
    darkDefault: string,
  ): void {
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addColorPicker(cp =>
        cp
          .setValue(this.plugin.settings[lightKey])
          .onChange(async value => {
            this.plugin.settings[lightKey] = value;
            await this.plugin.saveSettings();
          }),
      )
      .addColorPicker(cp =>
        cp
          .setValue(this.plugin.settings[darkKey])
          .onChange(async value => {
            this.plugin.settings[darkKey] = value;
            await this.plugin.saveSettings();
          }),
      )
      .addExtraButton(btn =>
        btn
          .setIcon('rotate-ccw')
          .setTooltip(t('settings.resetDefault'))
          .onClick(async () => {
            this.plugin.settings[lightKey] = lightDefault;
            this.plugin.settings[darkKey] = darkDefault;
            await this.plugin.saveSettings();
            // Re-render so the color pickers reflect the reset values.
            this.display();
          }),
      );
  }

  /**
   * Best-effort synchronous read of Obsidian's configured attachment folder,
   * for the settings placeholder so users see the real fallback (not a
   * hard-coded "Attachments") when they leave the field blank.
   *
   * `app.getConfig('attachmentFolderPath')` returns undefined on some Obsidian
   * versions, so we read the in-memory vault config object directly — it's a
   * plain property access, cheap and safe to call during settings render.
   * Special values: `.` = same folder as the note, `/` or empty = vault root.
   */
  private attachmentFolderLabel(): string {
    type VaultConfig = { config?: { attachmentFolderPath?: string } };
    const folder = (this.app.vault as unknown as VaultConfig).config?.attachmentFolderPath;
    if (!folder || folder === '/' || folder === '') return t('settings.vaultRoot');
    if (folder === '.') return t('settings.sameFolder');
    return folder;
  }

  /**
   * A folder-picker setting row shared by the recording and image folders: a
   * text field (placeholder = Obsidian's real attachment folder) plus a 📁
   * button that opens the fuzzy folder-suggest modal. `key` selects which
   * settings field to read/write.
   */
  private addFolderSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    key: 'recordingFolder' | 'imageFolder',
  ): void {
    let textComp: TextComponent | null = null;
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addText(text => {
        textComp = text;
        text
          .setPlaceholder(this.attachmentFolderLabel())
          .setValue(this.plugin.settings[key])
          .onChange(async value => {
            this.plugin.settings[key] = value.trim();
            await this.plugin.saveSettings();
          });
      })
      .addButton(btn => {
        btn
          .setButtonText('📁')
          .setTooltip(t('settings.pickFolder'))
          .onClick(() => {
            const modal = this.createFolderSuggestModal((path: string) => {
              this.plugin.settings[key] = path;
              void this.plugin.saveSettings();
              textComp?.setValue(path);
            });
            modal.open();
          });
      });
  }

  /** Creates a FuzzySuggestModal pre-populated with vault folder paths. */
  private createFolderSuggestModal(onSelect: (value: string) => void): FolderSuggestModal {
    const folders = this.getFolderPaths();
    return new FolderSuggestModal(this.app, folders, onSelect);
  }

  /**
   * Render one text row per preset tag: an input bound to
   * `settings.presetTags[i]` plus a delete button. Rows are rebuilt whenever
   * the list length changes (add / delete). A blank row is kept while the
   * user types; empty entries are pruned on save.
   */
  /**
   * Rebuild the habit config rows. Each habit is one block: name + icon +
   * optional frontmatter mirror. Rows are rebuilt (not patched) after add or
   * delete so indices in the onChange closures stay correct.
   */
  private renderHabitRows(): void {
    this.habitListEl.empty();
    const habits = this.plugin.settings.habits;

    if (habits.length === 0) {
      this.habitListEl.createDiv({ cls: 'jp-capture-empty', text: t('settings.habitsEmpty') });
      return;
    }

    habits.forEach((habit, index) => {
      // Everything for one habit lives on a single line:
      //   [icon ▾] [name] [frontmatter property] [delete]
      // The property input only exists while the mirror switch is on.
      const row = this.habitListEl.createDiv({ cls: 'jp-settings-habit-row' });
      const head = row.createDiv({ cls: 'jp-settings-habit-head' });

      const iconBtn = head.createEl('button', {
        cls: 'jp-habit-icon-picker',
        attr: { 'aria-label': t('settings.habitIcon'), title: t('settings.habitIconPick') },
      });
      const iconGlyph = iconBtn.createSpan({ cls: 'jp-habit-icon-picker-glyph' });
      setIcon(iconGlyph, habit.icon || HABIT_ICON_CHOICES[0]);
      const caret = iconBtn.createSpan({ cls: 'jp-habit-icon-picker-caret' });
      setIcon(caret, 'chevron-down');
      iconBtn.addEventListener('click', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        this.openHabitIconPicker(iconBtn, habit);
      });

      const nameInput = head.createEl('input', {
        cls: 'jp-habit-name-input',
        attr: {
          type: 'text',
          'aria-label': t('settings.habitLabel'),
          placeholder: t('settings.habitLabelPlaceholder'),
        },
      });
      nameInput.value = habit.label;
      nameInput.addEventListener('input', () => {
        habit.label = nameInput.value.trim();
        this.queueHabitSave();
      });

      if (this.plugin.settings.habitMirrorFrontmatter) {
        const fieldInput = head.createEl('input', {
          cls: 'jp-habit-field-input',
          attr: {
            type: 'text',
            'aria-label': t('settings.habitField'),
            placeholder: t('settings.habitFieldPlaceholder'),
          },
        });
        fieldInput.value = habit.field;
        fieldInput.addEventListener('input', () => {
          habit.field = fieldInput.value.trim();
          this.queueHabitSave();
        });
      }

      const tagInput = head.createEl('input', {
        cls: 'jp-habit-tag-input',
        attr: {
          type: 'text',
          'aria-label': t('settings.habitTag'),
          placeholder: t('settings.habitTagPlaceholder'),
        },
      });
      tagInput.value = habit.tag ?? '';
      tagInput.addEventListener('input', () => {
        habit.tag = tagInput.value.trim();
        this.queueHabitSave();
      });

      const del = head.createEl('button', {
        cls: 'jp-habit-delete',
        attr: { 'aria-label': t('settings.habitDelete'), title: t('settings.habitDelete') },
      });
      setIcon(del, 'trash');
      del.addEventListener('click', evt => {
        evt.preventDefault();
        habits.splice(index, 1);
        this.closeHabitIconPicker();
        void this.plugin.saveSettings().then(() => this.renderHabitRows());
      });
    });
  }

  /**
   * Icon popup for one habit. Rendered icons in a grid — the reason this is a
   * custom popup rather than a `DropdownComponent` is that `<option>` elements
   * cannot contain SVG.
   */
  private openHabitIconPicker(anchor: HTMLElement, habit: HabitConfig): void {
    this.closeHabitIconPicker();
    const doc = anchor.ownerDocument;
    const popup = doc.body.createDiv({ cls: 'jp-habit-icon-popup' });
    this.habitIconPopupEl = popup;

    for (const icon of HABIT_ICON_CHOICES) {
      const choice = popup.createEl('button', {
        cls: icon === habit.icon ? 'jp-habit-icon-choice is-active' : 'jp-habit-icon-choice',
        attr: { 'aria-label': icon, title: icon },
      });
      setIcon(choice, icon);
      choice.addEventListener('click', evt => {
        evt.preventDefault();
        habit.icon = icon;
        this.closeHabitIconPicker();
        void this.plugin.saveSettings().then(() => this.renderHabitRows());
      });
    }

    const rect = anchor.getBoundingClientRect();
    popup.setCssProps({
      position: 'fixed',
      left: `${Math.round(rect.left)}px`,
      top: `${Math.round(rect.bottom + 4)}px`,
    });

    // Dismiss on outside click / Escape. Registered on the anchor's own
    // document so it also works in a popout window.
    const onDown = (evt: MouseEvent) => {
      if (!popup.contains(evt.target as Node)) this.closeHabitIconPicker();
    };
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') this.closeHabitIconPicker();
    };
    this.habitIconPopupCleanup = () => {
      doc.removeEventListener('mousedown', onDown);
      doc.removeEventListener('keydown', onKey);
    };
    window.setTimeout(() => {
      doc.addEventListener('mousedown', onDown);
      doc.addEventListener('keydown', onKey);
    }, 0);
  }

  /** Tear down the icon popup and its listeners (safe to call when closed). */
  private closeHabitIconPicker(): void {
    this.habitIconPopupCleanup?.();
    this.habitIconPopupCleanup = null;
    this.habitIconPopupEl?.remove();
    this.habitIconPopupEl = null;
  }

  /** Leaving the tab must not leave a floating icon grid behind. */
  hide(): void {
    this.closeHabitIconPicker();
    if (this.habitSaveTimer !== null) {
      window.clearTimeout(this.habitSaveTimer);
      this.habitSaveTimer = null;
      void this.plugin.saveSettings();
    }
    super.hide();
  }

  /** Debounced save for per-keystroke edits (the name input). */
  private queueHabitSave(): void {
    if (this.habitSaveTimer !== null) window.clearTimeout(this.habitSaveTimer);
    this.habitSaveTimer = window.setTimeout(() => {
      this.habitSaveTimer = null;
      void this.plugin.saveSettings();
    }, 300);
  }

  private renderPresetTagInputs(): void {
    this.presetTagListEl.empty();
    const tags = this.plugin.settings.presetTags;

    // Keep exactly one trailing blank row (the open input the user can type
    // into). "添加标签" pushes a new empty row; if a run of blanks has
    // accumulated (e.g. adding twice without typing), collapse it to one so
    // the list doesn't grow with invisible rows.
    while (tags.length > 1 && tags[tags.length - 1].trim().length === 0 && tags[tags.length - 2].trim().length === 0) {
      tags.pop();
    }
    if (tags.length === 0) tags.push('');

    tags.forEach((tag, index) => {
      const row = this.presetTagListEl.createDiv({ cls: 'jp-settings-tag-row' });

      new Setting(row)
        .addText(text =>
          text
            .setPlaceholder('#log/fitness')
            .setValue(tag)
            .onChange(async value => {
              // Read the stored value rather than the closure's `tag`: rows
              // are only rebuilt when the list length changes, so the closure
              // may hold an older token.
              const previous = this.plugin.settings.presetTags[index] ?? '';
              const next = value.trim();
              this.plugin.settings.presetTags[index] = next;
              // A default tag follows its preset. Without this the old token
              // stays in `defaultTags` as a hidden leftover the settings tab
              // cannot show or switch off, yet the capture input keeps
              // re-seeding it.
              const defaultsChanged = renameDefaultTag(this.plugin.settings.defaultTags, previous, next);
              await this.plugin.saveSettings();
              // The chip list reads `presetTags` live, so redraw it on every
              // edit; only re-seed open capture views when the default
              // selection itself moved, so typing doesn't disturb a draft.
              this.renderDefaultTagToggles();
              if (defaultsChanged) this.plugin.refreshDefaultTagsOnCaptureViews();
            }),
        )
        .addExtraButton(btn =>
          btn
            .setIcon('trash')
            .setTooltip(t('settings.deleteTagTooltip'))
            .onClick(() => {
              const removedTag = toTagToken(this.plugin.settings.presetTags[index] ?? '');
              this.plugin.settings.presetTags.splice(index, 1);
              if (this.plugin.settings.presetTags.length === 0) {
                this.plugin.settings.presetTags.push('');
              }
              // Keep defaultTags in sync — a deleted preset tag can no
              // longer be a default, so drop it from the selection too.
              removeDefaultTag(this.plugin.settings.defaultTags, removedTag);
              void this.plugin.saveSettings().then(() => {
                this.renderPresetTagInputs();
                this.renderDefaultTagToggles();
                this.plugin.refreshDefaultTagsOnCaptureViews();
              });
            }),
        );
    });
  }

  /**
   * Render the default-tag selector as a clickable tag-group: every preset
   * tag is a chip; clicking toggles it in/out of `settings.defaultTags`.
   * Selected chips are highlighted — reads like a multi-select of tags
   * instead of a row of toggles.
   *
   * Defaults whose preset tag is gone (renamed or deleted before the sync
   * above existed) are rendered too, as warning chips: they are still applied
   * to every entry, so the user must be able to see and remove them.
   */
  private renderDefaultTagToggles(): void {
    this.defaultTagListEl.empty();

    const presetTags = (this.plugin.settings.presetTags ?? [])
      .map(t => t.trim())
      .filter(t => t.length > 0);

    const defaults = new Set(
      (this.plugin.settings.defaultTags ?? []).map(toTagToken).filter(Boolean),
    );

    if (presetTags.length === 0) {
      this.defaultTagListEl.createDiv({
        cls: 'jp-settings-empty-hint',
        text: t('settings.noPresetTags'),
      });
    }

    for (const rawTag of presetTags) {
      const tag = toTagToken(rawTag);
      const isSelected = defaults.has(tag);
      const chip = this.defaultTagListEl.createDiv({
        cls: 'jp-settings-tag-chip' + (isSelected ? ' is-selected' : ''),
      });
      chip.createSpan({ cls: 'jp-settings-tag-chip-text', text: tag });
      // Small check icon on selected chips for extra affordance.
      if (isSelected) {
        const check = chip.createSpan({ cls: 'jp-settings-tag-chip-check' });
        setIcon(check, 'check');
      }
      // Toggle the tag in/out of defaultTags. saveSettings is async; the
      // re-render + capture-view refresh happen after it resolves.
      chip.addEventListener('click', () => {
        const list = this.plugin.settings.defaultTags ?? [];
        const idx = list.findIndex(raw => toTagToken(raw) === tag);
        if (idx === -1) {
          list.push(tag);
        } else {
          list.splice(idx, 1);
        }
        this.plugin.settings.defaultTags = list;
        void this.plugin.saveSettings().then(() => {
          this.renderDefaultTagToggles();
          this.plugin.refreshDefaultTagsOnCaptureViews();
        });
      });
    }

    // Leftover defaults with no preset tag behind them — click to drop them.
    for (const tag of findOrphanDefaultTags(presetTags, this.plugin.settings.defaultTags ?? [])) {
      const chip = this.defaultTagListEl.createDiv({
        cls: 'jp-settings-tag-chip is-selected is-orphan',
        attr: { title: t('settings.defaultTagOrphanTooltip') },
      });
      chip.createSpan({ cls: 'jp-settings-tag-chip-text', text: tag });
      const warn = chip.createSpan({ cls: 'jp-settings-tag-chip-check' });
      setIcon(warn, 'alert-triangle');
      chip.addEventListener('click', () => {
        removeDefaultTag(this.plugin.settings.defaultTags, tag);
        void this.plugin.saveSettings().then(() => {
          this.renderDefaultTagToggles();
          this.plugin.refreshDefaultTagsOnCaptureViews();
        });
      });
    }
  }

  display() {
    const { containerEl } = this;
    // Capture synchronously as native toggle events may still be queued.
    containerEl.querySelectorAll<HTMLDetailsElement>('details[data-jp-settings-key]').forEach(details => {
      this.settingsDetailsOpen.set(details.dataset.jpSettingsKey, details.open);
    });
    containerEl.empty();

    // Keep language first so users can find it regardless of the active locale.
    new Setting(containerEl)
      .setName(t('settings.language'))
      .setDesc(t('settings.languageDesc'))
      .addDropdown(dd => {
        dd.addOption('system', t('settings.languageSystem'));
        dd.addOption('en', 'English');
        dd.addOption('zh', '中文');
        dd.setValue(this.plugin.settings.language);
        dd.onChange(async value => {
          if (value !== 'system' && value !== 'en' && value !== 'zh') return;
          this.plugin.settings.language = value;
          setLanguage(value);
          await this.plugin.saveSettings();
          this.display();
          this.plugin.refreshCaptureViews();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.timelineTheme'))
      .addDropdown(dropdown => dropdown
        .addOption('bubble', t('settings.timelineThemeBubble'))
        .addOption('card', t('settings.timelineThemeCard'))
        .setValue(this.plugin.settings.timelineTheme)
        .onChange(async value => {
          if (value !== 'bubble' && value !== 'card') return;
          this.plugin.settings.timelineTheme = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.hideMobileNavbar'))
      .setDesc(t('settings.hideMobileNavbarDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.hideMobileNavbar)
        .onChange(async hidden => {
          this.plugin.settings.hideMobileNavbar = hidden;
          await this.plugin.saveSettings();
        }));

    // ── Timestamp Settings ────────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.timestamp')).setHeading();

    new Setting(containerEl)
      .setName(t('settings.targetHeading'))
      .setDesc(t('settings.targetHeadingDesc'))
      .addText(text =>
        text
          .setPlaceholder('Journal')
          .setValue(this.plugin.settings.targetHeading)
          .onChange(async value => {
            this.plugin.settings.targetHeading = value.trim() || 'Journal';
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settings.headingLevel'))
      .setDesc(t('settings.headingLevelDesc'))
      .addDropdown(dd => {
        for (let i = 1; i <= 6; i++) {
          dd.addOption(String(i), `H${i}  ${'#'.repeat(i)}`);
        }
        dd.setValue(String(this.plugin.settings.headingLevel));
        dd.onChange(async value => {
          this.plugin.settings.headingLevel = parseInt(value);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.readonly'))
      .setDesc(t('settings.readonlyDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.readonlyTimestamps)
          .onChange(async value => {
            this.plugin.settings.readonlyTimestamps = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settings.autoTimestamp'))
      .setDesc(t('settings.autoTimestampDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.autoTimestamp)
          .onChange(async value => {
            this.plugin.settings.autoTimestamp = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settings.sortOrder'))
      .setDesc(t('settings.sortOrderDesc'))
      .addDropdown(dropdown =>
        dropdown
          .addOption('desc', t('settings.sortDesc'))
          .addOption('asc', t('settings.sortAsc'))
          .setValue(this.plugin.settings.sortOrder)
          .onChange(async (value: string) => {
            this.plugin.settings.sortOrder = value as 'asc' | 'desc';
            await this.plugin.saveSettings();
            this.plugin.refreshCaptureViews();
          }),
      );

    // Save complete formats explicitly; partial edits must never change how
    // existing journal entries are recognised.
    let formatDraft = this.plugin.settings.timestampFormat;
    const presets = ['HH:mm', 'HH:mm:ss', 'HH时mm分ss秒', 'hh:mm A'];
    let formatInput: TextComponent;
    let formatDropdown: DropdownComponent;
    let formatSave: ButtonComponent;
    let previewStamp: HTMLElement;
    let formatError: HTMLElement;
    const updateFormatPreview = () => {
      try {
        validateTimestampFormat(formatDraft);
        previewStamp?.setText(generateTimestamp(formatDraft));
        formatError?.setText('');
        formatSave?.setDisabled(false);
      } catch (error) {
        previewStamp?.setText('—');
        formatError?.setText(t('settings.timeFormatInvalid', { msg: error instanceof Error ? error.message : '' }));
        formatSave?.setDisabled(true);
      }
    };
    const saveFormat = async () => {
      const previous = this.plugin.settings.timestampFormat;
      const history = this.plugin.settings.timestampFormatHistory;
      try {
        validateTimestampFormat(formatDraft);
        formatSave.setDisabled(true);
        this.plugin.settings.timestampFormatHistory = [...new Set([...getTimestampFormats(this.plugin.settings), previous])];
        this.plugin.settings.timestampFormat = formatDraft;
        await this.plugin.saveSettings();
        this.plugin.refreshCaptureViews(true);
      } catch (error) {
        this.plugin.settings.timestampFormat = previous;
        this.plugin.settings.timestampFormatHistory = history;
        new Notice(t('notice.saveFailed', { msg: error instanceof Error ? error.message : '' }));
      } finally { updateFormatPreview(); }
    };
    new Setting(containerEl)
      .setName(t('settings.timeFormat'))
      .setDesc(t('settings.timeFormatDesc'))
      .addDropdown(dropdown => {
        formatDropdown = dropdown;
        for (const format of presets) dropdown.addOption(format, format);
        dropdown.addOption('__custom__', t('settings.timeFormatCustom'));
        dropdown.setValue(presets.includes(formatDraft) ? formatDraft : '__custom__');
        dropdown.onChange(value => {
          if (value !== '__custom__') { formatDraft = value; formatInput.setValue(value); }
          else formatInput.inputEl.focus();
          updateFormatPreview();
        });
      })
      .addText(text => {
        formatInput = text;
        text.setPlaceholder(presets[1]).setValue(formatDraft).onChange(value => {
          formatDraft = value;
          formatDropdown.setValue(presets.includes(value) ? value : '__custom__');
          updateFormatPreview();
        });
      })
      .addButton(button => {
        formatSave = button;
        button.setButtonText(t('common.save')).onClick(() => { void saveFormat(); });
      });
    const previewEl = containerEl.createDiv({ cls: 'jp-settings-preview' });
    previewEl.createSpan({ cls: 'jp-settings-preview-label', text: t('settings.preview') });
    previewStamp = previewEl.createSpan({ cls: 'jp-timestamp' });
    previewEl.createSpan({ text: t('settings.previewSample') });
    formatError = containerEl.createDiv({ cls: 'setting-item-description', attr: { role: 'status', 'aria-live': 'polite' } });
    updateFormatPreview();

    const timestampAdvanced = this.createSettingsDetails(containerEl, 'timestamp-advanced', t('settings.advanced'));
    new Setting(timestampAdvanced)
      .setName(t('settings.pattern'))
      .setDesc(t('settings.patternDesc'))
      .addText(text =>
        text
          .setPlaceholder('\\d{2}:\\d{2}')
          .setValue(this.plugin.settings.timestampPattern)
          .onChange(async value => {
            try {
              new RegExp(value);
              this.plugin.settings.timestampPattern = value;
              await this.plugin.saveSettings();
            } catch {
              new Notice(t('notice.invalidRegex'));
            }
          }),
      );

    // ── Tag Settings ──────────────────────────────────────────────────────
    const tagsContainer = this.createSettingsDetails(containerEl, 'tags', t('settings.heading.tags'));

    new Setting(tagsContainer)
      .setName(t('settings.presetTags'))
      .setDesc(t('settings.presetTagsDesc'))
      .addButton(btn =>
        btn
          .setButtonText(t('settings.addTag'))
          .setTooltip(t('settings.addTagTooltip'))
          .onClick(() => {
            this.plugin.settings.presetTags.push('');
            this.renderPresetTagInputs();
            this.renderDefaultTagToggles();
          }),
      );

    this.presetTagListEl = tagsContainer.createDiv({ cls: 'jp-settings-tag-list' });
    this.renderPresetTagInputs();

    new Setting(tagsContainer)
      .setName(t('settings.defaultTags'))
      .setDesc(t('settings.defaultTagsDesc'));
    this.defaultTagListEl = tagsContainer.createDiv({ cls: 'jp-settings-tag-select' });
    this.renderDefaultTagToggles();

    new Setting(tagsContainer)
      .setName(t('settings.maxDiaryTags'))
      .setDesc(t('settings.maxDiaryTagsDesc'))
      .addSlider(slider =>
        slider
          .setLimits(0, 50, 1)
          .setValue(this.plugin.settings.maxDiaryTags ?? 15)
          .setDynamicTooltip()
          .onChange(async value => {
            this.plugin.settings.maxDiaryTags = value;
            await this.plugin.saveSettings();
          }),
      );

    // ── Color Settings ───────────────────────────────────────────────────
    const colorsContainer = this.createSettingsDetails(containerEl, 'colors', t('settings.heading.colors'));

    this.addColorSetting(
      colorsContainer,
      t('settings.textColor'),
      t('settings.textColorDesc'),
      'timestampColor',
      'timestampColorDark',
      DEFAULT_SETTINGS.timestampColor,
      DEFAULT_SETTINGS.timestampColorDark,
    );
    this.addColorSetting(
      colorsContainer,
      t('settings.bgColor'),
      t('settings.bgColorDesc'),
      'timestampBgColor',
      'timestampBgColorDark',
      DEFAULT_SETTINGS.timestampBgColor,
      DEFAULT_SETTINGS.timestampBgColorDark,
    );

    // ── Speech-to-text ────────────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.stt')).setHeading();

    this.addFolderSetting(
      containerEl,
      t('settings.recordingFolder'),
      t('settings.recordingFolderDesc'),
      'recordingFolder',
    );

    new Setting(containerEl)
      .setName(t('settings.sttEnabled'))
      .setDesc(t('settings.sttEnabledDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.sttEnabled)
          .onChange(async value => {
            this.plugin.settings.sttEnabled = value;
            await this.plugin.saveSettings();
            this.display();
          }),
      );

    if (this.plugin.settings.sttEnabled) {
      // Usage guide — explains how STT works here and lists mainstream / free models.
      const guideDetails = this.createSettingsDetails(containerEl, 'stt-guide', t('settings.sttGuideTitle'));
      const guide = guideDetails.createDiv({ cls: 'jp-stt-guide' });
      guide.createEl('p', {
        text: t('settings.sttGuide'),
      });
      guide.createEl('p', {
        text: t('settings.sttGuideRealtime'),
      });
      const table = guide.createEl('table', { cls: 'jp-stt-guide-table' });
      const thead = table.createEl('thead');
      const headRow = thead.createEl('tr');
      for (const h of [t('settings.sttProvider'), t('settings.sttEndpointCol'), t('settings.sttModelCol'), t('settings.sttCost'), t('settings.sttNote')]) {
        headRow.createEl('th', { text: h });
      }
      const tbody = table.createEl('tbody');
      // [服务商, 官网, 转写地址, 模型, 费用, 说明]
      const rows: [string, string, string, string, string, string][] = [
        [t('settings.sttProviderSiliconFlow'), 'https://siliconflow.cn', 'https://api.siliconflow.cn/v1/audio/transcriptions', 'FunAudioLLM/SenseVoiceSmall', t('settings.sttFree'), t('settings.sttCNRecommended')],
        [t('settings.sttProviderGroq'), 'https://console.groq.com', 'https://api.groq.com/openai/v1/audio/transcriptions', 'whisper-large-v3', t('settings.sttHasFreeQuota'), t('settings.sttFast')],
        [t('settings.sttProviderOpenAI'), 'https://platform.openai.com', 'https://api.openai.com/v1/audio/transcriptions', 'whisper-1', t('settings.sttPaid'), t('settings.sttOfficial')],
        [t('settings.sttProviderBailian'), 'https://bailian.console.aliyun.com', '需用 DashScope 兼容端点', 'paraformer-v2', t('settings.sttHasFreeQuota'), t('settings.sttGoodCN')],
        [t('settings.sttProviderSelfHosted'), 'https://github.com/ahmetoner/whisper-asr-webservice', 'http://你的服务器:9000/v1/audio/transcriptions', 'whisper-1 / small / medium', t('settings.sttFree'), t('settings.sttSelfHosted')],
      ];
      for (const r of rows) {
        const [name, nameUrl, endpoint, model, cost, note] = r;
        const tr = tbody.createEl('tr');
        const nameTd = tr.createEl('td');
        const nameA = nameTd.createEl('a', { text: name });
        nameA.href = nameUrl;
        nameA.target = '_blank';
        nameA.rel = 'noopener';
        const epTd = tr.createEl('td');
        const epA = epTd.createEl('a', { text: endpoint });
        epA.href = endpoint.startsWith('http') ? endpoint : nameUrl;
        epA.target = '_blank';
        epA.rel = 'noopener';
        tr.createEl('td', { text: model });
        tr.createEl('td', { text: cost });
        tr.createEl('td', { text: note });
      }
      const hintP = guide.createEl('p', { cls: 'jp-stt-guide-hint' });
      hintP.appendText(t('settings.sttHint'));
      const hintA = hintP.createEl('a', { text: t('settings.sttPricing') });
      hintA.href = 'https://siliconflow.cn/pricing';
      hintA.target = '_blank';
      hintA.rel = 'noopener';
      hintP.appendText('。');

      let apiKeyInputEl: HTMLInputElement | null = null;
      new Setting(containerEl)
        .setName(t('settings.sttEndpoint'))
        .setDesc(t('settings.sttEndpointDesc'))
        .addText(text =>
          text
            .setPlaceholder('https://api.openai.com/v1/audio/transcriptions')
            .setValue(this.plugin.settings.sttEndpoint)
            .onChange(async value => {
              this.plugin.settings.sttEndpoint = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('settings.sttApiKey'))
        .setDesc(t('settings.sttApiKeyDesc'))
        .addText(text => {
          text.inputEl.type = 'password';
          apiKeyInputEl = text.inputEl;
          text
            .setPlaceholder('sk-…')
            .setValue(this.plugin.settings.sttApiKey)
            .onChange(async value => {
              this.plugin.settings.sttApiKey = value.trim();
              await this.plugin.saveSettings();
            });
          return text;
        })
        .addExtraButton((button: ExtraButtonComponent) => {
          let isPassword = true;
          button.setIcon('eye')
            .setTooltip(t('settings.sttApiKeyShowHide'))
            .onClick(() => {
              isPassword = !isPassword;
              if (apiKeyInputEl) {
                apiKeyInputEl.type = isPassword ? 'password' : 'text';
              }
              button.setIcon(isPassword ? 'eye' : 'eye-off');
            });
          return button;
        });

      new Setting(containerEl)
        .setName(t('settings.sttModel'))
        .setDesc(t('settings.sttModelDesc'))
        .addText(text =>
          text
            .setPlaceholder('whisper-1')
            .setValue(this.plugin.settings.sttModel)
            .onChange(async value => {
              this.plugin.settings.sttModel = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('settings.sttLanguage'))
        .setDesc(t('settings.sttLanguageDesc'))
        .addText(text =>
          text
            .setPlaceholder('zh')
            .setValue(this.plugin.settings.sttLanguage)
            .onChange(async value => {
              this.plugin.settings.sttLanguage = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('settings.sttRealtime'))
        .setDesc(t('settings.sttRealtimeDesc'))
        .addToggle(toggle =>
          toggle
            .setValue(this.plugin.settings.sttRealtime)
            .onChange(async value => {
              this.plugin.settings.sttRealtime = value;
              await this.plugin.saveSettings();
            }),
        );
    }

    // ── Random highlight (WeRead) ─────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.quote')).setHeading();

    containerEl.createEl('p', { cls: 'jp-stt-guide', text: t('settings.quoteDesc') });

    new Setting(containerEl)
      .setName(t('settings.quoteEnabled'))
      .setDesc(t('settings.quoteEnabledDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.quoteEnabled)
          .onChange(async value => {
            this.plugin.settings.quoteEnabled = value;
            await this.plugin.saveSettings();
            // Show / hide the rest of this section.
            this.display();
          }),
      );

    if (this.plugin.settings.quoteEnabled) this.displayQuoteSettings(containerEl);

    // ── X (Twitter) sync ──────────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.twitter')).setHeading();

    containerEl.createEl('p', { cls: 'jp-stt-guide', text: t('settings.twitterDesc') });

    new Setting(containerEl)
      .setName(t('settings.twitterEnabled'))
      .setDesc(t('settings.twitterEnabledDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.twitterEnabled)
        .onChange(async value => {
          this.plugin.settings.twitterEnabled = value;
          await this.plugin.saveSettings();
          // Show / hide the rest of this section.
          this.display();
        }));

    if (this.plugin.settings.twitterEnabled) this.displayTwitterSettings(containerEl);

    // ── Today's planning tasks ────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.todos')).setHeading();

    new Setting(containerEl)
      .setName(t('settings.todoEnabled'))
      .setDesc(t('settings.todoEnabledDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.todoEnabled)
        .onChange(async value => {
          this.plugin.settings.todoEnabled = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.todoStartHeading'))
      .setDesc(t('settings.todoStartHeadingDesc'))
      .addText(text => text
        .setPlaceholder('## Planning')
        .setValue(this.plugin.settings.todoStartHeading)
        .onChange(async value => {
          this.plugin.settings.todoStartHeading = value.trim() || DEFAULT_SETTINGS.todoStartHeading;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.todoEndHeading'))
      .setDesc(t('settings.todoEndHeadingDesc'))
      .addText(text => text
        .setPlaceholder('## Journal')
        .setValue(this.plugin.settings.todoEndHeading)
        .onChange(async value => {
          this.plugin.settings.todoEndHeading = value.trim() || DEFAULT_SETTINGS.todoEndHeading;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.todoShowCompleted'))
      .setDesc(t('settings.todoShowCompletedDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.todoShowCompleted)
        .onChange(async value => {
          this.plugin.settings.todoShowCompleted = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t('settings.todoIncludeTimelineTasks'))
      .setDesc(t('settings.todoIncludeTimelineTasksDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.todoIncludeTimelineTasks)
        .onChange(async value => {
          this.plugin.settings.todoIncludeTimelineTasks = value;
          await this.plugin.saveSettings();
        }));

    // ── Habit Check-in ────────────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.habits')).setHeading();

    new Setting(containerEl)
      .setName(t('settings.habitsEnabled'))
      .setDesc(t('settings.habitsEnabledDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.habitsEnabled)
          .onChange(async value => {
            this.plugin.settings.habitsEnabled = value;
            await this.plugin.saveSettings();
            this.display();
          }),
      );

    if (this.plugin.settings.habitsEnabled) {
      containerEl.createEl('p', { cls: 'jp-stt-guide', text: t('settings.habitsDesc') });

      new Setting(containerEl)
        .setName(t('settings.habitAutoHideWhenDone'))
        .setDesc(t('settings.habitAutoHideWhenDoneDesc'))
        .addToggle(toggle =>
          toggle
            .setValue(this.plugin.settings.habitAutoHideWhenDone)
            .onChange(async value => {
              this.plugin.settings.habitAutoHideWhenDone = value;
              await this.plugin.saveSettings();
            }),
        );

      new Setting(containerEl)
        .setName(t('settings.habitMirrorFrontmatter'))
        .setDesc(t('settings.habitMirrorFrontmatterDesc'))
        .addToggle(toggle =>
          toggle
            .setValue(this.plugin.settings.habitMirrorFrontmatter)
            .onChange(async value => {
              this.plugin.settings.habitMirrorFrontmatter = value;
              await this.plugin.saveSettings();
              // The per-habit property inputs appear/disappear with the switch.
              this.renderHabitRows();
            }),
        );

      new Setting(containerEl)
        .setName(t('settings.habitAdd'))
        .addButton(btn =>
          btn
            .setButtonText(t('settings.habitAdd'))
            .setCta()
            .onClick(() => {
              this.plugin.settings.habits.push(makeHabit());
              void this.plugin.saveSettings().then(() => this.renderHabitRows());
            }),
        );

      this.habitListEl = containerEl.createDiv({ cls: 'jp-settings-habit-list' });
      this.renderHabitRows();
    }

    // ── Shortcut ──────────────────────────────────────────────────────────
    new Setting(containerEl).setName(t('settings.heading.other')).setHeading();

    new Setting(containerEl)
      .setName(t('settings.shareAuthor'))
      .setDesc(t('settings.shareAuthorDesc'))
      .addText(text => text
        .setPlaceholder(t('share.authorPlaceholder'))
        .setValue(this.plugin.settings.shareCardAuthor)
        .onChange(async value => {
          this.plugin.settings.shareCardAuthor = value.slice(0, 60);
          await this.plugin.saveSettings();
        }));

    // ── Mobile sidebar option ─────────────────────────────────────────────
    new Setting(containerEl)
      .setName(t('settings.mobileSidebar'))
      .setDesc(t('settings.mobileSidebarDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.mobileOpenInSidebar)
          .onChange(async (value: boolean) => {
            this.plugin.settings.mobileOpenInSidebar = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(t('settings.openOnStartup'))
      .setDesc(t('settings.openOnStartupDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.openOnStartup)
        .onChange(async value => {
          this.plugin.settings.openOnStartup = value;
          await this.plugin.saveSettings();
        }));

    // ── Auto-focus the input when the view opens ──────────────────────────
    new Setting(containerEl)
      .setName(t('settings.autoFocus'))
      .setDesc(t('settings.autoFocusDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.autoFocusInput)
          .onChange(async (value: boolean) => {
            this.plugin.settings.autoFocusInput = value;
            await this.plugin.saveSettings();
          }),
      );

    // ── Desktop: where the ribbon icon opens the view ─────────────────────
    new Setting(containerEl)
      .setName(t('settings.desktopOpenTarget'))
      .setDesc(t('settings.desktopOpenTargetDesc'))
      .addDropdown(dropdown => dropdown
        .addOption('sidebar', t('settings.desktopOpenTargetSidebar'))
        .addOption('home', t('settings.desktopOpenTargetHome'))
        .setValue(this.plugin.settings.desktopOpenTarget)
        .onChange(async (value: string) => {
          this.plugin.settings.desktopOpenTarget = value === 'home' ? 'home' : 'sidebar';
          await this.plugin.saveSettings();
        }));

    // ── Card notes ─────────────────────────────────────────────────────────
    // One group: the master switch always shows, the rest only while it is on.
    const cards = this.createSettingsDetails(containerEl, 'cards', t('settings.heading.cards'));

    new Setting(cards)
      .setName(t('settings.cardsEnabled'))
      .setDesc(t('settings.cardsEnabledDesc'))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.cardsEnabled)
        .onChange(async (value: boolean) => {
          this.plugin.settings.cardsEnabled = value;
          await this.plugin.saveSettings();
          // Show / hide the rest of the group.
          this.display();
        }));

    if (this.plugin.settings.cardsEnabled) {
      new Setting(cards)
        .setName(t('settings.cardFolder'))
        .setDesc(t('settings.cardFolderDesc'))
        .addText(text => text
          .setPlaceholder(DEFAULT_SETTINGS.cardFolder)
          .setValue(this.plugin.settings.cardFolder)
          .onChange(async (value: string) => {
            this.plugin.settings.cardFolder = value.trim() || DEFAULT_SETTINGS.cardFolder;
            await this.plugin.saveSettings();
          }));

      new Setting(cards)
        .setName(t('settings.cardTypes'))
        .setDesc(t('settings.cardTypesDesc'))
        .addText(text => text
          .setValue(this.plugin.settings.cardTypes.join(', '))
          .onChange(async (value: string) => {
            const types = value.split(',').map(type => type.trim()).filter(type => type.length > 0);
            this.plugin.settings.cardTypes = types.length > 0 ? types : [...DEFAULT_SETTINGS.cardTypes];
            await this.plugin.saveSettings();
          }));

      new Setting(cards)
        .setName(t('settings.cardTags'))
        .setDesc(t('settings.cardTagsDesc'))
        .addText(text => text
          .setPlaceholder('#card')
          .setValue(this.plugin.settings.cardDefaultTags.join(' '))
          .onChange(async (value: string) => {
            this.plugin.settings.cardDefaultTags = parseTagList(value);
            await this.plugin.saveSettings();
          }));

      new Setting(cards)
        .setName(t('settings.cardTrace'))
        .setDesc(t('settings.cardTraceDesc'))
        .addToggle(toggle => toggle
          .setValue(this.plugin.settings.cardTraceInJournal)
          .onChange(async (value: boolean) => {
            this.plugin.settings.cardTraceInJournal = value;
            await this.plugin.saveSettings();
          }));
    }

    // ── Wide-screen side panel ────────────────────────────────────────────
    new Setting(containerEl)
      .setName(t('settings.wideLayout'))
      .setDesc(t('settings.wideLayoutDesc'))
      .addToggle(toggle =>
        toggle
          .setValue(this.plugin.settings.wideLayoutEnabled)
          .onChange(async (value: boolean) => {
            this.plugin.settings.wideLayoutEnabled = value;
            await this.plugin.saveSettings();
          }),
      );

    this.addFolderSetting(
      containerEl,
      t('settings.imageFolder'),
      t('settings.imageFolderDesc'),
      'imageFolder',
    );

    new Setting(containerEl)
      .setName(t('settings.submitShortcut'))
      .setDesc(t('settings.submitShortcutDesc'))
      .addDropdown(dropdown =>
        dropdown
          .addOption('shift+enter', 'Shift + Enter')
          .addOption('ctrl+enter', 'Ctrl + Enter')
          .addOption('alt+enter', 'Alt + Enter')
          .addOption('ctrl+shift+enter', 'Ctrl + Shift + Enter')
          .setValue(this.plugin.settings.submitShortcut)
          .onChange(async (value: string) => {
            this.plugin.settings.submitShortcut = value;
            await this.plugin.saveSettings();
          }),
      );

    const integrations = this.createSettingsDetails(containerEl, 'integrations', t('settings.integrations'));

    new Setting(integrations)
      .setName(t('settings.appleShortcut'))
      .setDesc(t('settings.appleShortcutDesc'))
      .addButton(btn =>
        btn
          .setButtonText(t('settings.getShortcut'))
          .setCta()
          .onClick(() => {
            window.open(
              'https://www.icloud.com/shortcuts/2b5bbc7c721a4010807c4ed337245360',
              '_blank',
            );
          }),
      );

    // URL scheme reference
    const urlSection = integrations.createDiv({ cls: 'jp-settings-url-section' });
    urlSection.createDiv({ text: 'URL Scheme', cls: 'jp-settings-url-title' });

    urlSection.createDiv({
      text: t('settings.urlDesc'),
      cls: 'jp-settings-url-desc',
    });

    const url = 'obsidian://journal-partner?cmd=record';
    const row = urlSection.createDiv({ cls: 'jp-settings-url-row' });
    const code = row.createEl('code', { text: url, cls: 'jp-settings-url-code' });
    code.setAttr('title', t('settings.urlCopy'));
    code.addEventListener('click', () => {
      void navigator.clipboard.writeText(url).then(() => new Notice(t('settings.urlCopied')));
    });
  }
}

/** Fuzzy-suggest modal for selecting a vault folder path. */
class FolderSuggestModal extends FuzzySuggestModal<string> {
  private folders: string[];
  private onSelectFolder: (value: string) => void;

  constructor(app: App, folders: string[], onSelect: (value: string) => void) {
    super(app);
    this.folders = folders;
    this.onSelectFolder = onSelect;
    this.setPlaceholder(t('common.folderPlaceholder'));
  }

  getItems(): string[] {
    return this.folders;
  }

  getItemText(item: string): string {
    return item;
  }

  onChooseItem(item: string): void {
    this.onSelectFolder(item);
  }
}
