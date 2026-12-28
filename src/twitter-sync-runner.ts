/**
 * X (Twitter) sync: the Obsidian-facing half (network, daily note lookup,
 * writes, notices, date picker). The logic itself lives in `twitter-sync.ts`.
 */

import { App, Modal, Notice, Setting, moment, requestUrl } from 'obsidian';
import {
  appHasDailyNotesPluginLoaded,
  createDailyNote,
  getAllDailyNotes,
  getDailyNote,
} from 'obsidian-daily-notes-interface';

import { t } from './i18n';
import type { JournalPartnerSettings } from './section';
import type { TimelineResult } from './twitter-sync';
import {
  FxRequestError,
  TWITTER_SYNCED_KEY,
  applyPostsToContent,
  dayStartLowerBound,
  fetchTimeline,
  profileMatches,
  profileUrl,
  recentDateKeys,
  selectPostsForDate,
  todayKey,
} from './twitter-sync';

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** One sync at a time: two overlapping runs would both write the same posts. */
let busy = false;

/** One request is abandoned after this long; FxTwitter's failures often take 6–8 s to arrive. */
const REQUEST_TIMEOUT_MS = 12_000;
/** The whole fetch gives up after this long, so a failing API cannot hold the notice up forever. */
const TOTAL_BUDGET_MS = 45_000;
/** The profile check is one small request and must not add much more waiting. */
const PROFILE_TIMEOUT_MS = 8_000;

async function getJson(url: string): Promise<unknown> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new FxRequestError('timeout', 'timeout')), REQUEST_TIMEOUT_MS);
  });
  try {
    // `throw: false` so we can report the HTTP status ourselves.
    const res = await Promise.race([requestUrl({ url, throw: false }), timeout]);
    if (res.status !== 200) throw new FxRequestError(`HTTP ${res.status}`, 'http', res.status);
    return res.json;
  } catch (err) {
    if (err instanceof FxRequestError) throw err;
    throw new FxRequestError(err instanceof Error ? err.message : String(err), 'network');
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Whether `handle` is a real X account, or `null` when that could not be
 * established. Only asked after the timeline failed, to tell a mistyped
 * username apart from an API outage.
 *
 * Only a response that is not the API's JSON at all counts as "no such
 * account" — an unknown handle is redirected to GitHub. A JSON error body or
 * a failed request says nothing about the handle, so it stays `null`.
 */
async function handleExists(handle: string): Promise<boolean | null> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new FxRequestError('timeout', 'timeout')), PROFILE_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([requestUrl({ url: profileUrl(handle), throw: false }), timeout]);
    if (res.status !== 200) return null;
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      return false;
    }
    return profileMatches(json, handle) ? true : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Pull the user's own posts for `dateKeys` (YYYY-MM-DD, in the configured
 * time zone) into those days' notes, creating a note when a day has posts but
 * no note. The API is queried once for the whole range.
 *
 * - Today is written but never marked: more posts may still come.
 * - A past day is marked `twitter_synced` once the API data provably covers
 *   it, and is skipped afterwards unless `force` is set.
 */
async function syncDates(
  app: App,
  settings: JournalPartnerSettings,
  dateKeys: string[],
  force: boolean,
): Promise<void> {
  if (!settings.twitterEnabled) return;
  const handle = settings.twitterHandle.trim().replace(/^@/, '');
  if (handle.length === 0) {
    new Notice(t('twitter.noHandle'));
    return;
  }
  if (!dateKeys.every(k => DATE_KEY_RE.test(k))) return;
  if (!appHasDailyNotesPluginLoaded()) {
    new Notice(t('notice.dailyNotesRequired'));
    return;
  }
  const today = todayKey(settings.twitterTimezone);
  const future = dateKeys.find(k => k > today);
  if (future) {
    new Notice(t('twitter.futureDate', { date: future }));
    return;
  }
  if (busy) return;
  busy = true;
  try {
    const labelOf = (keys: string[]) =>
      keys.length === 1 ? keys[0] : `${keys[0]} – ${keys[keys.length - 1]}`;

    // Past days that already carry the mark need no network at all.
    const pending = dateKeys.filter(key => {
      if (force || key === today) return true;
      const file = getDailyNote(moment(key, 'YYYY-MM-DD'), getAllDailyNotes());
      const marked: unknown = file
        ? app.metadataCache.getFileCache(file)?.frontmatter?.[TWITTER_SYNCED_KEY]
        : undefined;
      return !marked;
    });
    if (pending.length === 0) {
      new Notice(t('twitter.alreadySynced', { date: labelOf(dateKeys) }));
      return;
    }

    // One notice that stays up and says what is happening, instead of a
    // silent wait while the API is slow.
    const label = labelOf(pending);
    const progress = new Notice(t('twitter.syncing', { date: label }), 0);
    let fetched: TimelineResult;
    try {
      fetched = await fetchTimeline(handle, dayStartLowerBound(pending[0]), {
        getJson,
        deadline: Date.now() + TOTAL_BUDGET_MS,
        onRetry: (attempt, max) => {
          progress.setMessage(t('twitter.retrying', { date: label, attempt, max }));
        },
      });
    } catch (err) {
      // Nothing was loaded, so nothing is written. Say which kind of failure
      // it was instead of leaving a bare status code on screen.
      console.error('[Journal Partner] twitter sync failed', err);
      if (err instanceof FxRequestError) {
        const exists = await handleExists(handle);
        new Notice(
          exists === false
            ? t('twitter.handleNotFound', { handle })
            : t('twitter.apiDown', { msg: err.message }),
        );
      } else {
        new Notice(t('twitter.failed', { msg: err instanceof Error ? err.message : String(err) }));
      }
      return;
    } finally {
      progress.hide();
    }
    const { posts, complete, error } = fetched;

    let added = 0;
    let skipped = 0;
    const unmarked: string[] = [];
    for (const key of pending) {
      const date = moment(key, 'YYYY-MM-DD');
      const wanted = selectPostsForDate(posts, key, { ...settings, twitterHandle: handle });
      let file = getDailyNote(date, getAllDailyNotes());

      if (wanted.length > 0) {
        file ??= await createDailyNote(date);
        const existing = await app.vault.cachedRead(file);
        if (applyPostsToContent(existing, settings, wanted).added > 0) {
          // Recompute inside `process` so edits made since the read are kept.
          await app.vault.process(file, content => {
            const r = applyPostsToContent(content, settings, wanted);
            added += r.added;
            skipped += r.skipped;
            return r.content;
          });
        } else {
          skipped += wanted.length;
        }
      }

      if (file && key !== today) {
        if (complete) {
          await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
            fm[TWITTER_SYNCED_KEY] = today;
          });
        } else {
          unmarked.push(key);
        }
      }
    }

    if (error) {
      new Notice(t('twitter.partial', { msg: error.message, date: labelOf(unmarked.length > 0 ? unmarked : pending) }));
    } else if (unmarked.length > 0) {
      new Notice(t('twitter.notReached', { date: labelOf(unmarked) }));
    }
    new Notice(
      added === 0 && skipped === 0
        ? t('twitter.nothing', { date: label })
        : t('twitter.synced', { date: label, added, skipped }),
    );
  } catch (err) {
    console.error('[Journal Partner] twitter sync failed', err);
    new Notice(t('twitter.failed', { msg: err instanceof Error ? err.message : String(err) }));
  } finally {
    busy = false;
  }
}

/** Sync one specific date (the date picker's action). */
export function syncTwitterForDate(
  app: App,
  settings: JournalPartnerSettings,
  dateKey: string,
  force = false,
): Promise<void> {
  return syncDates(app, settings, [dateKey], force);
}

/** Sync today and the previous days up to `twitterSyncDays` (the button and the "recent" command). */
export function syncTwitterRecent(app: App, settings: JournalPartnerSettings): Promise<void> {
  const keys = recentDateKeys(todayKey(settings.twitterTimezone), settings.twitterSyncDays);
  return syncDates(app, settings, keys, false);
}

/** Date picker for the "sync a specific date" command. */
export class TwitterSyncModal extends Modal {
  private dateKey: string;
  private force = false;

  constructor(
    app: App,
    private readonly maxDate: string,
    private readonly onSubmit: (dateKey: string, force: boolean) => void,
  ) {
    super(app);
    this.dateKey = maxDate;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(t('twitter.modalTitle'));

    new Setting(contentEl)
      .setName(t('twitter.modalDate'))
      .setDesc(t('twitter.modalDateDesc'))
      .addText(text => {
        text.inputEl.type = 'date';
        text.inputEl.max = this.maxDate;
        text.setValue(this.dateKey).onChange(value => {
          this.dateKey = value;
        });
      });

    new Setting(contentEl)
      .setName(t('twitter.modalForce'))
      .setDesc(t('twitter.modalForceDesc'))
      .addToggle(toggle => toggle.setValue(this.force).onChange(value => {
        this.force = value;
      }));

    new Setting(contentEl)
      .addButton(btn => btn.setButtonText(t('common.cancel')).onClick(() => this.close()))
      .addButton(btn => btn
        .setButtonText(t('twitter.modalSync'))
        .setCta()
        .onClick(() => {
          if (!DATE_KEY_RE.test(this.dateKey)) return;
          this.close();
          this.onSubmit(this.dateKey, this.force);
        }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
