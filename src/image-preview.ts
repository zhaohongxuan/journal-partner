/**
 * Image preview + copy for images rendered inside the plugin's own cards.
 *
 * Obsidian only wires click-to-zoom and "Copy image" into its markdown views.
 * Entries rendered with `MarkdownRenderer.render` into a custom view get a
 * plain `<img>`: clicking it does nothing and the plugin's own context menu
 * swallows the native one, so the image can neither be enlarged nor copied.
 * This module restores both.
 */

import { Notice, TFile, requestUrl, setIcon } from 'obsidian';
import type { App } from 'obsidian';

import { t } from './i18n';

/** Refuse to push absurdly large files through the clipboard. */
const MAX_COPY_BYTES = 20 * 1024 * 1024;

/** Timeout for remote image downloads, in ms. */
const REMOTE_TIMEOUT = 15000;

/** The one open lightbox, so opening another replaces the previous one. */
let activeLightbox: { close: () => void } | null = null;

/**
 * The image a pointer event landed on, if any.
 *
 * Used by the timeline's context menu to decide whether to offer the image
 * actions (preview / copy) on top of the usual entry actions.
 */
export function findImageTarget(target: EventTarget | null): HTMLImageElement | null {
  const node = target as Node | null;
  if (!node || node.nodeType !== 1) return null;
  const element = node as Element;
  if (element.tagName === 'IMG') return element as HTMLImageElement;
  const direct = element.closest('img');
  if (direct) return direct;
  // A right-click can land on the `![[…]]` wrapper rather than the picture
  // itself; audio / video embeds have no <img> and stay untouched.
  return element.closest('.internal-embed')?.querySelector('img') ?? null;
}

/** Best-effort MIME type for a vault file extension. */
function mimeForExtension(extension: string): string {
  const ext = extension.toLowerCase();
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'jpg') return 'image/jpeg';
  return `image/${ext}`;
}

/**
 * The vault file behind a rendered image, when it has one.
 *
 * Obsidian renders `![[note.png]]` (and vault-relative `![](note.png)`) as an
 * `<img>` whose `src` is an `app://` resource URL; the original path survives
 * on the wrapping `.internal-embed` element.
 */
export function resolveImageFile(app: App, img: HTMLImageElement, sourcePath: string): TFile | null {
  const embed = img.closest('.internal-embed');
  const candidates = [
    embed?.getAttribute('src'),
    embed?.getAttribute('data-src'),
    img.getAttribute('data-src'),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    // Wikilinks may carry a display alias (`path|300`) or a heading (`path#x`).
    const link = raw.split('|')[0].split('#')[0].trim();
    if (!link || /^https?:\/\//i.test(link)) continue;
    const file = app.metadataCache.getFirstLinkpathDest(link, sourcePath);
    if (file instanceof TFile) return file;
  }
  return null;
}

/**
 * The http(s) URL behind a rendered image, or `null` when the image lives in
 * the vault (those only have a path, not a shareable link).
 */
export function resolveRemoteImageUrl(img: HTMLImageElement): string | null {
  const candidates = [
    img.currentSrc,
    img.src,
    img.getAttribute('src'),
    img.closest('.internal-embed')?.getAttribute('src'),
    img.closest('.internal-embed')?.getAttribute('data-src'),
  ];
  for (const raw of candidates) {
    if (raw && /^https?:\/\//i.test(raw)) return raw;
  }
  return null;
}

/**
 * Copy a remote image's URL to the clipboard.
 *
 * Returns `false` without any feedback for vault images — they have no link
 * to share, so the menu never offers this action for them.
 */
export async function copyImageLinkToClipboard(img: HTMLImageElement): Promise<boolean> {
  const url = resolveRemoteImageUrl(img);
  if (!url) return false;
  try {
    await navigator.clipboard.writeText(url);
    new Notice(t('image.linkCopied'));
    return true;
  } catch (err) {
    console.error('[Journal Partner] copy image link failed', err);
    new Notice(t('image.linkFailed', { msg: err instanceof Error ? err.message : String(err) }));
    return false;
  }
}

/** Read the bytes behind a rendered image as a Blob. */
async function loadImageBlob(app: App, img: HTMLImageElement, sourcePath: string): Promise<Blob> {
  const file = resolveImageFile(app, img, sourcePath);
  if (file) {
    const bytes = await app.vault.readBinary(file);
    return new Blob([bytes], { type: mimeForExtension(file.extension) });
  }

  const src = img.currentSrc || img.src;
  if (!src) throw new Error(t('image.notFound'));

  if (/^https?:\/\//i.test(src)) {
    // `requestUrl` goes through Obsidian's own client, so remote images don't
    // need CORS headers (and the resulting Blob can't taint a canvas).
    let timer: number | undefined;
    try {
      const response = await Promise.race([
        requestUrl({ url: src }),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(new Error(t('image.timeout'))), REMOTE_TIMEOUT);
        }),
      ]);
      if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
      return new Blob([response.arrayBuffer], { type: response.headers['content-type'] || 'image/png' });
    } finally {
      window.clearTimeout(timer);
    }
  }

  // `app://` / `capacitor://` resource URLs served by Obsidian itself.
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.blob();
}

/**
 * Re-encode any image Blob as PNG.
 *
 * Browsers only accept `image/png` for clipboard writes, and going through a
 * canvas also normalises SVG / WebP / GIF (first frame) into something the
 * receiving app can paste.
 */
async function toPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error(t('image.decodeFailed')));
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth || image.width;
    canvas.height = image.naturalHeight || image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error(t('image.decodeFailed'));
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(png => (png ? resolve(png) : reject(new Error(t('image.decodeFailed')))), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Put the image behind `img` on the clipboard.
 *
 * `clipboard.write` is called before any `await` and receives the PNG as a
 * promise, which keeps the user gesture alive in WebKit.
 */
export async function copyImageToClipboard(
  app: App, img: HTMLImageElement, sourcePath: string,
): Promise<void> {
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      throw new Error(t('image.copyUnsupported'));
    }
    const png = loadImageBlob(app, img, sourcePath).then(blob => {
      if (blob.size > MAX_COPY_BYTES) throw new Error(t('image.tooLarge'));
      return toPngBlob(blob);
    });
    // Some WebViews reject the clipboard write before consuming the promise;
    // attach a handler so a failure never surfaces as an unhandled rejection.
    void png.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    new Notice(t('image.copied'));
  } catch (err) {
    console.error('[Journal Partner] copy image failed', err);
    new Notice(t('image.copyFailed', { msg: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * Open a full-screen preview of `img`.
 *
 * Click the image to toggle between "fit to screen" and a zoomed, scrollable
 * view; click the backdrop or press Esc to close.
 */
export function openImageLightbox(app: App, img: HTMLImageElement, sourcePath: string): void {
  activeLightbox?.close();

  const doc = img.ownerDocument;
  const root = doc.createElement('div');
  root.className = 'jp-image-lightbox';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', t('image.preview'));

  const backdrop = doc.createElement('div');
  backdrop.className = 'jp-image-lightbox-backdrop';
  root.appendChild(backdrop);

  const toolbar = doc.createElement('div');
  toolbar.className = 'jp-image-lightbox-toolbar';
  root.appendChild(toolbar);

  const makeButton = (icon: string, label: string, action: () => void): HTMLButtonElement => {
    const button = doc.createElement('button');
    button.className = 'jp-image-lightbox-btn';
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
    setIcon(button, icon);
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      action();
    });
    toolbar.appendChild(button);
    return button;
  };
  makeButton('copy', t('image.copy'), () => void copyImageToClipboard(app, img, sourcePath));
  const closeButton = makeButton('x', t('image.close'), () => close());

  const figure = doc.createElement('figure');
  figure.className = 'jp-image-lightbox-figure';
  root.appendChild(figure);

  const preview = doc.createElement('img');
  preview.className = 'jp-image-lightbox-img';
  preview.src = img.currentSrc || img.src;
  preview.alt = img.alt || '';
  figure.appendChild(preview);

  let zoomed = false;
  const applyZoom = (): void => {
    root.classList.toggle('is-zoomed', zoomed);
    if (!zoomed) {
      preview.setCssProps({ width: '' });
      return;
    }
    // Show at least twice the fitted size so small images are worth zooming,
    // and cap it so a 6000px photo stays navigable by scrolling.
    const fitted = preview.getBoundingClientRect().width || img.getBoundingClientRect().width;
    const natural = preview.naturalWidth || fitted;
    const width = Math.min(Math.max(natural, fitted * 2), fitted * 4);
    preview.setCssProps({ width: `${Math.round(width)}px` });
  };

  let closed = false;
  const handle = { close: () => close() };
  function close(): void {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKey, true);
    root.remove();
    if (activeLightbox === handle) activeLightbox = null;
  }
  function onKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  preview.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    zoomed = !zoomed;
    applyZoom();
  });
  preview.addEventListener('load', () => { if (zoomed) applyZoom(); });
  backdrop.addEventListener('click', () => close());
  // Swallow clicks on the chrome so they never reach the timeline row below.
  root.addEventListener('click', event => event.stopPropagation());
  doc.addEventListener('keydown', onKey, true);

  doc.body.appendChild(root);
  activeLightbox = handle;
  closeButton.focus();
}

/**
 * Make every image inside `el` open the lightbox on click.
 *
 * Safe to call repeatedly: each image is hooked at most once.
 */
export function hookUpImagePreview(app: App, el: HTMLElement, sourcePath: string): void {
  el.querySelectorAll('img').forEach(img => {
    if (img.dataset.jpImageHooked === 'true') return;
    img.dataset.jpImageHooked = 'true';
    img.classList.add('jp-zoomable-image');
    img.addEventListener('click', event => {
      // Rows (e.g. favorites) may have their own click behaviour — an image
      // click means "look at this picture", never "open the daily note".
      event.preventDefault();
      event.stopPropagation();
      openImageLightbox(app, img, sourcePath);
    });
  });
}
