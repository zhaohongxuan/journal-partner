/**
 * What the home tab remembers across restarts and workspace layouts.
 *
 * Obsidian hands a view whatever was saved with the layout — possibly written
 * by an older or newer version of the plugin — so the shape is validated here
 * rather than trusted.
 */

export interface CaptureViewState {
  tab: 'capture' | 'stats';
  /** Search and random review are transient and always resume as `daily`. */
  mode: 'daily' | 'tag' | 'date' | 'favorites' | 'cards';
  /** Active tag without `#`; only meaningful in `tag` mode. */
  tag: string | null;
  /** `YYYY-MM-DD`; only meaningful in `date` mode. */
  date: string | null;
  filter: 'all' | 'task' | 'memo';
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Read a saved view state; anything unusable falls back to the daily stream. */
export function parseViewState(raw: unknown): CaptureViewState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const state = raw as Record<string, unknown>;
  // A leaf created without state (first open) carries none of our keys.
  if (!('tab' in state) && !('mode' in state) && !('filter' in state)) return null;

  const tag = typeof state.tag === 'string' ? state.tag.trim().replace(/^#/, '') : '';
  const date = typeof state.date === 'string' && DATE_RE.test(state.date) ? state.date : '';
  let mode: CaptureViewState['mode'] = 'daily';
  if (state.mode === 'tag' && tag.length > 0) mode = 'tag';
  else if (state.mode === 'date' && date.length > 0) mode = 'date';
  else if (state.mode === 'favorites') mode = 'favorites';
  else if (state.mode === 'cards') mode = 'cards';

  return {
    tab: state.tab === 'stats' ? 'stats' : 'capture',
    mode,
    tag: mode === 'tag' ? tag : null,
    date: mode === 'date' ? date : null,
    filter: state.filter === 'task' || state.filter === 'memo' ? state.filter : 'all',
  };
}
