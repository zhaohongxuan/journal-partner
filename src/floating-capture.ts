import { Component, MarkdownView, requireApiVersion, setIcon } from 'obsidian';
import { JournalCaptureView } from './capture-view';
import { t } from './i18n';
import type JournalPartnerPlugin from './main';

const POSITION_KEY = 'journal-partner:floating-capture-position';
const POPUP = '.suggestion-container, .menu, .modal-container, .popover';
const clamp = (n: number) => Math.max(0, Math.min(1, n));

type Position = { x: number; y: number };

/** The launch button and its mounted composer follow the active note viewport. */
export class FloatingCapture extends Component {
  private host = createDiv({ cls: 'jp-float-host' });
  private launch = this.host.createEl('button', { cls: 'jp-float-launch', type: 'button' });
  private panel = this.host.createDiv({ cls: 'jp-float-card' });
  private body = this.panel.createDiv();
  private composer?: ReturnType<typeof JournalCaptureView.mountComposer>;
  private view: MarkdownView | null = null;
  private paneEvents?: Component;
  private position: Position = { x: 1, y: 1 };
  private drag?: { id: number; startX: number; startY: number; start: Position; moved: boolean };
  private suppressClick = false;
  private timer?: number;
  private hovered = false;
  private pin = createEl('button', { cls: 'jp-float-pin', type: 'button' });
  private pinned = false;
  private previousFocus: HTMLElement | null = null;
  private loaded = false;

  constructor(private plugin: JournalPartnerPlugin) { super(); }

  onload() {
    this.loaded = true;
    const stored = this.loadPosition();
    if (stored && typeof stored === 'object' && 'x' in stored && 'y' in stored &&
        typeof stored.x === 'number' && Number.isFinite(stored.x) &&
        typeof stored.y === 'number' && Number.isFinite(stored.y)) {
      this.position = { x: clamp(stored.x), y: clamp(stored.y) };
    }
    this.panel.hidden = true;
    this.launch.setAttr('aria-expanded', 'false');
    setIcon(this.launch, 'feather');
    const header = this.panel.createDiv({ cls: 'jp-float-head' });
    this.panel.prepend(header);
    const title = header.createEl('strong');
    header.appendChild(this.pin);
    setIcon(this.pin, 'pin');
    this.setPinned(false);
    this.registerDomEvent(this.pin, 'click', () => {
      this.setPinned(!this.pinned);
      if (!this.pinned) this.scheduleCollapse();
    });
    const close = header.createEl('button', { cls: 'jp-float-close', type: 'button' });
    setIcon(close, 'x');
    const updateLabels = () => {
      title.setText(t('float.title'));
      this.launch.setAttr('aria-label', t('float.title'));
      this.pin.setAttr('aria-label', t('float.pin'));
      this.pin.title = t(this.pinned ? 'float.unpin' : 'float.pin');
      close.setAttr('aria-label', t('float.collapse'));
    };
    updateLabels();
    this.registerDomEvent(close, 'click', () => { if (!this.composer?.isBusy()) this.collapse(true); });
    this.registerDomEvent(this.host, 'keydown', evt => {
      if (evt.key !== 'Escape' || evt.defaultPrevented || evt.isComposing || this.panel.hidden ||
          this.drag || this.composer?.isBusy() || this.hasPopup()) return;
      evt.preventDefault();
      evt.stopPropagation();
      this.collapse(true);
    });
    this.registerDomEvent(this.host, 'pointerenter', evt => {
      if (evt.pointerType !== 'mouse') return;
      this.hovered = true;
      this.clearTimer();
      if (this.panel.hidden && !this.drag && !evt.buttons) {
        this.timer = window.setTimeout(() => this.expand(false), 150);
      }
    });
    this.registerDomEvent(this.host, 'pointerleave', evt => {
      if (evt.pointerType !== 'mouse') return;
      this.hovered = false;
      this.scheduleCollapse(true);
    });
    this.registerDomEvent(this.host, 'focusout', () => this.scheduleCollapse());
    this.registerDomEvent(this.launch, 'pointerdown', evt => {
      if (evt.button !== 0 || !evt.isPrimary) return;
      this.clearTimer();
      this.rememberFocus();
      evt.preventDefault();
      this.suppressClick = false;
      this.drag = { id: evt.pointerId, startX: evt.clientX, startY: evt.clientY, start: this.position, moved: false };
      this.launch.setPointerCapture(evt.pointerId);
    });
    this.registerDomEvent(this.launch, 'pointermove', evt => this.moveDrag(evt));
    this.registerDomEvent(this.launch, 'pointerup', evt => this.finishDrag(evt, true));
    this.registerDomEvent(this.launch, 'lostpointercapture', evt => this.finishDrag(evt, false));
    this.registerDomEvent(this.launch, 'pointercancel', evt => this.finishDrag(evt, false));
    this.registerDomEvent(this.launch, 'click', evt => {
      if (!this.suppressClick || evt.detail === 0) this.show();
      this.suppressClick = false;
    });
    const workspace = this.plugin.app.workspace;
    this.registerEvent(workspace.on('active-leaf-change', () => this.sync()));
    this.registerEvent(workspace.on('layout-change', () => { updateLabels(); this.sync(); }));
    workspace.onLayoutReady(() => this.sync());
  }

  onunload() {
    this.loaded = false;
    this.clearTimer();
    this.composer?.destroy();
    this.host.remove();
  }

  sync() {
    if (!this.loaded) return;
    const workspace = this.plugin.app.workspace;
    const view = this.plugin.settings.floatingCaptureEnabled ? workspace.getActiveViewOfType(MarkdownView) : null;
    if (view === this.view && (!view || this.host.parentElement === view.containerEl)) return;
    this.clearTimer();
    this.hovered = false;
    if (this.drag) this.position = this.drag.start;
    this.drag = undefined;
    this.previousFocus = null;
    if (this.paneEvents) this.removeChild(this.paneEvents);
    this.paneEvents = undefined;
    if (!this.pinned && !this.composer?.isBusy()) this.collapse(false);
    this.view = view;
    if (!view) { this.host.remove(); return; }
    view.containerEl.appendChild(this.host);
    this.layout();
    const events = this.paneEvents = this.addChild(new Component());
    const observer = new ResizeObserver(() => this.layout());
    observer.observe(view.contentEl);
    observer.observe(this.host);
    events.register(() => observer.disconnect());
    events.registerDomEvent(this.host.ownerDocument, 'pointerdown', evt => {
      if (this.pinned || this.panel.hidden || this.drag || this.composer?.isBusy() ||
          evt.composedPath().includes(this.host) || (evt.target as Element | null)?.closest?.(POPUP)) return;
      this.collapse(false);
    }, true);
  }

  /** Opens and focuses the composer when the active leaf is an eligible note. */
  show(): boolean {
    this.sync();
    return this.expand(true);
  }

  private expand(focus: boolean): boolean {
    if (!this.view || !this.host.isConnected || this.drag) return false;
    this.clearTimer();
    if (focus) this.rememberFocus();
    this.panel.hidden = false;
    this.launch.setAttr('aria-expanded', 'true');
    this.layout();
    this.composer ??= JournalCaptureView.mountComposer(this.plugin, this.body,
      () => { if (!this.pinned) this.collapse(this.panel.contains(this.host.ownerDocument.activeElement)); });
    if (focus) this.composer.focus();
    return true;
  }

  private rememberFocus() {
    const active = this.host.ownerDocument.activeElement;
    if (active && active !== this.host.ownerDocument.body && !this.host.contains(active)) this.previousFocus = active as HTMLElement;
  }

  private setPinned(pinned: boolean) {
    this.clearTimer();
    this.pinned = pinned;
    this.host.toggleClass('is-pinned', pinned);
    this.pin.setAttr('aria-pressed', String(pinned));
    this.pin.title = t(pinned ? 'float.unpin' : 'float.pin');
  }

  private collapse(restoreFocus: boolean) {
    this.setPinned(false);
    this.panel.hidden = true;
    this.launch.setAttr('aria-expanded', 'false');
    if (restoreFocus && this.host.isConnected) {
      const target = this.previousFocus?.isConnected ? this.previousFocus : this.launch;
      target.focus({ preventScroll: true });
    }
    this.previousFocus = null;
  }

  private clearTimer() { window.clearTimeout(this.timer); this.timer = undefined; }

  private loadPosition(): unknown {
    if (requireApiVersion('1.8.7')) {
      const position: unknown = this.plugin.app.loadLocalStorage(POSITION_KEY);
      if (position != null) return position;
    }
    try { return JSON.parse(window.localStorage.getItem(`${this.plugin.app.vault.getName()}:${POSITION_KEY}`) ?? 'null') as unknown; }
    catch { return null; }
  }

  private savePosition() {
    if (requireApiVersion('1.8.7')) this.plugin.app.saveLocalStorage(POSITION_KEY, this.position);
    else window.localStorage.setItem(`${this.plugin.app.vault.getName()}:${POSITION_KEY}`, JSON.stringify(this.position));
  }

  private hasPopup() {
    for (const el of Array.from(this.panel.querySelectorAll('.jp-tag-picker, .jp-autocomplete-popup.is-active'))) {
      if (el.getClientRects().length) return true;
    }
    return Array.from(this.host.ownerDocument.querySelectorAll(POPUP)).some(el => el.getClientRects().length > 0);
  }

  private scheduleCollapse(pointerLeft = false) {
    this.clearTimer();
    if (this.pinned || this.panel.hidden || this.hovered || this.drag) return;
    this.timer = window.setTimeout(() => {
      const doc = this.host.ownerDocument;
      if (!pointerLeft && this.host.contains(doc.activeElement)) return;
      if (this.composer?.isBusy() || this.hasPopup()) { this.scheduleCollapse(pointerLeft); return; }
      this.collapse(this.panel.contains(doc.activeElement));
    }, 320);
  }

  private moveDrag(evt: PointerEvent) {
    const drag = this.drag;
    if (!drag || drag.id !== evt.pointerId) return;
    const dx = evt.clientX - drag.startX;
    const dy = evt.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    const width = this.host.clientWidth - this.launch.offsetWidth;
    const height = this.host.clientHeight - this.launch.offsetHeight;
    this.position = {
      x: width > 0 ? clamp(drag.start.x + dx / width) : drag.start.x,
      y: height > 0 ? clamp(drag.start.y + dy / height) : drag.start.y,
    };
    this.layout();
  }

  private finishDrag(evt: PointerEvent, commit: boolean) {
    const drag = this.drag;
    if (!drag || drag.id !== evt.pointerId) return;
    this.drag = undefined;
    this.suppressClick = drag.moved || !commit;
    if (!commit) { this.position = drag.start; this.layout(); }
    else if (drag.moved) this.savePosition();
    if (this.launch.hasPointerCapture(evt.pointerId)) this.launch.releasePointerCapture(evt.pointerId);
    this.scheduleCollapse();
  }

  private layout() {
    if (!this.view) return;
    const top = this.view.contentEl.getBoundingClientRect().top - this.view.containerEl.getBoundingClientRect().top;
    this.host.setCssProps({ '--jp-float-top': `${Math.max(0, top)}px` });
    const x = this.position.x * Math.max(0, this.host.clientWidth - this.launch.offsetWidth);
    const y = this.position.y * Math.max(0, this.host.clientHeight - this.launch.offsetHeight);
    this.launch.setCssProps({ left: `${x}px`, top: `${y}px` });
    if (this.panel.hidden) return;
    const gap = 6;
    const below = y + this.launch.offsetHeight + gap;
    const above = this.position.y > 0.5;
    const panelTop = above ? 'auto' : `${below}px`;
    const panelBottom = above ? `${this.host.clientHeight - y + gap}px` : 'auto';
    this.panel.setCssProps({
      left: `${this.position.x * Math.max(0, this.host.clientWidth - this.panel.offsetWidth)}px`,
      top: panelTop,
      bottom: panelBottom,
      '--jp-float-room': `${Math.max(0, above ? y - gap : this.host.clientHeight - below)}px`,
    });
  }
}
