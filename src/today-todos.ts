import { App, Component, Editor, MarkdownRenderer, MarkdownView, Notice, TAbstractFile, TFile, moment, setIcon } from 'obsidian';
import { appHasDailyNotesPluginLoaded, createDailyNote, getAllDailyNotes, getDailyNote } from 'obsidian-daily-notes-interface';
import type { JournalPartnerSettings } from './section';
import { addPlanningTodo, parseDailyTodos, deleteDailyTodo, DailyTodo, setDailyTodoCompleted, setDailyTodoText } from './todos';
import { t } from './i18n';

/** Today’s or this week’s tasks, backed by their source daily notes. */
export class TodayTodos extends Component {
  private readonly el: HTMLElement;
  private readonly contentEl: HTMLElement;
  private readonly addInput: HTMLInputElement;
  private readonly addButton: HTMLButtonElement;
  private readonly addForm: HTMLFormElement;
  private composerOpen = false;
  private addToggle: HTMLButtonElement | null = null;
  private timer: number | null = null;
  private generation = 0;
  private closed = false;
  private day = '';
  private period: 'today' | 'week' = 'today';
  private watchedPaths = new Set<string>();
  private snapshot = '';
  private busy = false;
  private completedVisibility: boolean | null = null;
  private defaultCompletedVisibility: boolean | undefined;
  private timelineTasksVisibility: boolean | null = null;
  private defaultTimelineTasksVisibility: boolean | undefined;
  private renderScope: Component | null = null;
  private editing: { file: TFile; dateKey: string; lineIndex: number; open: () => void } | null = null;
  /** Toolbar quick toggle: false folds the whole card away without touching settings. */
  private cardVisible = true;

  constructor(
    private readonly app: App,
    parent: HTMLElement,
    private readonly settings: () => JournalPartnerSettings,
    private readonly onTasksChanged: () => void = () => {},
  ) {
    super();
    this.el = parent.createDiv({ cls: 'jp-today-todos' });
    this.contentEl = this.el.createDiv({ cls: 'jp-todo-content' });
    const form = this.addForm = this.el.createEl('form', { cls: 'jp-todo-add-form' });
    form.hide();
    this.addInput = form.createEl('input', {
      cls: 'jp-todo-add-input', attr: { type: 'text' },
    });
    this.addButton = form.createEl('button', {
      cls: 'jp-todo-add-button', attr: { type: 'submit' },
    });
    setIcon(this.addButton, 'plus');
    let composing = false;
    this.addInput.addEventListener('compositionstart', () => { composing = true; });
    this.addInput.addEventListener('compositionend', () => { composing = false; });
    this.addInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.isComposing || composing)) event.preventDefault();
      if (event.key === 'Escape' && !composing && !this.busy) {
        event.preventDefault();
        this.setComposerOpen(false);
        this.addToggle?.focus();
      }
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!composing) void this.addTodo();
    });
    this.el.hide();
  }

  onload(): void {
    this.closed = false;
    this.completedVisibility = null;
    this.defaultCompletedVisibility = undefined;
    this.timelineTasksVisibility = null;
    this.defaultTimelineTasksVisibility = undefined;
    this.registerEvent(this.app.vault.on('modify', file => {
      if (this.watchedPaths.has(file.path) || this.day !== this.today()) this.scheduleRefresh();
    }));
    // A new or renamed note can enter the selected date range.
    const onFileChange = (file: TAbstractFile): void => {
      if (file instanceof TFile && file.extension === 'md') this.scheduleRefresh();
    };
    this.registerEvent(this.app.vault.on('create', onFileChange));
    this.registerEvent(this.app.vault.on('delete', onFileChange));
    this.registerEvent(this.app.vault.on('rename', onFileChange));
    this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
      if (info.file && this.watchedPaths.has(info.file.path)) this.scheduleRefresh();
    }));
    const doc = this.el.ownerDocument;
    this.registerDomEvent(doc, 'visibilitychange', () => {
      if (doc.visibilityState === 'visible') this.refreshNow();
    });
    const win = doc.defaultView;
    if (win) this.registerDomEvent(win, 'focus', () => this.refreshNow());
    this.registerInterval(window.setInterval(() => {
      if (this.day !== this.today()) this.refreshNow();
    }, 30_000));
    this.refreshNow();
  }

  onunload(): void {
    this.closed = true;
    this.generation++;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.clearRenderedContent();
    this.el.remove();
  }

  /** Settings and manual refreshes apply without rebuilding the capture view. */
  refreshNow(): void {
    if (this.closed) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    void this.render(++this.generation);
  }

  /**
   * Show or hide the whole card from outside (the timeline toolbar's quick
   * toggle). A hidden card reads nothing and keeps its own visibility
   * overrides, so showing it again restores exactly what the user had.
   */
  setCardVisible(visible: boolean): void {
    if (this.closed || this.cardVisible === visible) return;
    this.cardVisible = visible;
    this.refreshNow();
  }

  private today(): string {
    return moment().format('YYYY-MM-DD');
  }

  private scheduleRefresh(): void {
    if (this.closed || !this.settings().todoEnabled) return;
    this.generation++;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.refreshNow(), 150);
  }

  /** Prefer a live buffer so unsaved edits are never replaced by an old disk copy. */
  private findEditor(file: TFile): Editor | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file?.path === file.path) return active.editor;
    let editor: Editor | null = null;
    this.app.workspace.iterateAllLeaves(leaf => {
      if (!editor && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) {
        editor = leaf.view.editor;
      }
    });
    return editor;
  }

  private clearRenderedContent(): void {
    if (this.renderScope) this.removeChild(this.renderScope);
    this.renderScope = null;
    this.contentEl.empty();
  }

  private paintHeader(remaining = 0): void {
    this.clearRenderedContent();
    const head = this.contentEl.createDiv({ cls: 'jp-todo-head' });
    setIcon(head.createSpan({ cls: 'jp-todo-icon' }), 'list-todo');
    head.createSpan({ cls: 'jp-todo-title', text: t('todo.title') });
    head.createSpan({ cls: 'jp-todo-count', text: String(remaining) });
    const periods = head.createDiv({ cls: 'jp-todo-period', attr: { role: 'group', 'aria-label': t('todo.period') } });
    for (const period of ['today', 'week'] as const) {
      const button = periods.createEl('button', {
        cls: 'jp-todo-period-button', text: t(period === 'week' ? 'todo.week' : 'todo.today'),
        attr: { type: 'button', 'aria-pressed': String(this.period === period) },
      });
      button.addEventListener('click', () => {
        if (this.period === period) return;
        this.period = period;
        this.refreshNow();
      });
    }
    const actions = head.createDiv({ cls: 'jp-todo-head-actions' });
    const showCompleted = this.showCompleted();
    const visibilityLabel = t(showCompleted ? 'todo.hideCompleted' : 'todo.showCompleted');
    const visibility = actions.createEl('button', {
      cls: 'jp-todo-visibility-toggle',
      attr: { type: 'button', 'aria-label': visibilityLabel, title: visibilityLabel, 'aria-pressed': String(showCompleted) },
    });
    visibility.disabled = this.busy;
    setIcon(visibility, showCompleted ? 'eye' : 'eye-off');
    visibility.addEventListener('click', () => this.toggleCompletedVisibility());
    const includeTimelineTasks = this.includeTimelineTasks();
    const timelineLabel = t(includeTimelineTasks ? 'todo.hideTimelineTasks' : 'todo.showTimelineTasks');
    const timeline = actions.createEl('button', {
      cls: 'jp-todo-timeline-toggle',
      attr: { type: 'button', 'aria-label': timelineLabel, title: timelineLabel, 'aria-pressed': String(includeTimelineTasks) },
    });
    timeline.disabled = this.busy;
    setIcon(timeline, 'history');
    timeline.addEventListener('click', () => {
      if (this.closed || this.busy) return;
      this.timelineTasksVisibility = !this.includeTimelineTasks();
      this.refreshNow();
    });
    this.addToggle = actions.createEl('button', {
      cls: 'jp-todo-add-toggle',
      attr: { type: 'button', 'aria-label': t('todo.add'), title: t('todo.add'), 'aria-expanded': String(this.composerOpen) },
    });
    this.addToggle.disabled = this.busy || !appHasDailyNotesPluginLoaded();
    setIcon(this.addToggle, 'plus');
    this.addToggle.addEventListener('click', () => {
      if (!this.busy) this.setComposerOpen(!this.composerOpen);
    });

  }

  /** A card-local override; changing the global default starts a new override. */
  private showCompleted(): boolean {
    const defaultValue = this.settings().todoShowCompleted;
    if (this.defaultCompletedVisibility !== defaultValue) {
      this.defaultCompletedVisibility = defaultValue;
      this.completedVisibility = null;
    }
    return this.completedVisibility ?? defaultValue;
  }

  private includeTimelineTasks(): boolean {
    const defaultValue = this.settings().todoIncludeTimelineTasks;
    if (this.defaultTimelineTasksVisibility !== defaultValue) {
      this.defaultTimelineTasksVisibility = defaultValue;
      this.timelineTasksVisibility = null;
    }
    return this.timelineTasksVisibility ?? defaultValue;
  }

  private toggleCompletedVisibility(): void {
    if (this.closed || this.busy) return;
    this.completedVisibility = !this.showCompleted();
    this.refreshNow();
  }

  private setComposerOpen(open: boolean): void {
    this.composerOpen = open;
    if (open) this.addForm.show();
    else this.addForm.hide();
    this.addToggle?.setAttr('aria-expanded', String(open));
    if (open) this.addInput.focus();
  }

  private async render(generation: number): Promise<void> {
    const settings = this.settings();
    if (!settings.todoEnabled) {
      this.completedVisibility = null;
      this.timelineTasksVisibility = null;
      this.snapshot = '';
      this.clearRenderedContent();
      this.el.hide();
      return;
    }
    if (!this.cardVisible) {
      // Force a repaint on the next show: the content is gone but the
      // snapshot would otherwise still match the unchanged note.
      this.snapshot = '';
      this.clearRenderedContent();
      this.el.hide();
      return;
    }
    this.el.show();
    this.addInput.placeholder = t('todo.addPlaceholder');
    this.addInput.setAttr('aria-label', t('todo.addPlaceholder'));
    this.addButton.setAttr('aria-label', t('todo.add'));
    this.addButton.setAttr('title', t('todo.add'));
    this.addInput.disabled = this.busy || !appHasDailyNotesPluginLoaded();
    this.addButton.disabled = this.addInput.disabled;
    const day = this.today();
    if (this.day !== day) {
      this.completedVisibility = null;
      this.timelineTasksVisibility = null;
    }
    this.day = day;
    const { todoStartHeading: start, todoEndHeading: end } = settings;
    const showCompleted = this.showCompleted();
    const includeTimelineTasks = this.includeTimelineTasks();
    try {
      const available = appHasDailyNotesPluginLoaded();
      const index = available ? getAllDailyNotes() : null;
      const date = moment(day, 'YYYY-MM-DD');
      const weekly = this.period === 'week';
      if (weekly) date.startOf('isoWeek');
      const files: { dateKey: string; file: TFile }[] = [];
      for (let i = 0; index && i < (weekly ? 7 : 1); i++, date.add(1, 'day')) {
        const file = getDailyNote(date, index);
        if (file) files.push({ dateKey: date.format('YYYY-MM-DD'), file });
      }
      this.watchedPaths = new Set(files.map(({ file }) => file.path));
      const parseSettings = { ...settings, todoIncludeTimelineTasks: includeTimelineTasks };
      const groups = await Promise.all(files.map(async ({ dateKey, file }) => {
        const content = this.findEditor(file)?.getValue() ?? await this.app.vault.cachedRead(file);
        return { dateKey, file, todos: parseDailyTodos(content, parseSettings) };
      }));
      if (this.closed || generation !== this.generation) return;
      const snapshot = JSON.stringify([day, this.period, groups.map(g => [g.dateKey, g.file.path, g.todos]), start, end, showCompleted, includeTimelineTasks,
        settings.targetHeading, settings.headingLevel, settings.timestampPattern, settings.language, available, this.busy,
        this.editing ? [this.editing.file.path, this.editing.lineIndex] : null]);
      if (snapshot === this.snapshot) return;
      this.snapshot = snapshot;
      const remaining = groups.reduce((sum, g) => sum + g.todos.filter(todo => !todo.completed).length, 0);
      this.paintHeader(remaining);
      const hasTasks = groups.some(g => g.todos.length > 0);
      if (!hasTasks || (!showCompleted && !remaining)) {
        const emptyLabel = hasTasks ? 'todo.allDone' : weekly ? 'todo.emptyWeek' : files.length ? 'todo.empty' : 'todo.noNote';
        this.contentEl.createDiv({ cls: 'jp-todo-empty', text: t(available ? emptyLabel : 'notice.dailyNotesRequired') });
        return;
      }
      const scope = this.addChild(new Component());
      this.renderScope = scope;
      const list = this.contentEl.createDiv({ cls: 'jp-todo-list' });
      const renders: Promise<void>[] = [];
      for (const { dateKey, file, todos } of groups) {
        const visible = todos.filter(todo => showCompleted || !todo.completed);
        if (!visible.length) continue;
        if (weekly) list.createDiv({ cls: 'jp-todo-day', text: dateKey });
        for (const todo of visible) renders.push(this.renderRow(list, scope, day, dateKey, file, todo));
      }
      await Promise.all(renders);
    } catch (err) {
      if (this.closed || generation !== this.generation) return;
      console.error('[Journal Partner] reading TODOs failed', err);
      this.snapshot = '';
      this.paintHeader();
      this.contentEl.createDiv({ cls: 'jp-todo-empty', text: t('todo.readFailed') });
    }
  }

  private async renderRow(list: HTMLElement, scope: Component, day: string, dateKey: string, file: TFile, todo: DailyTodo): Promise<void> {
    const row = list.createDiv({ cls: `jp-todo-row${todo.completed ? ' is-done' : ''}${todo.source === 'journal' ? ' jp-todo-row--timeline' : ''}` });
    const checkTarget = row.createEl('label', { cls: 'jp-todo-check-target' });
    const checkbox = checkTarget.createEl('input', {
      cls: 'jp-todo-checkbox',
      attr: { type: 'checkbox', 'aria-label': todo.text || t('todo.untitled') },
    });
    checkbox.checked = todo.completed;
    checkbox.disabled = this.busy;
    checkbox.addEventListener('change', () => {
      void this.setCompleted(file, day, dateKey, todo, checkbox.checked);
    });
    if (todo.source === 'journal') {
      const source = `${t('todo.timelineSource')} · ${todo.timestamp ?? ''}`;
      const badge = row.createSpan({ cls: 'jp-todo-source', attr: { title: source, 'aria-label': source, role: 'img' } });
      setIcon(badge, 'history');
    }
    const body = row.createDiv({ cls: 'jp-todo-text' });
    if (this.isEditing(file, todo)) {
      this.renderEditor(body, row, scope, day, dateKey, file, todo);
      return;
    }
    body.empty();
    const text = body.createDiv({ cls: 'jp-todo-body' });
    if (todo.source === 'journal') text.setAttr('title', todo.text || t('todo.untitled'));
    const edit = row.createEl('button', {
      cls: 'jp-todo-edit-button',
      attr: { type: 'button', 'aria-label': t('todo.edit'), title: t('todo.edit') },
    });
    edit.disabled = this.busy;
    setIcon(edit, 'pencil');
    edit.addEventListener('click', () => {
      if (!this.busy) this.toEdit(file, dateKey, todo, () => edit.focus());
    });
    const del = row.createEl('button', {
      cls: 'jp-todo-delete-button',
      attr: { type: 'button', 'aria-label': t('todo.delete'), title: t('todo.delete') },
    });
    del.disabled = this.busy;
    setIcon(del, 'x');
    del.addEventListener('click', () => {
      if (!this.busy) void this.deleteTodo(file, day, dateKey, todo);
    });
    await MarkdownRenderer.render(this.app, todo.text || t('todo.untitled'), text, file.path, scope);
  }

  private isEditing(file: TFile, todo: DailyTodo): boolean {
    const editing = this.editing;
    return !!editing && editing.file.path === file.path && editing.lineIndex === todo.lineIndex;
  }

  private toEdit(file: TFile, dateKey: string, todo: DailyTodo, reopen: () => void): void {
    if (this.closed || this.busy) return;
    this.editing = { file, dateKey, lineIndex: todo.lineIndex, open: reopen };
    this.refreshNow();
  }

  /** Inline editor replaces the rendered text; only the task's own words are rewritten on save. */
  private renderEditor(
    body: HTMLElement, row: HTMLElement, scope: Component, day: string, dateKey: string, file: TFile, todo: DailyTodo,
  ): void {
    body.empty();
    row.addClass('jp-todo-row--editing');
    const form = body.createEl('form', { cls: 'jp-todo-edit-form' });
    const input = form.createEl('textarea', {
      cls: 'jp-todo-edit-input',
      attr: { rows: '1', 'aria-label': t('todo.edit') },
    });
    input.value = todo.text;
    const cancel = form.createEl('button', {
      cls: 'jp-todo-edit-cancel', attr: { type: 'button', 'aria-label': t('todo.cancel'), title: t('todo.cancel') },
    });
    setIcon(cancel, 'x');
    const save = form.createEl('button', {
      cls: 'jp-todo-edit-save', attr: { type: 'button', 'aria-label': t('todo.save'), title: t('todo.save') },
    });
    setIcon(save, 'check');

    let composing = false;
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; });
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !composing) {
        event.preventDefault();
        this.cancelEdit();
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !composing) {
        event.preventDefault();
        void this.saveText(file, day, dateKey, todo, input.value);
      }
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!composing) void this.saveText(file, day, dateKey, todo, input.value);
    });
    cancel.addEventListener('click', () => { if (!this.busy) this.cancelEdit(); });
    save.addEventListener('click', () => { if (!this.busy) void this.saveText(file, day, dateKey, todo, input.value); });
    input.focus();
    input.select?.();
  }

  private cancelEdit(): void {
    const open = this.editing?.open;
    this.editing = null;
    this.refreshNow();
    open?.();
  }

  private async saveText(
    file: TFile, day: string, dateKey: string, todo: DailyTodo, value: string,
  ): Promise<void> {
    if (this.busy || this.closed || !this.settings().todoEnabled) return;
    const text = value.trim();
    if (!text || text === todo.text) {
      this.cancelEdit();
      return;
    }
    const settings = { ...this.settings(), todoIncludeTimelineTasks: this.includeTimelineTasks() };
    // Reject blank or multi-line text before touching the note or showing busy state.
    if (!/[^\s\u2028\u2029]/.test(text) || /[\r\n\u2028\u2029]/.test(text)) {
      new Notice(t('todo.writeFailed'));
      return;
    }
    this.busy = true;
    this.el.querySelectorAll<HTMLInputElement>('.jp-todo-checkbox').forEach(el => { el.disabled = true; });
    try {
      if (day !== this.today() || getDailyNote(moment(dateKey, 'YYYY-MM-DD'), getAllDailyNotes())?.path !== file.path) {
        throw new Error(t('todo.changed'));
      }
      const editor = this.findEditor(file);
      if (editor) {
        const content = editor.getValue();
        const next = setDailyTodoText(content, todo, text, settings);
        if (next !== content) {
          let offset = 0;
          while (content[offset] === next[offset]) offset++;
          let end = content.length;
          while (end > offset && content[end - 1] === next[next.length - (content.length - end + 1)]) end--;
          editor.replaceRange(next.slice(offset, next.length - (content.length - end)), editor.offsetToPos(offset), editor.offsetToPos(end));
        }
      } else {
        await this.app.vault.process(file, content => setDailyTodoText(content, todo, text, settings));
      }
      this.editing = null;
      if (!this.closed) this.onTasksChanged();
    } catch (err) {
      console.error('[Journal Partner] updating today TODO text failed', err);
      new Notice(t('todo.writeFailed'));
    } finally {
      this.busy = false;
      this.snapshot = '';
      this.refreshNow();
    }
  }

  private async addTodo(): Promise<void> {
    const text = this.addInput.value.trim();
    if (!text || this.busy || this.closed || !this.settings().todoEnabled) return;
    if (!appHasDailyNotesPluginLoaded()) return;
    const day = this.today();
    const { todoStartHeading: start, todoEndHeading: end } = this.settings();
    this.busy = true;
    this.addInput.disabled = true;
    this.addButton.disabled = true;
    this.el.querySelectorAll<HTMLInputElement>('.jp-todo-checkbox').forEach(el => { el.disabled = true; });
    try {
      // Validate before creating a daily note so invalid settings create nothing.
      addPlanningTodo('', text, start, end);
      const date = moment();
      const file = getDailyNote(date, getAllDailyNotes()) ?? await createDailyNote(date);
      if (this.closed || day !== this.today()) return;
      const editor = this.findEditor(file);
      if (editor) {
        const content = editor.getValue();
        const next = addPlanningTodo(content, text, start, end);
        let offset = 0;
        while (offset < content.length && content[offset] === next[offset]) offset++;
        editor.replaceRange(next.slice(offset, offset + next.length - content.length), editor.offsetToPos(offset));
      } else {
        await this.app.vault.process(file, content => addPlanningTodo(content, text, start, end));
      }
      if (!this.closed) {
        this.addInput.value = '';
        this.setComposerOpen(false);
        this.addToggle?.focus();
      }
    } catch (err) {
      console.error('[Journal Partner] adding today TODO failed', err);
      if (!this.closed) new Notice(t('todo.writeFailed'));
    } finally {
      this.busy = false;
      this.snapshot = '';
      if (!this.closed) {
        this.addInput.disabled = false;
        this.addButton.disabled = false;
        this.refreshNow();
        if (this.composerOpen) this.addInput.focus();
      }
    }
  }

  private async setCompleted(
    file: TFile, day: string, dateKey: string, todo: DailyTodo, completed: boolean,
  ): Promise<void> {
    if (this.busy || this.closed || !this.settings().todoEnabled) return;
    const settings = { ...this.settings(), todoIncludeTimelineTasks: this.includeTimelineTasks() };
    this.busy = true;
    this.el.querySelectorAll<HTMLInputElement>('.jp-todo-checkbox').forEach(el => { el.disabled = true; });
    try {
      // A page left open across midnight must never edit yesterday as today.
      if (day !== this.today() || getDailyNote(moment(dateKey, 'YYYY-MM-DD'), getAllDailyNotes())?.path !== file.path) {
        throw new Error(t('todo.changed'));
      }
      const editor = this.findEditor(file);
      if (editor) {
        const content = editor.getValue();
        const next = setDailyTodoCompleted(content, todo, completed, settings);
        // The parser guarantees that only the checkbox character can change.
        // Let Obsidian persist the editor normally; preserve its undo history.
        if (next !== content) {
          let offset = 0;
          while (content[offset] === next[offset]) offset++;
          editor.replaceRange(next[offset], editor.offsetToPos(offset), editor.offsetToPos(offset + 1));
        }
      } else {
        // process() validates against the latest file contents atomically.
        await this.app.vault.process(file, content => setDailyTodoCompleted(content, todo, completed, settings));
      }
      if (!this.closed) this.onTasksChanged();
    } catch (err) {
      console.error('[Journal Partner] updating today TODO failed', err);
      new Notice(t('todo.writeFailed'));
    } finally {
      this.busy = false;
      this.snapshot = '';
      this.refreshNow();
    }
  }

  /**
   * Delete one task line from the daily note. Mirrors {@link setCompleted}:
   * revalidates against a fresh parse inside the guarded updater, prefers the
   * live editor buffer to preserve undo history, and falls back to atomic
   * `vault.process()` when the note isn't open.
   */
  private async deleteTodo(
    file: TFile, day: string, dateKey: string, todo: DailyTodo,
  ): Promise<void> {
    if (this.busy || this.closed || !this.settings().todoEnabled) return;
    const settings = { ...this.settings(), todoIncludeTimelineTasks: this.includeTimelineTasks() };
    this.busy = true;
    this.el.querySelectorAll<HTMLInputElement>('.jp-todo-checkbox').forEach(el => { el.disabled = true; });
    this.el.querySelectorAll<HTMLButtonElement>('.jp-todo-delete-button').forEach(el => { el.disabled = true; });
    try {
      // A page left open across midnight must never edit the wrong day.
      if (day !== this.today() || getDailyNote(moment(dateKey, 'YYYY-MM-DD'), getAllDailyNotes())?.path !== file.path) {
        throw new Error(t('todo.changed'));
      }
      const editor = this.findEditor(file);
      if (editor) {
        const content = editor.getValue();
        const next = deleteDailyTodo(content, todo, settings);
        if (next !== content) {
          // Locate the single removed span via common prefix/suffix.
          let start = 0;
          while (start < next.length && next[start] === content[start]) start++;
          let end = 0;
          while (end < next.length && next[next.length - 1 - end] === content[content.length - 1 - end]) end++;
          editor.replaceRange('', editor.offsetToPos(start), editor.offsetToPos(content.length - end));
        }
      } else {
        await this.app.vault.process(file, content => deleteDailyTodo(content, todo, settings));
      }
      if (!this.closed) {
        this.onTasksChanged();
        new Notice(t('todo.deleted'));
      }
    } catch (err) {
      console.error('[Journal Partner] deleting today TODO failed', err);
      new Notice(t('todo.writeFailed'));
    } finally {
      this.busy = false;
      this.snapshot = '';
      this.refreshNow();
    }
  }
}
