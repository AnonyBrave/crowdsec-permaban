// Layout state module: defaults, merge rules, clamps, persistence round-trip — the pure logic the drag
// gestures drive. No DOM, no shim: layout.js is plain ES module state math, importable directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const L = await import('../public/layout.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(HERE, '..', 'public', 'index.html'), 'utf8');

// Same extraction as tests/grid.test.js: only `<th ` cells carrying a data-key, in document order.
function headerKeys(tableId) {
  const block = new RegExp(`<table id="${tableId}"[\\s\\S]*?</thead>`).exec(html)[0];
  return [...block.matchAll(/<th\s+([^>]*)>/g)]
    .map((m) => (/data-key="([^"]+)"/.exec(m[1]) ?? [])[1])
    .filter(Boolean);
}

test('Layout_DefaultsMatchIndexHtmlColumns', () => {
  assert.deepEqual(L.COL_DEFAULTS.candidatesGrid,
    ['ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'lastSeen', 'reason']);
  assert.deepEqual(L.COL_DEFAULTS.bannedGrid,
    ['ip', 'country', 'scenario', 'origin', 'events', 'bans', 'score', 'createdAt', 'expiresAt', 'autoBannedByApp']);
  // Pin the module to the page in both directions: a column added to the HTML but not the defaults (or a
  // stale default) fails here instead of shipping a grid whose render order disagrees with its headers.
  assert.deepEqual(headerKeys('candidatesGrid'), L.COL_DEFAULTS.candidatesGrid);
  assert.deepEqual(headerKeys('bannedGrid'), L.COL_DEFAULTS.bannedGrid);
});

test('Layout_CardDefaults', () => {
  assert.deepEqual(L.CARD_DEFAULTS.kpis, ['events', 'candidates', 'banned', 'issued', 'blocklist']);
  assert.deepEqual(L.CARD_DEFAULTS.charts, ['sparkline', 'recidivism', 'scenarios', 'countries']);
});

test('Layout_ClampWidthBounds', () => {
  assert.equal(L.clampWidth(30), 60);
  assert.equal(L.clampWidth(900), 600);
  assert.equal(L.clampWidth(250), 250);
  assert.equal(L.clampWidth(NaN), 60);
  assert.equal(L.clampWidth(Infinity), 600);
});

test('Layout_MergeOrderRules', () => {
  const d = L.COL_DEFAULTS.candidatesGrid;
  // Saved keys keep their relative order; the missing defaults fill the rest in their default order.
  assert.deepEqual(L.mergeOrder(['lastSeen', 'ip'], d),
    ['lastSeen', 'ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'reason']);
  // Unknown saved keys drop silently — the result is the defaults.
  assert.deepEqual(L.mergeOrder(['ip', 'ghost'], d), d);
  // Duplicate saved keys collapse to their first occurrence.
  assert.deepEqual(L.mergeOrder(['score', 'score', 'ip'], d),
    ['score', 'ip', 'country', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'lastSeen', 'reason']);
  // Garbage saved values fall back to a copy of the defaults.
  assert.deepEqual(L.mergeOrder(null, d), d);
  assert.notEqual(L.mergeOrder(null, d), d);
  assert.deepEqual(L.mergeOrder('nonsense', d), d);
  // Spec: a new default column missing from an older saved order lands at its default position — it is
  // NOT appended. (Review Focus: "missing defaults land at their default position".)
  const newer = ['ip', 'country', 'tags', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'lastSeen', 'reason'];
  const older = ['ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'lastSeen', 'reason'];
  assert.deepEqual(L.mergeOrder(older, newer), newer);
});

test('Layout_PersistenceRoundTrip', () => {
  let mem = null;
  let writtenKey = null;
  const read = () => mem;
  const write = (k, v) => { writtenKey = k; mem = v; };

  const state = {
    columns: {
      candidatesGrid: { order: ['lastSeen', 'ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount', 'firstSeen', 'reason'], widths: { ip: 320, score: 90 } },
      bannedGrid: { order: [...L.COL_DEFAULTS.bannedGrid], widths: {} },
    },
    dashboard: { kpis: [...L.CARD_DEFAULTS.kpis], charts: [...L.CARD_DEFAULTS.charts] },
  };
  L.saveLayout(write, state);
  assert.equal(writtenKey, L.LAYOUT_KEY);
  assert.deepEqual(L.loadLayout(read), state);

  // Empty, broken JSON, and wrong-shape JSON all fall back to defaults — never throw (Review Focus).
  assert.deepEqual(L.loadLayout(() => null), L.defaultLayout());
  assert.deepEqual(L.loadLayout(() => '{broken json'), L.defaultLayout());
  assert.deepEqual(
    L.loadLayout(() => JSON.stringify({ columns: { candidatesGrid: { order: 'not-an-array' } }, dashboard: 42 })),
    L.defaultLayout());

  // defaultLayout() hands out fresh copies — mutating one result never leaks into the next.
  const a = L.defaultLayout();
  a.columns.candidatesGrid.order.push('ghost');
  assert.deepEqual(L.defaultLayout().columns.candidatesGrid.order, L.COL_DEFAULTS.candidatesGrid);
});

test('Layout_ResetClearsKey', () => {
  let removed = null;
  L.resetLayout((k) => { removed = k; });
  assert.equal(removed, L.LAYOUT_KEY);
});

test('Layout_ColgroupMarkup', () => {
  // Pinned markup: one <col> per column in display order — the widthed ones carry their width, the rest
  // a bare <col> — because <col> maps positionally: emitting only the widthed keys would apply each
  // width to the wrong column. Empty when nothing is widthed (the table then stays on auto layout).
  assert.equal(
    L.applyWidthsToColgroup({ ip: 320, score: 90 }, ['ip', 'country', 'score']),
    '<colgroup><col style="width:320px"/><col/><col style="width:90px"/></colgroup>');
  assert.equal(L.applyWidthsToColgroup({}, ['ip', 'score']), '');
});
