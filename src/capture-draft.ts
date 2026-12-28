/**
 * Crash-safe autosave for the capture composer.
 *
 * Everything the user types is written to `localStorage` (synchronously, so a
 * crash cannot interrupt the write) a few hundred milliseconds after each
 * edit. The next time a composer mounts, whatever was left unsaved is offered
 * back as a recoverable draft — the timeline entry is only written on submit,
 * so without this a crash mid-sentence loses the whole note.
 *
 * Two slots are kept so that nothing is ever overwritten behind the user's
 * back:
 *   - `current`    the autosave of what is being typed right now;
 *   - `recovered`  drafts from an earlier session the user hasn't restored or
 *                 discarded yet. A draft moves here when a composer mounts.
 * Typing while a recovered draft is still on offer updates `current` and
 * leaves `recovered` alone, so both survive.
 *
 * This module is deliberately free of Obsidian imports: the record logic is
 * pure and unit-tested, and the storage backend is injected.
 */

export interface DraftImage {
  /** Markdown appended to the entry on submit. */
  markdown: string;
  /** Thumbnail / link target. */
  url: string;
  isRemote: boolean;
  /** Vault path for local images. */
  vaultPath?: string;
}

export interface CardDraftFields {
  /** True while the composer was writing a card rather than a journal entry. */
  mode: boolean;
  type: string;
  source: string;
  /** Related cards as `[[name]]` links separated by spaces. */
  links: string;
}

export interface CaptureDraft {
  text: string;
  /** Selected tag chips, in order, each with its leading `#`. */
  tags: string[];
  taskMode: boolean;
  /** Only images that can be rebuilt after a restart (vault paths / URLs). */
  images: DraftImage[];
  /** Pending images that could not be saved (picked but never written). */
  droppedImages: number;
  savedAt: number;
  /** Card-mode fields; absent when the composer was not in card mode. */
  card?: CardDraftFields;
}

export interface DraftRecord {
  current: CaptureDraft | null;
  recovered: CaptureDraft[];
}

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const DRAFT_STORAGE_KEY = 'journal-partner:capture-draft';
/** Oldest recovered drafts are dropped beyond this — a list nobody asked for. */
const MAX_RECOVERED = 3;
const MAX_TEXT_LENGTH = 200_000;

export function emptyDraftRecord(): DraftRecord {
  return { current: null, recovered: [] };
}

/** True when a draft holds nothing worth keeping. */
export function isEmptyDraft(draft: CaptureDraft | null | undefined): boolean {
  if (!draft) return true;
  return draft.text.trim().length === 0
    && draft.tags.length === 0
    && draft.images.length === 0
    && !hasCardContent(draft);
}

/** A card's own fields count as content: a source or a link alone is worth restoring. */
function hasCardContent(draft: CaptureDraft): boolean {
  const card = draft.card;
  if (!card) return false;
  return card.source.trim().length > 0 || card.links.trim().length > 0;
}

/**
 * True when the draft holds nothing beyond the tags the settings re-apply on
 * every new entry — e.g. the state right after a submit, when the input was
 * cleared and the default tags came back. Such a draft would only ever offer
 * the user an empty entry.
 */
export function isRedundantDraft(draft: CaptureDraft, defaultTags: readonly string[]): boolean {
  if (draft.text.trim().length > 0) return false;
  if (draft.images.length > 0 || draft.droppedImages > 0) return false;
  if (hasCardContent(draft)) return false;
  const defaults = new Set(defaultTags.map(tag => (tag.startsWith('#') ? tag : `#${tag}`)));
  return draft.tags.every(tag => defaults.has(tag));
}

function asString(value: unknown, max = MAX_TEXT_LENGTH): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function sanitizeImage(raw: unknown): DraftImage | null {
  if (!raw || typeof raw !== 'object') return null;
  const img = raw as Record<string, unknown>;
  const markdown = asString(img.markdown);
  const url = asString(img.url);
  // An image we cannot re-attach is worse than none: it would render a broken
  // thumbnail and silently drop out of the submitted entry.
  if (markdown.length === 0 || url.length === 0) return null;
  const vaultPath = asString(img.vaultPath);
  return {
    markdown,
    url,
    isRemote: img.isRemote === true,
    ...(vaultPath.length > 0 ? { vaultPath } : {}),
  };
}

export function sanitizeDraft(raw: unknown): CaptureDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const tags = Array.isArray(value.tags)
    ? value.tags.map(tag => asString(tag, 100)).filter(tag => tag.length > 0)
    : [];
  const images = Array.isArray(value.images)
    ? value.images.map(sanitizeImage).filter((img): img is DraftImage => img !== null)
    : [];
  const dropped = typeof value.droppedImages === 'number' && Number.isFinite(value.droppedImages)
    ? Math.max(0, Math.floor(value.droppedImages))
    : 0;
  const savedAt = typeof value.savedAt === 'number' && Number.isFinite(value.savedAt)
    ? value.savedAt
    : 0;
  const draft: CaptureDraft = {
    text: asString(value.text),
    tags,
    taskMode: value.taskMode === true,
    images,
    droppedImages: dropped,
    savedAt,
  };
  const card = sanitizeCardDraftFields(value.card);
  if (card) draft.card = card;
  return isEmptyDraft(draft) ? null : draft;
}

/** Card-mode fields, or null when the saved draft had none. */
function sanitizeCardDraftFields(raw: unknown): CardDraftFields | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  return {
    mode: value.mode === true,
    type: asString(value.type, 100),
    source: asString(value.source, 500),
    links: asString(value.links, 2000),
  };
}

/** Parse whatever is in storage; anything unusable degrades to "no drafts". */
export function parseDraftRecord(json: string | null): DraftRecord {
  if (!json) return emptyDraftRecord();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return emptyDraftRecord();
  }
  if (!raw || typeof raw !== 'object') return emptyDraftRecord();
  const value = raw as Record<string, unknown>;
  const recovered = Array.isArray(value.recovered)
    ? value.recovered.map(sanitizeDraft).filter((d): d is CaptureDraft => d !== null)
    : [];
  return pruneRecord({ current: sanitizeDraft(value.current), recovered });
}

export function serializeDraftRecord(record: DraftRecord): string {
  return JSON.stringify(pruneRecord(record));
}

/** Drop empties, duplicates and anything past {@link MAX_RECOVERED}. */
export function pruneRecord(record: DraftRecord): DraftRecord {
  const seen = new Set<string>();
  const recovered: CaptureDraft[] = [];
  for (const draft of record.recovered) {
    if (isEmptyDraft(draft)) continue;
    const key = `${draft.savedAt}:${draft.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    recovered.push(draft);
    if (recovered.length >= MAX_RECOVERED) break;
  }
  return { current: isEmptyDraft(record.current) ? null : record.current, recovered };
}

/** Record holding `draft` as the live autosave (null clears the slot). */
export function withCurrent(record: DraftRecord, draft: CaptureDraft | null): DraftRecord {
  return { current: isEmptyDraft(draft) ? null : draft, recovered: record.recovered };
}

/**
 * Move the autosave into the recoverable slot — called when a composer mounts
 * with an empty input, i.e. nothing typed yet that would be overwritten.
 */
export function promoteCurrent(record: DraftRecord): DraftRecord {
  const current = record.current;
  if (!current) return pruneRecord(record);
  return pruneRecord({ current: null, recovered: [current, ...record.recovered] });
}

/** Recoverable drafts, newest first. */
export function pendingDrafts(record: DraftRecord): CaptureDraft[] {
  return [...record.recovered].sort((a, b) => b.savedAt - a.savedAt);
}

/** Mark a recoverable draft as handled (restored or discarded). */
export function resolveDraft(record: DraftRecord, draft: CaptureDraft): DraftRecord {
  return pruneRecord({
    current: record.current,
    recovered: record.recovered.filter(d => !(d.savedAt === draft.savedAt && d.text === draft.text)),
  });
}

export function isEmptyRecord(record: DraftRecord): boolean {
  return record.current === null && record.recovered.length === 0;
}

/** Persistence around the pure record helpers. */
export class CaptureDraftStore {
  constructor(
    private readonly storage: DraftStorage | null,
    private readonly key: string = DRAFT_STORAGE_KEY,
  ) {}

  /** False when storage is unavailable — autosave is then a no-op. */
  get available(): boolean {
    return this.storage !== null;
  }

  read(): DraftRecord {
    if (!this.storage) return emptyDraftRecord();
    try {
      return parseDraftRecord(this.storage.getItem(this.key));
    } catch {
      return emptyDraftRecord();
    }
  }

  write(record: DraftRecord): void {
    if (!this.storage) return;
    const pruned = pruneRecord(record);
    try {
      if (isEmptyRecord(pruned)) this.storage.removeItem(this.key);
      else this.storage.setItem(this.key, serializeDraftRecord(pruned));
    } catch (err) {
      // Quota / private mode: nothing to do but keep the composer usable.
      console.error('[Journal Partner] draft save failed', err);
    }
  }

  promote(): DraftRecord {
    if (!this.storage) return emptyDraftRecord();
    const next = promoteCurrent(this.read());
    this.write(next);
    return next;
  }

  setCurrent(draft: CaptureDraft | null): DraftRecord {
    if (!this.storage) return emptyDraftRecord();
    const next = withCurrent(this.read(), draft);
    this.write(next);
    return next;
  }

  resolve(draft: CaptureDraft): DraftRecord {
    if (!this.storage) return emptyDraftRecord();
    const next = resolveDraft(this.read(), draft);
    this.write(next);
    return next;
  }

  clear(): void {
    this.write(emptyDraftRecord());
  }
}
