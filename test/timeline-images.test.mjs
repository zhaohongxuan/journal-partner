import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** A solid-colour SVG data URI of the given pixel size. */
function picture(width, height, colour) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'><rect width='100%' height='100%' fill='${colour}'/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

test('timeline pictures are small equal squares laid out in tidy rows', {
  skip: !existsSync(chrome) && 'Set CHROME_BIN to run the timeline image layout regression',
}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jp-timeline-images-'));
  try {
    const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
    // Shaped like a synced post: text line, a hard break, pictures with mixed
    // proportions and `![|300]` width hints, then the quoted block.
    const markup = `
      <p>09:29 #twitter 上海又回到熟悉的周一了 <a href="#">[↗]</a><br>
        <img id="wide" width="200" src="${picture(400, 100, 'tomato')}">
        <img id="tall" width="300" src="${picture(100, 400, 'seagreen')}">
        <img id="square" width="300" src="${picture(300, 300, 'steelblue')}">
        <img id="huge" width="300" src="${picture(2400, 1600, 'goldenrod')}">
        <img id="tiny" width="300" src="${picture(16, 16, 'slategray')}"><br>
      </p>
      <blockquote><p>quoted text</p></blockquote>
      <p><span class="internal-embed" src="Attachments/one.png"><img id="embed1" src="${picture(500, 200, 'plum')}"></span>
        <span class="internal-embed" src="Attachments/two.png"><img id="embed2" src="${picture(200, 500, 'teal')}"></span></p>
      <p><span class="internal-embed" src="Attachments/note.md">a note embed</span></p>`;
    const fixture = path.join(directory, 'fixture.html');
    await writeFile(fixture, `<!doctype html><meta charset="utf-8"><style>
      :root { --jp-tl-dot: #7c3aed; }
      body { width: 300px; margin: 0; font-family: sans-serif; font-size: 14px; line-height: 1.5; }
      ${css}
    </style><div id="bubble" class="jp-timeline-bubble">${markup}</div>
    <script>
      const bubble = document.querySelector('#bubble').getBoundingClientRect();
      const images = [...document.querySelectorAll('#bubble img')].map(img => {
        const r = img.getBoundingClientRect();
        const style = getComputedStyle(img);
        return { id: img.id, w: r.width, h: r.height, top: r.top, left: r.left, bottom: r.bottom, right: r.right,
                 fit: style.objectFit, display: style.display };
      });
      const result = {
        images,
        bubbleWidth: bubble.width,
        embeds: [...document.querySelectorAll('#bubble .internal-embed')].map(el => getComputedStyle(el).display),
      };
      const out = document.createElement('output'); out.id = 'measurements'; out.textContent = JSON.stringify(result); document.body.append(out);
    </script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(directory, 'profile')}`, '--dump-dom', pathToFileURL(fixture).href,
    ], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    const match = stdout.match(/<output id="measurements">([^<]+)<\/output>/);
    assert.ok(match, 'Browser must report image measurements');
    const measured = JSON.parse(match[1]);
    console.log('Timeline images:', measured.images.map(i => `${i.id} ${i.w}x${i.h} @${i.left},${i.top}`).join(' | '));

    assert.equal(measured.images.length, 7);
    for (const img of measured.images) {
      assert.ok(Math.abs(img.w - img.h) < 0.5, `${img.id} must be square, got ${img.w}x${img.h}`);
      assert.ok(img.w > 0 && img.w <= 100, `${img.id} must be a small thumbnail, got ${img.w}px`);
      assert.equal(img.fit, 'cover', `${img.id} must fill its square (clicking shows the full picture)`);
      assert.ok(img.right <= measured.bubbleWidth + 0.5, `${img.id} must stay inside the bubble`);
    }

    // Same size for every picture, so rows line up.
    const sizes = new Set(measured.images.map(i => Math.round(i.w)));
    assert.equal(sizes.size, 1, `all pictures must share one size, got ${[...sizes].join(', ')}`);

    // Rows: pictures on one row share a top edge, rows do not overlap, and a
    // narrow bubble wraps instead of shrinking or overflowing.
    const rows = new Map();
    for (const img of measured.images) {
      const key = [...rows.keys()].find(top => Math.abs(top - img.top) < 0.5) ?? img.top;
      rows.set(key, [...(rows.get(key) ?? []), img]);
    }
    const tops = [...rows.keys()].sort((a, b) => a - b);
    assert.ok(tops.length >= 2, 'pictures must wrap onto several rows in a narrow bubble');
    for (let i = 1; i < tops.length; i++) {
      const previous = rows.get(tops[i - 1]);
      const previousBottom = Math.max(...previous.map(p => p.bottom));
      assert.ok(tops[i] >= previousBottom, `row ${i + 1} must start below the row above it`);
    }
    for (const row of rows.values()) {
      const left = [...row].sort((a, b) => a.left - b.left);
      for (let i = 1; i < left.length; i++) {
        assert.ok(left[i].left >= left[i - 1].right, 'pictures in a row must not overlap');
        assert.ok(left[i].left - left[i - 1].right < 16, 'pictures in a row must sit close together');
      }
    }

    // Image embeds flow in the row; a note embed stays a block.
    assert.deepEqual(measured.embeds, ['inline-block', 'inline-block', 'block']);
  } finally {
    // mkdtemp creates this exact directory; never remove a user-supplied path.
    assert.ok(directory.startsWith(path.join(tmpdir(), 'jp-timeline-images-')));
    await rm(directory, { recursive: true, force: true });
  }
});
