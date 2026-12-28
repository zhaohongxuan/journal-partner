import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Exercise real main.onload(), loadSettings(), activateCaptureView(), and the
// startup lifecycle. Only host registration and the capture UI are replaced.
class Plugin {
  cleanups = [];
  views = new Map();
  constructor(app) { this.app = app; }
  async loadData() { return this.app.saved; }
  register(cleanup) { this.cleanups.push(cleanup); }
  addChild(child) { child.load?.(); this.cleanups.push(() => child.unload?.()); return child; }
  removeChild(child) { child.unload?.(); }
  registerEvent(ref) { if (ref && typeof ref.off === 'function') this.cleanups.push(() => ref.off()); }
  unload() { for (const cleanup of this.cleanups) cleanup(); }
  registerView(type, factory) { this.views.set(type, factory); }
  registerEditorExtension() {}
  registerEditorSuggest() {}
  registerMarkdownPostProcessor() {}
  registerDomEvent() {}
  addSettingTab() {}
  addCommand() {}
  addRibbonIcon() {}
  registerObsidianProtocolHandler() {}
}
class CaptureView {
  focusRequests = [];
  cardRequests = [];
  /** How many more times the view reports "composer not mounted yet". */
  notReady = 0;
  draft = { text: 'unsaved capture draft' };
  constructor(leaf, plugin) { this.leaf = leaf; this.plugin = plugin; }
  focusInputOnOpen(request) { this.focusRequests.push(request); }
  beginCard(prefill) {
    this.cardRequests.push(prefill);
    if (this.notReady > 0) { this.notReady--; return false; }
    return true;
  }
}
const host = globalThis.__jpStartupViewTest = {
  Plugin,
  CaptureView,
  Platform: { isMobile: false },
  Base: class {},
};
globalThis.window ??= {};
globalThis.window.setTimeout ??= (...args) => setTimeout(...args);
globalThis.document ??= { body: { classList: { toggle() {}, add() {}, remove() {} }, toggleClass() {}, addClass() {}, removeClass() {} }, documentElement: { style: { setProperty() {}, removeProperty() {} } } };

const { outputFiles } = await build({
  entryPoints: [new URL('../src/main.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{
    name: 'startup-host',
    setup(build) {
      build.onResolve({ filter: /^(obsidian|obsidian-daily-notes-interface|\.\/capture-view|\.\/mention-suggest)$/ }, args => ({
        path: args.path, namespace: 'startup-host',
      }));
      build.onLoad({ filter: /.*/, namespace: 'startup-host' }, args => {
        if (args.path === './capture-view') return { contents: `
          export const CAPTURE_VIEW_TYPE = 'journal-partner-capture';
          export const HOME_VIEW_TYPE = 'journal-partner-home';
          export const JournalCaptureView = globalThis.__jpStartupViewTest.CaptureView;
          export const JournalHomeView = globalThis.__jpStartupViewTest.CaptureView;
        ` };
        if (args.path === './mention-suggest') return { contents: 'export class MentionSuggest {}' };
        if (args.path === 'obsidian-daily-notes-interface') return { contents: `
          export const appHasDailyNotesPluginLoaded = () => false;
          export const createDailyNote = () => {};
          export const getAllDailyNotes = () => ({});
          export const getDailyNote = () => undefined;
        ` };
        return { contents: `
          const host = globalThis.__jpStartupViewTest;
          export const Plugin = host.Plugin;
          export const Platform = host.Platform;
          export const PluginSettingTab = host.Base;
          export const FuzzySuggestModal = host.Base;
          export const App = host.Base, ButtonComponent = host.Base,
            DropdownComponent = host.Base, ExtraButtonComponent = host.Base,
            MarkdownView = host.Base, Modal = host.Base, Notice = host.Base, Setting = host.Base,
            TFile = host.Base, TFolder = host.Base, TextComponent = host.Base;
          export const moment = () => {}, setIcon = () => {}, requestUrl = () => {};
        ` };
      });
    },
  }],
});
const { default: JournalPartnerPlugin } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

async function setup({ saved, restored = false, dock = 'editor', mobile = false } = {}) {
  host.Platform.isMobile = mobile;
  const state = { ready: [], leaves: [], revealed: [], rightRequests: 0, editorRequests: 0, tabRequests: 0, setStates: [], detached: [], workspaceEvents: [] };
  const rightSplit = {};
  let plugin;
  const makeLeaf = parent => {
    const leaf = {
      parent,
      detach() { state.detached.push(leaf); },
      async setViewState(viewState) {
        state.setStates.push(viewState);
        leaf.type = viewState.type;
        leaf.view = plugin.views.get(viewState.type)(leaf);
        state.leaves.push(leaf);
      },
    };
    return leaf;
  };
  const workspace = {
    rightSplit,
    on(name, callback) { state.workspaceEvents.push([name, callback]); return { off() {} }; },
    onLayoutReady(callback) { state.ready.push(callback); },
    getLeavesOfType(type) {
      assert.ok(['journal-partner-capture', 'journal-partner-home'].includes(type));
      return state.leaves.filter(leaf => leaf.type === type);
    },
    async revealLeaf(leaf) { state.revealed.push(leaf); },
    getRightLeaf(split) { assert.equal(split, false); state.rightRequests++; return makeLeaf(rightSplit); },
    getLeaf(newLeaf) {
      if (newLeaf === 'tab') state.tabRequests++;
      else { assert.equal(newLeaf, true); state.editorRequests++; }
      return makeLeaf({});
    },
  };
  plugin = new JournalPartnerPlugin({ workspace, saved });
  // Avoid CSS and CodeMirror rendering; the startup paths remain real.
  plugin.applyCSSVariables = () => {};
  plugin.createEditorExtensions = () => [];
  let restoredView;
  if (restored) {
    const leaf = makeLeaf(dock === 'right' ? rightSplit : {});
    restoredView = leaf.view = new CaptureView(leaf, plugin);
    leaf.type = 'journal-partner-capture';
    state.leaves.push(leaf);
  }
  await plugin.onload();
  const ready = async () => {
    for (const callback of state.ready) callback();
    // Layout callbacks intentionally return void; flush reveal/setViewState and
    // the startup helper's promise rejection handler without wall-clock waits.
    await Promise.resolve();
    await Promise.resolve();
  };
  return { plugin, state, restoredView, ready };
}

test('real plugin onload registers a layout callback and defaults startup to disabled', async () => {
  const { plugin, state, ready } = await setup();
  assert.equal(plugin.settings.openOnStartup, false);
  assert.equal(state.ready.length, 1);
  assert.equal(state.leaves.length, 0);
  await ready();
  assert.equal(state.leaves.length, 0);
  assert.equal(state.rightRequests + state.editorRequests, 0);
  assert.deepEqual(state.revealed, []);
});

for (const [dock, mobile, mobileOpenInSidebar] of [
  ['editor', false, false], ['right', false, false],
  ['editor', true, true], ['right', true, false],
]) {
  test(`startup preserves restored ${dock} view and draft (mobile=${mobile}, sidebar=${mobileOpenInSidebar})`, async () => {
    const { state, restoredView, ready } = await setup({
      restored: true, dock, mobile, saved: { openOnStartup: true, mobileOpenInSidebar },
    });
    const draft = restoredView.draft;
    const leaf = state.leaves[0];
    assert.deepEqual(state.revealed, []);
    assert.deepEqual(restoredView.focusRequests, []);
    await ready();
    await ready();
    assert.deepEqual(state.revealed, [leaf]);
    assert.deepEqual(restoredView.focusRequests, [true]);
    assert.equal(leaf.view, restoredView);
    assert.equal(leaf.view.draft, draft);
    assert.equal(draft.text, 'unsaved capture draft');
    assert.deepEqual(state.detached, []);
    assert.deepEqual(state.setStates, []);
    assert.equal(state.rightRequests + state.editorRequests, 0);
    assert.equal(state.leaves.length, 1);
  });
}

for (const mobile of [false, true]) {
  test(`startup creates exactly one capture leaf across repeated ready notifications (mobile=${mobile})`, async () => {
    const { plugin, state, ready } = await setup({ mobile, saved: { openOnStartup: true, mobileOpenInSidebar: false } });
    assert.equal(state.leaves.length, 0);
    // Fire twice before asynchronous leaf setup completes, then once afterwards.
    state.ready[0]();
    await ready();
    await ready();
    assert.equal(state.leaves.length, 1);
    assert.equal(state.rightRequests, mobile ? 0 : 1);
    assert.equal(state.editorRequests, mobile ? 1 : 0);
    assert.deepEqual(state.setStates, [{ type: 'journal-partner-capture', active: true }]);
    const leaf = state.leaves[0];
    assert.equal(leaf.view.plugin, plugin);
    assert.deepEqual(state.revealed, [leaf]);
    assert.deepEqual(leaf.view.focusRequests, [true]);
    assert.deepEqual(state.detached, []);
  });
}

test('unloading the real plugin before layout ready prevents view creation and reveal', async () => {
  const { plugin, state, ready } = await setup({ saved: { openOnStartup: true } });
  plugin.unload();
  await ready();
  assert.equal(state.leaves.length, 0);
  assert.equal(state.rightRequests + state.editorRequests, 0);
  assert.deepEqual(state.revealed, []);
});

test('desktop keeps a capture view the user moved out of the sidebar', async () => {
  const { plugin, state, restoredView } = await setup({ restored: true, dock: 'editor' });
  const leaf = state.leaves[0];
  await plugin.activateCaptureView();
  assert.deepEqual(state.detached, []);
  assert.deepEqual(state.revealed, [leaf]);
  assert.equal(leaf.view, restoredView);
  assert.equal(leaf.view.draft.text, 'unsaved capture draft');
  assert.equal(state.rightRequests + state.editorRequests, 0);
});

test('mobile still relocates a capture view that is in the wrong pane', async () => {
  const { plugin, state } = await setup({ restored: true, dock: 'editor', mobile: true, saved: { mobileOpenInSidebar: true } });
  const leaf = state.leaves[0];
  await plugin.activateCaptureView();
  assert.deepEqual(state.detached, [leaf]);
  assert.equal(state.rightRequests, 1);
});

test('home view opens in one main-area tab next to the sidebar view', async () => {
  const { plugin, state } = await setup({ restored: true, dock: 'right' });
  await plugin.activateHomeView();
  await plugin.activateHomeView();
  assert.equal(state.tabRequests, 1);
  assert.deepEqual(state.setStates, [{ type: 'journal-partner-home', active: true }]);
  assert.deepEqual(state.leaves.map(leaf => leaf.type), ['journal-partner-capture', 'journal-partner-home']);
  assert.deepEqual(state.detached, []);
  assert.deepEqual(state.leaves[1].view.focusRequests, [true, true]);
});

test('the ribbon target setting picks the surface on desktop only', async () => {
  const desktop = await setup({ saved: { desktopOpenTarget: 'home' } });
  await desktop.plugin.openDefaultView();
  assert.equal(desktop.state.tabRequests, 1);
  assert.equal(desktop.state.rightRequests, 0);

  const fallback = await setup({ saved: { desktopOpenTarget: 'elsewhere' } });
  assert.equal(fallback.plugin.settings.desktopOpenTarget, 'sidebar');
  await fallback.plugin.openDefaultView();
  assert.equal(fallback.state.rightRequests, 1);
  assert.equal(fallback.state.tabRequests, 0);

  const mobile = await setup({ mobile: true, saved: { desktopOpenTarget: 'home' } });
  await mobile.plugin.openDefaultView();
  assert.equal(mobile.state.tabRequests, 0);
  assert.equal(mobile.state.editorRequests, 1);
});

test('X sync is off by default and stays on for users who already set a username', async () => {
  assert.equal((await setup()).plugin.settings.twitterEnabled, false);
  assert.equal((await setup({ saved: { twitterHandle: 'hank_zhao' } })).plugin.settings.twitterEnabled, true);
  // An explicit choice is never overridden by the migration.
  assert.equal((await setup({ saved: { twitterHandle: 'hank_zhao', twitterEnabled: false } })).plugin.settings.twitterEnabled, false);
});

test('a stored X sync day count is clamped into the allowed range', async () => {
  assert.equal((await setup({ saved: { twitterSyncDays: 99 } })).plugin.settings.twitterSyncDays, 14);
  assert.equal((await setup({ saved: { twitterSyncDays: 0 } })).plugin.settings.twitterSyncDays, 1);
  assert.equal((await setup({ saved: { twitterSyncDays: 'x' } })).plugin.settings.twitterSyncDays, 1);
});

test('beginCard asks the surface it opened, until that view is ready', async () => {
  const { plugin, state } = await setup({ restored: true, dock: 'right', saved: { desktopOpenTarget: 'home' } });
  await plugin.activateHomeView();
  const [sidebar, home] = state.leaves;
  home.view.notReady = 2;

  await plugin.beginCard({ content: '选中的文字', source: '某笔记' });

  assert.equal(home.view.cardRequests.length, 3, 'asked again while the composer was not mounted');
  assert.deepEqual(home.view.cardRequests[0], { content: '选中的文字', source: '某笔记' });
  assert.deepEqual(sidebar.view.cardRequests, [], 'the other open view is left alone');
});

test('beginCard does nothing while card notes are switched off', async () => {
  const { plugin, state } = await setup({ saved: { cardsEnabled: false } });
  await plugin.beginCard();
  assert.equal(state.leaves.length, 0);
  assert.equal(state.rightRequests + state.editorRequests + state.tabRequests, 0);
});
