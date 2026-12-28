/**
 * Plugin-facing section helpers.
 *
 * All pure logic lives in `core/section.ts`; only the CodeMirror decoration
 * builder stays here because it is editor-specific. Re-exporting keeps every
 * existing plugin import path unchanged.
 */

import { RangeSetBuilder } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';
import { getTimestampRanges, type JournalPartnerSettings } from './core/section';

export * from './core/section';

/** Build a CM6 DecorationSet that marks every timestamp in the target section. */
export function buildDecorations(
  doc: string,
  settings: JournalPartnerSettings,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const mark = Decoration.mark({
    class: 'jp-timestamp',
    inclusiveStart: false,
    inclusiveEnd: false,
  });

  for (const { from, to } of getTimestampRanges(doc, settings)) {
    builder.add(from, to, mark);
  }

  return builder.finish();
}
