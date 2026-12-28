/**
 * Plugin-facing section helpers.
 *
 * All pure logic lives in `core/section.ts`; only the CodeMirror decoration
 * builder stays here because it is editor-specific. Re-exporting keeps every
 * existing plugin import path unchanged.
 */

import { RangeSetBuilder } from '@codemirror/state';
import { Decoration, DecorationSet } from '@codemirror/view';
import { findSection, getTimestampRanges, type JournalPartnerSettings } from './core/section';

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

/**
 * One picture on a line: a Markdown image (`![alt|size](url)`) or a wikilink
 * embed (`![[path|size]]`).
 */
const IMAGE_TOKEN = String.raw`(?:!\[[^\]\n]*\]\([^)\n]+\)|!\[\[[^\]\n]+\]\])`;
const IMAGE_ROW = new RegExp(`^[ \\t]*(?:${IMAGE_TOKEN}[ \\t]*){2,}$`);

/**
 * True when a line holds nothing but two or more pictures — the shape the X
 * sync writes for a post's images. A single picture, or pictures mixed with
 * text, are left alone.
 */
export function isImageRow(line: string): boolean {
  return IMAGE_ROW.test(line);
}

/**
 * Build a CM6 DecorationSet that tags every picture-only line of the target
 * section with `jp-entry-images`, so the stylesheet can lay those pictures out
 * as a compact grid instead of a long run of full-size pictures.
 */
export function buildImageRowDecorations(
  doc: string,
  settings: JournalPartnerSettings,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const section = findSection(doc, settings.targetHeading, settings.headingLevel);
  if (!section) return builder.finish();

  const line = Decoration.line({ class: 'jp-entry-images' });
  let offset = 0;
  for (const text of doc.split('\n')) {
    if (offset >= section.from && offset + text.length <= section.to && isImageRow(text)) {
      builder.add(offset, offset, line);
    }
    offset += text.length + 1;
  }
  return builder.finish();
}
