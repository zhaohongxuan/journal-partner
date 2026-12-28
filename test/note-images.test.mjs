/**
 * Rows of pictures inside the daily note itself (Journal section).
 *
 * `main.ts` tags a line (Live Preview) or block (Reading view) that holds
 * nothing but two or more pictures with `jp-entry-images`; `styles.css` turns
 * those pictures into small equal squares. The first test covers the tagging
 * rule, the second the layout — measured in headless Chrome against the DOM
 * and the stylesheet rules Obsidian itself ships for its image embeds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// ── tagging rule ─────────────────────────────────────────────────────────────

const outfile = path.join(tmpdir(), `jp-note-images-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './src/section';`,
    resolveDir: new URL('..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile,
  logLevel: 'silent',
});
const S = await import(pathToFileURL(outfile).href);
const settings = { ...S.DEFAULT_SETTINGS, targetHeading: 'Journal', headingLevel: 2 };

test('only lines with nothing but two or more pictures count as a picture row', () => {
  assert.equal(S.isImageRow('\t![|200](https://pbs.twimg.com/media/a.jpg?name=orig) ![|200](https://pbs.twimg.com/media/b.jpg?name=orig)'), true);
  assert.equal(S.isImageRow('![a](a.png)  ![b](b.png)  '), true);
  assert.equal(S.isImageRow('  ![[Attachments/a.png|200]] ![[Attachments/b.png]]'), true);
  assert.equal(S.isImageRow('![a](a.png) ![b](b.png) ![c](c.png)'), true);
  // One picture, or pictures with words around them, are left alone.
  assert.equal(S.isImageRow('\t![|300](https://pbs.twimg.com/media/a.jpg?name=orig)'), false);
  assert.equal(S.isImageRow('text ![a](a.png) ![b](b.png)'), false);
  assert.equal(S.isImageRow('![a](a.png) ![b](b.png) text'), false);
  assert.equal(S.isImageRow('![a](a.png) and ![b](b.png)'), false);
  assert.equal(S.isImageRow(''), false);
  assert.equal(S.isImageRow('- ![a](a.png) ![b](b.png)'), false);
});

test('picture rows are tagged inside the Journal section only', () => {
  const row = '\t![|200](a.jpg) ![|200](b.jpg)';
  const doc = [
    '## Reading',
    row,
    '## Journal',
    '---',
    '- 10:18 a post',
    row,
    '- 10:29 another',
    row,
    '## After',
    row,
    '',
  ].join('\n');
  const tagged = [];
  S.buildImageRowDecorations(doc, settings).between(0, doc.length, (from, to, deco) => {
    assert.equal(from, to, 'a line decoration is a point at the start of its line');
    assert.equal(deco.spec.class, 'jp-entry-images');
    tagged.push(doc.slice(from, doc.indexOf('\n', from)));
  });
  assert.deepEqual(tagged, [row, row]);

  assert.equal(S.buildImageRowDecorations('## Other\n' + row, settings).size, 0);
  assert.equal(S.buildImageRowDecorations(row, settings).size, 0, 'no Journal heading, nothing tagged');
});

// ── layout ───────────────────────────────────────────────────────────────────

/** A solid-colour SVG data URI of the given pixel size. */
function picture(width, height, colour) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'><rect width='100%' height='100%' fill='${colour}'/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** The parts of Obsidian's own stylesheet that apply to pictures in a note. */
const OBSIDIAN_CSS = `
.markdown-source-view.mod-cm6 .cm-content>*{margin:0!important;display:block}
.markdown-source-view.mod-cm6 .internal-embed{white-space:normal}
.markdown-source-view.mod-cm6 .cm-content>.image-embed{display:flex}
.cm-content .image-embed{vertical-align:bottom}
.cm-content .image-embed,.cm-image-reveal-tooltip .image-embed{width:fit-content}
.cm-content .image-embed .image-wrapper,.cm-image-reveal-tooltip .image-embed .image-wrapper{display:flex;position:relative}
.cm-content .image-embed .image-wrapper img,.cm-image-reveal-tooltip .image-embed .image-wrapper img{border-radius:var(--image-radius)}
.cm-content .image-embed .image-wrapper img:not([width]),.cm-image-reveal-tooltip .image-embed .image-wrapper img:not([width]){width:100%}
.cm-line>.image-embed{position:relative;display:inline-flex}
.cm-line>.image-embed .image-wrapper{display:inline-flex}
.markdown-rendered img{-webkit-touch-callout:default;image-rendering:-webkit-optimize-contrast;max-width:100%}
.markdown-rendered img:not([width]){outline:none}
.internal-embed:not(.image-embed){display:block}
.internal-embed img:not([width]),.internal-embed audio,.internal-embed video{max-width:100%}
.internal-embed img{border-radius:var(--image-radius)}
.internal-embed{white-space:normal}
`;

test('a row of pictures in the note body is a compact grid of equal squares', {
  skip: !existsSync(chrome) && 'Set CHROME_BIN to run the note image layout regression',
}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jp-note-images-'));
  try {
    const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
    const embed = (src, width = 200) =>
      `<div class="image-embed internal-embed" tabindex="-1"><div class="image-wrapper"><img width="${width}" alt="" src="${src}"></div></div>`;
    const span = (src, width = 200) =>
      `<span class="internal-embed image-embed" src="Attachments/pic.png"><img width="${width}" alt="" src="${src}"></span>`;
    const pics = [
      picture(400, 100, 'tomato'), picture(100, 400, 'seagreen'),
      picture(300, 300, 'steelblue'), picture(2400, 1600, 'goldenrod'),
    ];
    const sourceView = lines => `
      <div class="markdown-source-view mod-cm6"><div class="cm-editor"><div class="cm-scroller"><div class="cm-content">${lines}</div></div></div></div>`;
    const fixture = path.join(directory, 'fixture.html');
    await writeFile(fixture, `<!doctype html><meta charset="utf-8"><style>
      :root { --image-radius: 4px; }
      body { margin: 0; font-family: sans-serif; font-size: 16px; line-height: 1.5; }
      .pane { width: 700px; }
      .pane.narrow { width: 320px; }
      /* Obsidian's own rules come first; the plugin stylesheet is loaded after them. */
      ${OBSIDIAN_CSS}
      ${css}
    </style>
    <div id="wide">
      ${sourceView(`
        <div class="cm-line">- 09:10 one picture in a sentence <img id="lone" width="200" alt="" src="${pics[2]}"> and words</div>
        <div class="cm-line jp-entry-images" id="lp-embed">${pics.map(p => embed(p)).join(' ')}</div>
        <div class="cm-line jp-entry-images" id="lp-bare">${pics.map(p => `<img width="200" alt="" src="${p}">`).join(' ')}</div>`)}
      <div class="markdown-rendered">
        <p id="rv-plain" class="jp-entry-images">${pics.map(p => `<img width="200" alt="" src="${p}">`).join(' ')}</p>
        <p id="rv-span" class="jp-entry-images">${pics.map(p => span(p)).join(' ')}</p>
        <p id="rv-lone"><img id="rv-lone-img" width="200" alt="" src="${pics[2]}"></p>
      </div>
    </div>
    <div id="narrow" class="pane narrow">
      ${sourceView(`<div class="cm-line jp-entry-images" id="narrow-row">${pics.map(p => embed(p)).join(' ')}</div>`)}
    </div>
    <script>
      const measure = id => [...document.querySelectorAll('#' + id + ' img')].map(img => {
        const r = img.getBoundingClientRect();
        return { w: r.width, h: r.height, top: r.top, left: r.left, right: r.right, bottom: r.bottom, fit: getComputedStyle(img).objectFit };
      });
      const paneWidth = id => document.getElementById(id).getBoundingClientRect().width;
      const result = {
        lone: measure('wide')[0],
        lpEmbed: measure('lp-embed'), lpBare: measure('lp-bare'),
        rvPlain: measure('rv-plain'), rvSpan: measure('rv-span'),
        rvLone: measure('rv-lone'),
        narrow: measure('narrow-row'), narrowWidth: paneWidth('narrow'),
      };
      const out = document.createElement('output'); out.id = 'measurements'; out.textContent = JSON.stringify(result); document.body.append(out);
    </script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(directory, 'profile')}`, '--dump-dom', pathToFileURL(fixture).href,
    ], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    const match = stdout.match(/<output id="measurements">([^<]+)<\/output>/);
    assert.ok(match, 'Browser must report image measurements');
    const m = JSON.parse(match[1]);
    const show = rows => rows.map(i => `${i.w}x${i.h}@${i.left},${i.top}`).join(' ');
    console.log('Note pictures:', `embed[${show(m.lpEmbed)}] bare[${show(m.lpBare)}] plain[${show(m.rvPlain)}] span[${show(m.rvSpan)}]`);

    // Every picture of a tagged row: one small square, filling it.
    for (const [name, rows] of Object.entries({ lpEmbed: m.lpEmbed, lpBare: m.lpBare, rvPlain: m.rvPlain, rvSpan: m.rvSpan })) {
      assert.equal(rows.length, 4, `${name}: four pictures`);
      for (const img of rows) {
        assert.ok(Math.abs(img.w - img.h) < 0.5, `${name}: square, got ${img.w}x${img.h}`);
        assert.ok(img.w > 0 && img.w <= 100, `${name}: small thumbnail, got ${img.w}px`);
        assert.equal(img.fit, 'cover', `${name}: fills its square`);
      }
      assert.equal(new Set(rows.map(i => Math.round(i.w))).size, 1, `${name}: one size for all`);
      // 700px of width fits four on one line: one row, about one thumbnail tall.
      assert.equal(new Set(rows.map(i => Math.round(i.top))).size, 1, `${name}: one row`);
      const height = Math.max(...rows.map(i => i.bottom)) - Math.min(...rows.map(i => i.top));
      assert.ok(height <= 110, `${name}: a row is about one thumbnail tall, got ${height}px`);
      const sorted = [...rows].sort((a, b) => a.left - b.left);
      for (let i = 1; i < sorted.length; i++) {
        assert.ok(sorted[i].left >= sorted[i - 1].right, `${name}: pictures must not overlap`);
        assert.ok(sorted[i].left - sorted[i - 1].right < 16, `${name}: pictures sit close together`);
      }
    }

    // Left alone: a picture in a sentence, and a single picture on its own.
    assert.ok(Math.abs(m.lone.w - 200) < 0.5, `a picture inside a sentence keeps its own size, got ${m.lone.w}px`);
    assert.ok(Math.abs(m.rvLone[0].w - 200) < 0.5, `a single picture keeps its own size, got ${m.rvLone[0].w}px`);

    // A narrow pane wraps to more rows instead of overflowing.
    const tops = [...new Set(m.narrow.map(i => Math.round(i.top)))].sort((a, b) => a - b);
    assert.ok(tops.length >= 2, 'a narrow pane must wrap the row');
    for (let i = 1; i < tops.length; i++) {
      const above = m.narrow.filter(p => Math.round(p.top) === tops[i - 1]);
      assert.ok(tops[i] >= Math.max(...above.map(p => p.bottom)), 'rows must not overlap');
    }
    for (const img of m.narrow) {
      assert.ok(Math.abs(img.w - img.h) < 0.5 && img.w <= 100, `narrow: still a small square, got ${img.w}x${img.h}`);
    }
  } finally {
    // mkdtemp creates this exact directory; never remove a user-supplied path.
    assert.ok(directory.startsWith(path.join(tmpdir(), 'jp-note-images-')));
    await rm(directory, { recursive: true, force: true });
  }
});
