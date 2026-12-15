/**
 * Helpers that keep `settings.defaultTags` consistent with
 * `settings.presetTags`.
 *
 * `defaultTags` is meant to be a subset of `presetTags`, but nothing enforced
 * it: renaming or deleting a preset tag used to leave the old token behind in
 * `defaultTags`. The settings tab only renders chips for preset tags, so such
 * a leftover was invisible there and could not be switched off — while the
 * capture input re-seeded it on every open and after every submit, making the
 * tag look like it "came back" no matter how often it was removed.
 *
 * Pure functions only (no Obsidian imports) so they can be unit-tested.
 */

/**
 * Canonical `#tag` form of a raw token, matching how the capture input seeds
 * `defaultTags` (prefix a missing `#`). Returns `''` for blank input.
 */
export function toTagToken(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return '';
  return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

/**
 * Default tags that no longer exist in `presetTags` — the hidden leftovers
 * that the settings tab has to surface so the user can drop them.
 * De-duplicated, order preserved.
 */
export function findOrphanDefaultTags(
  presetTags: readonly string[],
  defaultTags: readonly string[],
): string[] {
  const presets = new Set(presetTags.map(toTagToken).filter(Boolean));
  const seen = new Set<string>();
  const orphans: string[] = [];
  for (const raw of defaultTags ?? []) {
    const tag = toTagToken(raw);
    if (!tag || presets.has(tag) || seen.has(tag)) continue;
    seen.add(tag);
    orphans.push(tag);
  }
  return orphans;
}

/**
 * Drop `tag` from `defaultTags` in place (compares canonical tokens, so a
 * stored `log/thinking` matches `#log/thinking`). Returns true when the list
 * changed.
 */
export function removeDefaultTag(defaultTags: string[], rawTag: string): boolean {
  const tag = toTagToken(rawTag);
  if (!tag || !Array.isArray(defaultTags)) return false;
  const before = defaultTags.length;
  for (let i = defaultTags.length - 1; i >= 0; i--) {
    if (toTagToken(defaultTags[i]) === tag) defaultTags.splice(i, 1);
  }
  return defaultTags.length !== before;
}

/**
 * Follow a preset rename: every `defaultTags` entry matching `fromRaw` becomes
 * `toRaw`. Renaming to blank (or onto a tag already defaulted) just drops the
 * entry, since there is nothing left to select. Mutates in place and returns
 * true when the list changed.
 */
export function renameDefaultTag(
  defaultTags: string[],
  fromRaw: string,
  toRaw: string,
): boolean {
  const from = toTagToken(fromRaw);
  if (!from || !Array.isArray(defaultTags)) return false;
  const to = toTagToken(toRaw);
  const hasTarget = to.length > 0 && defaultTags.some(raw => toTagToken(raw) === to);
  let changed = false;
  for (let i = defaultTags.length - 1; i >= 0; i--) {
    if (toTagToken(defaultTags[i]) !== from) continue;
    changed = true;
    if (to.length === 0 || hasTarget) {
      defaultTags.splice(i, 1);
    } else {
      defaultTags[i] = to;
    }
  }
  return changed;
}
