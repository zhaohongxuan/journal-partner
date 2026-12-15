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

// The module pulls Notice / TFile / requestUrl / setIcon from Obsidian at
// runtime; the browser fixture supplies tiny stand-ins for them.
const obsidianStub = {
  name: 'obsidian-stub',
  setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'jp-obsidian-stub' }));
    builder.onLoad({ filter: /.*/, namespace: 'jp-obsidian-stub' }, () => ({
      loader: 'js',
      contents: `
        export class Notice { constructor(message) { (globalThis.__jpNotices ||= []).push(String(message)); } }
        export class TFile { constructor(path, extension, bytes) { this.path = path; this.extension = extension; this.bytes = bytes; } }
        export const requestUrl = options => globalThis.__jpRequestUrl(options);
        export const setIcon = (el, name) => { el.setAttribute('data-icon', name); };
        globalThis.__jpObsidian = { Notice, TFile, requestUrl, setIcon };
      `,
    }));
  },
};

test('timeline card images open a lightbox and copy to the clipboard', {
  skip: !existsSync(chrome) && 'Set CHROME_BIN to run the image preview browser regression',
}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jp-image-preview-'));
  try {
    const bundle = await build({
      entryPoints: [new URL('../src/image-preview.ts', import.meta.url).pathname],
      bundle: true, format: 'iife', globalName: 'ImagePreview', write: false, logLevel: 'silent',
      plugins: [obsidianStub],
    });
    const css = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
    const fixture = path.join(directory, 'fixture.html');
    await writeFile(fixture, `<!doctype html><meta charset="utf-8"><style>
      :root { --jp-tl-dot: #7c3aed; }
      body { width: 560px; margin: 0; }
      ${css}
    </style>
    <div id="row" class="jp-timeline-entry jp-fav-row">
      <div id="bubble" class="jp-timeline-bubble">
        <p>Look at this</p>
        <span class="internal-embed" src="Attachments/pic.png"><img id="pic" alt="pic.png" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="></span>
        <!-- Port 9 refuses instantly, so the fixture never waits on the network. -->
        <img id="remote" alt="remote.png" src="http://127.0.0.1:9/remote.png">
      </div>
    </div>
    <script>
      // Obsidian patches a handful of DOM helpers onto HTMLElement; the bundle
      // only needs this one.
      HTMLElement.prototype.setCssProps = function (props) {
        for (const [key, value] of Object.entries(props)) this.style.setProperty(key, String(value));
      };
    </script>
    <script>${bundle.outputFiles[0].text}</script>
    <script>
      const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const pngBytes = Uint8Array.from(atob(pngBase64), char => char.charCodeAt(0));
      // Declared as .jpg on purpose: the copy path must re-encode non-PNG
      // blobs (clipboards only accept image/png) and still produce a PNG.
      const vaultFile = new globalThis.__jpObsidian.TFile('Attachments/pic.png', 'jpg', pngBytes);
      const app = {
        metadataCache: { getFirstLinkpathDest: (link, source) => (link === 'Attachments/pic.png' && source === 'Daily/2026-12-10.md' ? vaultFile : null) },
        vault: { readBinary: async file => file.bytes },
      };
      const clipboardWrites = [];
      const clipboardTexts = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          write: async items => { clipboardWrites.push(items); },
          writeText: async text => { clipboardTexts.push(text); },
        },
      });

      let rowClicks = 0;
      document.getElementById('row').addEventListener('click', () => { rowClicks += 1; });

      const pic = document.getElementById('pic');
      const bubble = document.getElementById('bubble');
      const result = { notices: [], errors: [] };
      const lightbox = () => document.querySelector('.jp-image-lightbox');

      (async () => {
        try {
          ImagePreview.hookUpImagePreview(app, bubble, 'Daily/2026-12-10.md');
          ImagePreview.hookUpImagePreview(app, bubble, 'Daily/2026-12-10.md');
          await new Promise(resolve => {
            if (pic.complete) { resolve(); return; }
            const timer = setTimeout(resolve, 2000);
            pic.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          result.hooked = pic.dataset.jpImageHooked;
          result.cursor = getComputedStyle(pic).cursor;
          result.resolved = ImagePreview.resolveImageFile(app, pic, 'Daily/2026-12-10.md') === vaultFile;
          result.targetFromText = ImagePreview.findImageTarget(bubble.querySelector('p')) === null;
          result.targetFromEmbed = ImagePreview.findImageTarget(bubble.querySelector('.internal-embed')) === pic;

          // Click → lightbox, without bubbling to the row's own click handler.
          pic.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          result.rowClicksAfterImage = rowClicks;
          result.lightboxOpened = lightbox() !== null;
          result.lightboxCount = document.querySelectorAll('.jp-image-lightbox').length;
          result.previewSrcMatches = lightbox()?.querySelector('.jp-image-lightbox-img')?.getAttribute('src') === pic.getAttribute('src');
          result.toolbarButtons = Array.from(lightbox().querySelectorAll('.jp-image-lightbox-btn')).map(b => b.getAttribute('data-icon'));

          // Click the preview → zoomed, scrollable figure.
          const preview = lightbox().querySelector('.jp-image-lightbox-img');
          preview.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          result.zoomedClass = lightbox().classList.contains('is-zoomed');
          result.zoomWidth = preview.style.width;
          preview.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          result.unzoomedWidth = preview.style.width;
          result.stillOpenAfterToggle = lightbox() !== null;

          // Esc closes it.
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          result.closedByEscape = lightbox() === null;

          // Copy → clipboard gets an image/png ClipboardItem, built from the
          // vault bytes and re-encoded.
          await ImagePreview.copyImageToClipboard(app, pic, 'Daily/2026-12-10.md');
          result.clipboardWrites = clipboardWrites.length;
          const item = clipboardWrites[0]?.[0];
          const types = item ? Array.from(item.types) : [];
          result.clipboardTypes = types;
          if (item && types.includes('image/png')) {
            const blob = await item.getType('image/png');
            result.blobType = blob.type;
            result.blobSize = blob.size;
          }
          result.notices = (globalThis.__jpNotices || []).slice();

          // Copy link → remote images hand over their URL, vault images have
          // no link at all (so the menu never offers the action for them).
          const remote = document.getElementById('remote');
          result.remoteUrl = ImagePreview.resolveRemoteImageUrl(remote);
          result.vaultUrl = ImagePreview.resolveRemoteImageUrl(pic);
          result.linkCopied = await ImagePreview.copyImageLinkToClipboard(remote);
          result.linkCopiedForVault = await ImagePreview.copyImageLinkToClipboard(pic);
          result.clipboardTexts = clipboardTexts.slice();
          result.notices = (globalThis.__jpNotices || []).slice();
        } catch (error) {
          result.errors.push(String(error && error.stack || error));
        }
        const output = document.createElement('output');
        output.id = 'measurements';
        output.textContent = JSON.stringify(result);
        document.body.append(output);
      })();
    </script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--allow-file-access-from-files', '--virtual-time-budget=15000',
      `--user-data-dir=${path.join(directory, 'profile')}`, '--dump-dom', pathToFileURL(fixture).href,
    ], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    const match = stdout.match(/<output id="measurements">([^<]+)<\/output>/);
    assert.ok(match, `Browser must report image preview results. Output tail: ${stdout.slice(-400)}`);
    const result = JSON.parse(match[1].replace(/&quot;/g, '"'));
    console.log('Image preview:', result);
    assert.deepEqual(result.errors, [], 'image preview flow must not throw');
    assert.equal(result.hooked, 'true', 'images must be hooked for preview');
    assert.equal(result.cursor, 'zoom-in', 'hooked images must advertise the zoom cursor');
    assert.equal(result.resolved, true, 'embed src must resolve to the vault file');
    assert.equal(result.targetFromText, true, 'non-image targets must not be treated as images');
    assert.equal(result.targetFromEmbed, true, 'the embed wrapper must resolve to its image');
    assert.equal(result.rowClicksAfterImage, 0, 'image clicks must not reach the row handler');
    assert.equal(result.lightboxOpened, true, 'clicking an image must open the preview');
    assert.equal(result.lightboxCount, 1, 'repeated hooking must not stack lightboxes');
    assert.equal(result.previewSrcMatches, true, 'the preview must show the clicked image');
    assert.deepEqual(result.toolbarButtons, ['copy', 'x'], 'the lightbox offers copy + close');
    assert.equal(result.zoomedClass, true, 'clicking the preview zooms it');
    assert.match(result.zoomWidth, /^\d+px$/, 'zooming sets an explicit width');
    assert.equal(result.unzoomedWidth, '', 'zooming out restores the fitted size');
    assert.equal(result.stillOpenAfterToggle, true, 'toggling zoom must not close the preview');
    assert.equal(result.closedByEscape, true, 'Escape must close the preview');
    assert.equal(result.clipboardWrites, 1, 'copying writes exactly one clipboard item');
    assert.deepEqual(result.clipboardTypes, ['image/png'], 'the clipboard entry must be a PNG');
    assert.equal(result.blobType, 'image/png');
    assert.ok(result.blobSize > 0, 'the clipboard PNG must not be empty');
    assert.ok(result.notices.some(note => /Image copied/i.test(note)), `expected a copy confirmation, got ${JSON.stringify(result.notices)}`);
    assert.equal(result.remoteUrl, 'http://127.0.0.1:9/remote.png', 'remote images expose their URL');
    assert.equal(result.vaultUrl, null, 'vault images have no shareable link');
    assert.equal(result.linkCopied, true, 'copying a remote image link succeeds');
    assert.equal(result.linkCopiedForVault, false, 'vault images copy no link and stay silent');
    assert.deepEqual(result.clipboardTexts, ['http://127.0.0.1:9/remote.png'], 'the URL lands on the clipboard');
    assert.ok(result.notices.some(note => /Image link copied/i.test(note)), `expected a link confirmation, got ${JSON.stringify(result.notices)}`);
  } finally {
    // mkdtemp creates this exact directory; never remove a user-supplied path.
    assert.ok(directory.startsWith(path.join(tmpdir(), 'jp-image-preview-')));
    await rm(directory, { recursive: true, force: true });
  }
});
