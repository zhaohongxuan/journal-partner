import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import moment from 'moment';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/rail.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  plugins: [{
    name: 'mock-obsidian',
    setup(build) {
      build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'host' }));
      build.onLoad({ filter: /.*/, namespace: 'host' }, () => ({
        contents: 'export const setIcon = (el, icon) => { el.icon = icon; };', loader: 'js',
      }));
    },
  }],
});
const {
  FULL_LAYOUT_MIN_WIDTH, RAIL_TAG_PREVIEW_COUNT,
  renderRailCalendar, renderRailTags, resolveLayoutTier, showsRail, sortRailTags, usesVerticalNav,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

class Element {
  children = [];
  listeners = new Map();
  disabled = false;
  constructor(tag = 'div', options = {}) {
    this.tag = tag;
    this.cls = options.cls ?? '';
    this.text = options.text ?? '';
    this.attr = options.attr ?? {};
  }
  createEl(tag, options) {
    const child = new Element(tag, options);
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  empty() { this.children = []; }
  addClass(cls) { this.cls += ` ${cls}`; }
  has(cls) { return this.cls.split(' ').includes(cls); }
  setAttr(key, value) { this.attr[key] = value; }
  addEventListener(event, fn) { this.listeners.set(event, fn); }
  click() { if (!this.disabled) this.listeners.get('click')?.(); }
  find(cls) {
    return this.children.flatMap(child => [...(child.has(cls) ? [child] : []), ...child.find(cls)]);
  }
}

test('layout tiers switch at 800px and at the full-layout width', () => {
  const tier = (width, current = 'compact') => resolveLayoutTier(width, current, 800, FULL_LAYOUT_MIN_WIDTH, 60);
  assert.equal(tier(380), 'compact');
  assert.equal(tier(799), 'compact');
  assert.equal(tier(800), 'wide');
  assert.equal(tier(FULL_LAYOUT_MIN_WIDTH - 1), 'wide');
  assert.equal(tier(FULL_LAYOUT_MIN_WIDTH), 'full');
});

test('a tier is held through the dead band below its breakpoint', () => {
  const tier = (width, current) => resolveLayoutTier(width, current, 800, 1120, 60);
  assert.equal(tier(760, 'wide'), 'wide');
  assert.equal(tier(739, 'wide'), 'compact');
  assert.equal(tier(1080, 'full'), 'full');
  assert.equal(tier(1059, 'full'), 'wide');
  // Shrinking straight from full past both bands lands on compact, and a
  // full view inside the lower band keeps its columns.
  assert.equal(tier(700, 'full'), 'compact');
  assert.equal(tier(760, 'full'), 'wide');
  // The band only holds a tier; it never promotes into one.
  assert.equal(tier(760, 'compact'), 'compact');
  assert.equal(tier(1080, 'wide'), 'wide');
});

test('navigation is vertical only when asked for, and only once there is a rail', () => {
  // The default direction keeps the bar on top in every tier.
  for (const tier of ['compact', 'wide', 'full']) {
    assert.equal(usesVerticalNav(tier, 'horizontal'), false);
  }
  // A vertical navigation needs a rail, which the single-column layout lacks.
  assert.equal(usesVerticalNav('compact', 'vertical'), false);
  assert.equal(usesVerticalNav('wide', 'vertical'), true);
  assert.equal(usesVerticalNav('full', 'vertical'), true);
});

test('the rail shows for a vertical navigation, and for the full tier either way', () => {
  assert.equal(showsRail('compact', 'horizontal'), false);
  assert.equal(showsRail('compact', 'vertical'), false);
  assert.equal(showsRail('wide', 'horizontal'), false);
  assert.equal(showsRail('wide', 'vertical'), true);
  // Calendar and tags keep their column even with the navigation on top.
  assert.equal(showsRail('full', 'horizontal'), true);
  assert.equal(showsRail('full', 'vertical'), true);
});

function calendar(overrides = {}) {
  const calls = [];
  const root = new Element();
  const counts = overrides.counts ?? {};
  renderRailCalendar(root, {
    month: moment('2026-12-15'), today: moment('2026-12-15'), selected: null,
    countFor: key => counts[key] ?? 0, ...overrides,
  }, {
    selectDate: date => calls.push(date.format('YYYY-MM-DD')),
    shiftMonth: delta => calls.push(delta),
  });
  return { root, calls, days: root.find('jp-rail-cal-day'), navs: root.find('jp-rail-nav') };
}

test('calendar lays the month out on a Monday-first grid', () => {
  // 1 December 2026 is a Tuesday: one leading blank, then 31 days.
  const { root, days } = calendar();
  assert.equal(root.find('jp-rail-cal-wd').length, 7);
  assert.equal(root.find('jp-rail-cal-pad').length, 1);
  assert.deepEqual(days.map(day => day.text), Array.from({ length: 31 }, (_, i) => String(i + 1)));
  // A month starting on Sunday needs six blanks; one starting on Monday none.
  assert.equal(calendar({ month: moment('2026-11-10') }).root.find('jp-rail-cal-pad').length, 6);
  assert.equal(calendar({ month: moment('2026-06-10') }).root.find('jp-rail-cal-pad').length, 0);
  assert.equal(calendar({ month: moment('2028-02-10') }).days.length, 29);
});

test('calendar marks today, written days and the selected day', () => {
  const { days } = calendar({ counts: { '2026-12-12': 3, '2026-12-15': 8 }, selected: moment('2026-12-12') });
  assert.deepEqual(days.filter(day => day.has('has-entries')).map(day => day.text), ['12', '15']);
  assert.deepEqual(days.filter(day => day.has('is-today')).map(day => day.text), ['15']);
  assert.deepEqual(days.filter(day => day.has('is-selected')).map(day => day.text), ['12']);
  assert.equal(days[14].attr['aria-current'], 'date');
  assert.equal(days[11].attr['aria-pressed'], 'true');
});

test('future days cannot be picked and the current month cannot page forward', () => {
  const { days, navs, calls } = calendar();
  assert.deepEqual(days.filter(day => day.disabled).map(day => day.text), ['16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31']);
  days[15].click();
  days[11].click();
  navs[1].click();
  navs[0].click();
  assert.deepEqual(calls, ['2026-12-12', -1]);

  const past = calendar({ month: moment('2026-11-01') });
  assert.equal(past.days.some(day => day.disabled), false);
  past.navs[1].click();
  assert.deepEqual(past.calls, [1]);
});

const tags = n => Array.from({ length: n }, (_, i) => ({ tag: `tag${String(i).padStart(2, '0')}`, count: 100 - i }));

function tagList(data) {
  const calls = [];
  const root = new Element();
  renderRailTags(root, { tags: [], active: null, expanded: false, loading: false, ...data }, {
    selectTag: tag => calls.push(tag),
    toggleExpanded: () => calls.push('toggle'),
  });
  return { root, calls, rows: root.find('jp-rail-tag'), more: root.find('jp-rail-more') };
}

test('tags sort by use, then by name', () => {
  assert.deepEqual(
    sortRailTags([{ tag: 'b', count: 2 }, { tag: 'c', count: 9 }, { tag: 'a', count: 2 }]).map(item => item.tag),
    ['c', 'a', 'b'],
  );
});

test('a short tag list shows every tag without a fold', () => {
  const { rows, more, calls } = tagList({ tags: tags(RAIL_TAG_PREVIEW_COUNT), active: 'tag03' });
  assert.equal(rows.length, RAIL_TAG_PREVIEW_COUNT);
  assert.equal(more.length, 0);
  assert.deepEqual(rows.filter(row => row.has('is-active')).map(row => row.attr.title), ['#tag03']);
  rows[0].click();
  assert.deepEqual(calls, ['tag00']);
});

test('a long tag list folds, and keeps the active tag in view', () => {
  const folded = tagList({ tags: tags(20) });
  assert.equal(folded.rows.length, RAIL_TAG_PREVIEW_COUNT);
  folded.more[0].click();
  assert.deepEqual(folded.calls, ['toggle']);

  const active = tagList({ tags: tags(20), active: 'tag17' });
  assert.equal(active.rows.length, RAIL_TAG_PREVIEW_COUNT + 1);
  assert.equal(active.rows.at(-1).attr.title, '#tag17');
  assert.ok(active.rows.at(-1).has('is-active'));

  assert.equal(tagList({ tags: tags(20), active: 'tag17', expanded: true }).rows.length, 20);
});

test('an empty tag list says whether it is still loading', () => {
  const loading = tagList({ loading: true }).root.find('jp-rail-empty')[0].text;
  const empty = tagList({ loading: false }).root.find('jp-rail-empty')[0].text;
  assert.ok(loading.length > 0 && empty.length > 0);
  assert.notEqual(loading, empty);
});
