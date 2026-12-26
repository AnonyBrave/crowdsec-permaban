// The page's own code, executed in Node under a minimal DOM shim — no browser. `public/app.js` runs as it does for a user:
// its imports resolve, `renderCycle` draws the charts into elements, and everything that gets produced is checked from the
// strings app.js writes (bars, numbers, shortened scenario labels). A name used without importing (ReferenceError) shows up
// here as a crash on module load, and guard() behaviour is proved by injecting failures — so one broken chart can never
// blank out cards + charts + grids at once. Mock LAPI + real `server.js`, no network beyond localhost.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mockLapi, isoHoursFromNow, alert, decision } from './lapi-mock.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_JS = path.join(HERE, '..', 'server.js');
const APP_JS = new URL('../public/app.js', import.meta.url);
const HTML = fs.readFileSync(path.join(HERE, '..', 'public', 'index.html'), 'utf8');

const ALERT_IP = '203.0.1.13';   // 3 expired seed bans → recidivist candidate; recent alerts keep the series short

// Mock LAPI (the shared one, tests/lapi-mock.js): two alerts landing on the same day of the store (one prefixed
// vendor scenario on another IP, one plain on ALERT_IP) → positive bar + quiet stubs; three expired seed bans make
// ALERT_IP a recidivist candidate. POST ban appends a live decision, exactly as server.test.js does: the app-ban
// becomes an ACTIVE decision only when the next pull delivers it, so a cycle that bans shows the tag in Candidates
// (no row in Banned), and the NEXT cycle renders the Unban row. That two-cycle shape is what renderCycle has to
// survive, and inventing "banned immediately" here would test a state production never sends.
const renderMock = () => mockLapi({
  machine: 'u', password: 'p', bouncerKey: 'bk',
  alerts: [
    alert(1, isoHoursFromNow(-48), { scenario: 'crowdsecurity:sshd-max', events_count: 300, source: { ip: '198.51.100.7', cn: 'US' } }),
    alert(2, isoHoursFromNow(-48), { scenario: 'ssh:bfs', events_count: 50, source: { ip: ALERT_IP, cn: 'US' } }),
  ],
  expired: [10, 11, 12].map((id) => decision(id, ALERT_IP, '-24h', { scenario: 'crowdsecurity/ssh-bf', origin: 'crowdsec' })),
});

const waitFor = async (fn, ms, msg) => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(msg);
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function startServer(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_JS], {
    env: { ...process.env, PERMABAN_DATA_DIR: dataDir, PERMABAN_PORT: '0', PERMABAN_START_PAUSED: '1',
      // No network in these tests (localhost mock only): the imported list stays off, exactly as a compose deployment
      // can keep it off. The pipeline's own blocklist flows are tested offline through its fetcher seam.
      PERMABAN_BLOCKLIST_ENABLED: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', (c) => { out += c; });
  const port = await waitFor(() => Number(/listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1] ?? null), 8000, 'the server never started listening');
  return { child, port };
}

// ── DOM shim: elements created on demand, innerHTML / viewBox recorded for assertions ──────────────
const SVG_IDS = [...HTML.matchAll(/<svg id="([^"]+)"/g)].map((m) => m[1]);   // <svg> hosts (donut, sparkline) in the real page

function makeShim() {
  const els = {};
  const mk = (id) => ({
    id, innerHTML: '', textContent: '', value: '', checked: false, disabled: false, className: '', dataset: {},
    namespaceURI: SVG_IDS.includes(id) ? 'http://www.w3.org/2000/svg' : undefined,   // guard() picks its hint style on this
    attrs: {}, viewBox: null, listeners: {}, classList: { add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = v; if (k === 'viewBox') this.viewBox = v; },
    getAttribute(k) { return this.attrs[k]; }, hasAttribute() { return false; },
    querySelectorAll() { return []; }, querySelector() { return null; }, addEventListener(t, f) { this.listeners[t] = f; },
  });
  const document = {
    getElementById: (id) => (els[id] ??= mk(id)),
    querySelectorAll: () => [],
    addEventListener: (t, f) => {},          // app.js wires profile-modal close on the document itself
  };
  const eventSources = [];
  class FakeEventSource { constructor(url) { this.url = url; eventSources.push(this); } addEventListener(t, f) { (this.handlers ??= {})[t] = f; } close() {} }
  // The shim keeps every instance the page constructed: `handlers` records what was wired where, which is exactly what
  // app.js's rebind seam (`__testRebindEventSource`) needs in order to hand a test a fresh, inspectable EventSource.
  return { els, document, FakeEventSource, eventSources };
}

const attrsOf = (raw) => Object.fromEntries([...raw.matchAll(/(\w+)="([\d.]+)"/g)].map((m) => [m[1], Number(m[2])]));
const NUM = new Intl.NumberFormat('en-US');

async function runUi() {   // shim + server: install globals, import the page's module; the test drives the cycles itself
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perma-render-'));
  const mock = await renderMock();
  const { child, port } = await startServer(dir, { PERMABAN_LAPI_URL: mock.url, PERMABAN_LAPI_MACHINE: 'u', PERMABAN_LAPI_PASSWORD: 'p', PERMABAN_LAPI_BOUNCER_KEY: 'bk' });

  const realFetch = globalThis.fetch;
  const { els, document, FakeEventSource, eventSources } = makeShim();
  globalThis.document = document;
  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = (p, opts) => realFetch(`http://127.0.0.1:${port}${p}`, opts);

  const app = await import(APP_JS);   // module init runs loadState() through the shim — imports must resolve for real. Node
  // caches an ES module per resolved specifier, so only the FIRST runUi in this process gets its own page instance: every
  // later one receives the cached module whose `es` and state belong to that first shim. The tests below therefore drive
  // cycles through the *server* (which is fresh each time) and reach the page's SSE handlers through app.js's own seam,
  // which re-runs the shipped wiring against whatever globals are installed now.
  return {
    els, dir, child, mock, app,
    es: () => {                     // a function on purpose, resolved at call time. The page wires its SSE handlers once, in
    // module scope; the seam below (and this accessor) point at the *rebuilt* instance, so read it from the probe the
    // rebind returns instead of the list built during init — that one belongs to the cached import.
      const next = app.__testRebindEventSource?.();
      assert.ok(next, 'app.js no longer exposes the seam that rebinds its SSE handlers');
      return next;
    },
    refresh: () => realFetch(`http://127.0.0.1:${port}/api/refresh`, { method: 'POST' }).then((r) => r.json()),
    render: (snap) => app.renderCycle(snap),
    guard: (hostId, fn) => app.guard(hostId, fn),   // the exported seam, same one a browser page ignores
    cleanup() { globalThis.fetch = realFetch; },
  };
}

const countRows = (html) => (html.match(/<tr/g) ?? []).length;   // rows are <tr> strings app.js joins into the tbody

test('Ui_Render_AppDrawsChartsAndStripsPrefixesInShimDom', async () => {
  const { els, dir, child, mock, refresh, render, cleanup } = await runUi();
  try {
    // Cycle A: ALERT_IP is auto-banned (US is foreign → permanent). The app tag lands in Candidates; the next pull has not
    // listed the new decision yet, so Banned stays empty — pinning that here keeps both grids honest about cycle order.
    const snapA = await refresh(); render(snapA);
    assert.equal(snapA.connected, true, 'the cycle ran against the mock Web UI');
    assert.ok(els.candidateRows.innerHTML.includes(ALERT_IP) && els.candidateRows.innerHTML.includes('banned by app'),
      `cycle A candidate row is not the auto-banned verdict: ${els.candidateRows.innerHTML.slice(0, 260)}`);
    assert.equal(countRows(els.bannedRows.innerHTML), snapA.banned.length, 'Banned shows rows the snapshot did not send (cycle A)');

    // Cycle B lists that ban back, so this is what a user actually looks at: charts and grids compare with snapB.
    const snapB = await refresh(); render(snapB);

    // The sparkline as app.js writes it: bars standing on the axis, numbers above them, every day present.
    const svg = els.sparkline;
    assert.equal(svg.viewBox, /<svg id="sparkline" viewBox="([^"]+)"/.exec(HTML)[1], 'rendered box ≠ declared box');
    const rects = [...svg.innerHTML.matchAll(/<rect[^>]*>/g)].map((m) => ({ ...attrsOf(m[0]), raw: m[0] }));   // fill stays a string
    assert.equal(rects.length, snapB.dashboard.dailyEvents.length, 'a day of the window has no bar in the DOM');

    const pos = rects.filter((r) => r.raw.includes('fill="#4ac1ff"')), zeros = rects.filter((r) => r.raw.includes('fill="#6a7078"'));
    assert.ok(pos.length >= 1 && zeros.length >= 1, 'the window must show both a real day and quiet days');
    for (const r of pos) assert.ok(r.height >= 6 && r.height <= 50 && r.y + r.height <= Number(svg.viewBox.split(' ')[3]), `positive bar ${JSON.stringify({ y: r.y, height: r.height })} is not visible`);
    for (const r of zeros) assert.ok(r.height <= 2, `zero-day stub ${r.height} draws as a bar`);

    // Every day prints its own number, paired with its bar in the order charts.js emits them (bars, then labels).
    const valYs = [...svg.innerHTML.matchAll(/<text x="[\d.]+" y="([\d.]+)" class="val">/g)].map((m) => Number(m[1]));
    assert.equal(valYs.length, rects.length, 'a day without its printed number');
    for (let i = 0; i < rects.length; i++) {   // SVG text y is a baseline: the number body sits above it
      assert.ok(rects[i].y > valYs[i] + 3, `day ${i}: number baseline inside its bar`);
      assert.ok(valYs[i] >= 9 && valYs[i] <= Number(svg.viewBox.split(' ')[3]) - 8, `number at y=${valYs[i]} can clip at any width`);
    }

    const printed = [...svg.innerHTML.matchAll(/class="val">([^<]*)<\/text>/g)].map((m) => m[1]);
    assert.deepEqual(printed, snapB.dashboard.dailyEvents.map((d) => NUM.format(d.events)), 'printed numbers do not match the store');   // app.js formats en-US grouped, the shim keeps that

    // Top-scenario rows: shortened labels, full name only in the tooltip.
    const rows = els.topScenarios.innerHTML;
    assert.ok(rows.includes('>sshd-max<'), `shortScenario did not reach the DOM: ${rows.slice(0, 200)}`);
    assert.ok(rows.includes('title="crowdsecurity:sshd-max"'), 'the full scenario name is missing from its tooltip');
    assert.ok(!/>crowdsecurity/.test(rows), 'a row label still shows the vendor prefix');

    // Grids after cycle B: rows mirror exactly what the snapshot sends, and the issued ban is now an Unban row.
    assert.equal(countRows(els.candidateRows.innerHTML), snapB.candidates.length, `cycle B candidate rows ≠ snapshot (${snapB.candidates.length} sent)`);
    assert.ok(snapB.banned.some((b) => b.ip === ALERT_IP) && els.bannedRows.innerHTML.includes(ALERT_IP),
      'the ban issued in cycle A never reached the Banned grid');
    assert.ok(els.bannedRows.innerHTML.includes('Unban'), `Banned row has no Unban control: ${els.bannedRows.innerHTML.slice(0, 260)}`);

    assert.ok(SVG_IDS.length >= 2, 'the page declares the svg hosts guard() handles');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A section that throws shows a hint line in its own host and the rest of the cycle stays rendered —
// this is what turned "chart crashed" into "the whole dashboard went blank".
test('Ui_Render_GuardIsolatesAFailingSection', async () => {
  const { els, dir, child, mock, refresh, render, guard, cleanup } = await runUi();
  try {
    const snapA = await refresh(); render(snapA);             // issue the ban first …
    const snapB = await refresh();                            // … then cycle B is the state with an Unban row

    const broken = JSON.parse(JSON.stringify(snapB));
    broken.dashboard.topScenarios = null;                     // a snapshot shape change is enough to make it throw
    render(broken);

    assert.ok(els.topScenarios.innerHTML.includes('failed to render'), `the failing row section shows nothing: ${els.topScenarios.innerHTML.slice(0, 160)}`);
    const bars = [...els.sparkline.innerHTML.matchAll(/<rect[^>]*>/g)];   // the chart rendered before it keeps its bars
    assert.ok(bars.length === snapB.dashboard.dailyEvents.length, `a crash in top scenarios blanked the sparkline (${bars.length} bars)`);

    // Everything after the crash still renders: cards, countries chart, both grids.
    assert.ok(els.topCountries.innerHTML.includes('<div'), 'the countries grid stopped behind the crashed scenario rows');
    assert.equal(countRows(els.candidateRows.innerHTML), snapB.candidates.length, 'candidate rows stopped rendering behind a crashed chart');
    assert.ok(els.bannedRows.innerHTML.includes(ALERT_IP) && els.bannedRows.innerHTML.includes('Unban'), 'the Banned grid stopped rendering behind a crashed chart');

    // guard() picks an svg-text hint for <svg> hosts (namespaceURI comes from index.html's markup).
    els.sparkline.innerHTML = '';
    guard('sparkline', () => { throw new Error('boom'); });
    assert.ok(els.sparkline.innerHTML.includes('<text') && els.sparkline.innerHTML.includes('chart unavailable: boom'), 'svg hint is not svg text');

    // A div host gets the div hint, and the crash is reported to the console (the user sees a reason, not a blank box).
    els.topScenarios.innerHTML = '';
    guard('topScenarios', () => { throw new Error('boom'); });
    assert.ok(els.topScenarios.innerHTML.includes('<div') && els.topScenarios.innerHTML.includes('failed to render — boom'), 'div hint is not div markup');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// "Opening the page shows nothing — I have to click Refresh now." The load path is `loadState()` against `/api/state`; if
// that answer carries no snapshot, cards/charts/grids stay empty until the next poll pushes an SSE frame. This runs the
// real function with a wiped DOM: the strings it produces are exactly what a fresh tab paints, no click, no SSE frame.
test('Ui_LoadStatePaintsTheDashboardWithoutARefreshClick', async () => {
  const ui = await runUi();
  const { els, dir, child, mock, app, refresh, cleanup } = ui;
  try {
    const snap = await refresh();                       // the server now has a last-cycle snapshot in `/api/state`
    for (const e of Object.values(els)) {               // wipe the DOM: this load sees what a brand-new page sees
      e.innerHTML = ''; e.textContent = ''; e.viewBox = null;
    }

    await app.loadState();                              // module init + the function a browser runs on load

    const rects = [...els.sparkline.innerHTML.matchAll(/<rect[^>]*>/g)];
    assert.equal(rects.length, snap.dashboard.dailyEvents.length, `load drew ${rects.length} bars, not every day of the window`);
    assert.ok(els.statTotal.textContent !== '' && els.statCandidates.textContent !== '', 'the cards stayed empty on load');
    assert.equal(els.status.textContent, 'Connected', `status after load: "${els.status.textContent}" — a fresh page looked disconnected`);
    assert.ok(els.topScenarios.innerHTML.includes('<div') && els.candidateRows.innerHTML.includes('<tr'),
      'top scenarios / candidates did not render from the state snapshot alone');
    assert.ok(els.activityLog.innerHTML.includes('line'), 'the activity log is part of load and must come back on the page');

    assert.ok(els.dataDirLine.textContent.includes('mode'), `load did not report the data directory/mode: ${els.dataDirLine.textContent}`);
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A mid-cycle `progress` frame must paint immediately: during a fresh deployment's ~130-page first import the browser has
// nothing else to show, so each frame prepends its line to the Activity tab and keeps the status at "starting…" until a
// real cycle frame arrives. This drives app.js's own SSE handler through the shim — no server round-trip needed.
test('Ui_ProgressFramePaintsTheActivityLogLive', async () => {
  const { els, es, dir, child, mock, cleanup } = await runUi();
  try {
    const frame = es()?.handlers?.progress;                // the shim records what the seam wired onto its instance
    assert.ok(frame, 'app.js never registered a progress handler on the EventSource');

    frame({ data: JSON.stringify({ at: '2026-12-10T09:00:00.000Z', line: 'Alerts: 8000 row(s) since 168h.' }) });
    assert.ok(els.activityLog.innerHTML.includes('8000 row(s)'), 'the progress line did not reach the Activity tab');
    assert.equal(els.status.textContent, 'starting…', 'mid-cycle progress made the page look connected');

    frame({ data: JSON.stringify({ at: '2026-12-10T09:00:05.000Z', line: 'Cycle finished in 41.7 s.' }) });
    assert.ok(els.activityLog.innerHTML.includes('Cycle finished'), 'the newest progress line replaced the log instead of growing it');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── blocklist progress, task 4: the banner card paint + the pure markup seam ───────────────────────────
// One row per configured list (pill, bar, percent, counter), the footer summing the known sizes, and the
// empty state when no list is configured. Rows are replaced on every render — repeated renderCycle calls
// must never duplicate them. `progressMarkup` is the shared pure renderer the table cells use too.
const blDetail = (over = {}) => ({ url: 'https://example.test/list', enabled: true, syncAt: null, added: 0, unbanned: 0, skip: null, snapshotSize: null, owned: 0, ...over });
const BL_ROWS = [
  blDetail({ url: 'https://a.test/l', snapshotSize: 140000, owned: 114800 }),            // synced, 82 %
  blDetail({ url: 'https://b.test/l', skip: 'not due', snapshotSize: 100, owned: 50 }),  // up to date, 50 %
  blDetail({ url: 'https://c.test/l', skip: 'fetch failed', snapshotSize: null, owned: 3 }), // failed, size unknown
  blDetail({ url: 'https://d.test/l', snapshotSize: 0, owned: 0 }),                      // fetched but empty
];

test('Render_BlocklistBannerDrawsRowsFooterAndEveryState', async () => {
  const { els, dir, child, mock, refresh, render, cleanup } = await runUi();
  try {
    const snap = await refresh();
    snap.blocklists = BL_ROWS.map((d) => ({ ...d }));
    render(snap);
    const rowsHtml = els.blProgressRows.innerHTML;
    assert.equal([...rowsHtml.matchAll(/class="bl-row"/g)].length, 4, 'one row per list');
    for (const d of BL_ROWS) assert.ok(rowsHtml.includes(d.url), `the row for ${d.url} is missing`);
    assert.ok(rowsHtml.includes('Synced') && rowsHtml.includes('Up to date') && rowsHtml.includes('Fetch failed'), `pill states are missing: ${rowsHtml.slice(0, 300)}`);
    assert.ok(rowsHtml.includes('empty list'), 'a size-0 list does not show the muted empty state');
    assert.ok(rowsHtml.includes('82 %') && rowsHtml.includes('114,800 / 140,000'), 'the 82 % row does not show % + counter');
    // X = 114800+50+0 (the null-size list is excluded); Y = (140000−114800)+(100−50)+0.
    assert.equal(els.blProgressFoot.textContent, '4 list(s) · 114,850 IPs banned · 25,250 pending');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Render_BlocklistBannerDoesNotDuplicateOnRepeatRenders', async () => {
  const { els, dir, child, mock, refresh, render, cleanup } = await runUi();
  try {
    const snap = await refresh();
    snap.blocklists = BL_ROWS.map((d) => ({ ...d }));
    render(snap); render(snap); render(snap);
    assert.equal([...els.blProgressRows.innerHTML.matchAll(/class="bl-row"/g)].length, 4, 'the banner appends instead of replacing');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Render_BlocklistBannerEmptyState', async () => {
  const { els, dir, child, mock, refresh, render, cleanup } = await runUi();
  try {
    const snap = await refresh();
    snap.blocklists = [];                       // also the real shape of a disabled-list cycle
    render(snap);
    assert.ok(els.blProgressRows.innerHTML.includes('No blocklist configured.'), `no empty state: ${els.blProgressRows.innerHTML.slice(0, 160)}`);
    assert.equal(els.blProgressFoot.textContent, '');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ui_ProgressMarkupClampsAndStates', async () => {
  const { app, dir, child, mock, cleanup } = await runUi();
  try {
    assert.ok(app.progressMarkup(null).includes('—'), 'no detail → the gray dash pill');
    const over = app.progressMarkup(blDetail({ snapshotSize: 10, owned: 12 }));
    assert.ok(over.includes('100 %') && over.includes('full'), `owned > size must clamp to a green 100 %: ${over}`);
    const unknown = app.progressMarkup(blDetail({ skip: 'not due', snapshotSize: null, owned: 0 }));
    assert.ok(unknown.includes('Up to date') && !unknown.includes('track'), 'a null size shows the pill and no bar');
    const empty = app.progressMarkup(blDetail({ snapshotSize: 0, owned: 0 }));
    assert.ok(empty.includes('empty list') && !empty.includes('track'), 'a size-0 list shows the muted note and no bar');
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── blocklist ETA, task 3: fmtEta formats the pipeline's `etaSeconds` inside the shared progress markup ──
// The client only formats, never computes: minutes = round(s/60); <60 → "≈ N min"; <1440 → "≈ Hh[ Mm]"; else
// "≈ Dd[ Hh]" (the zero part of each pair is omitted). 0/null/absent render no segment at all — the fixtures
// above carry no `etaSeconds`, so their pinned output must stay byte-identical.
test('Render_ProgressMarkupFormatsEtaSegments', async () => {
  const { app, dir, child, mock, cleanup } = await runUi();
  try {
    // The closing `</span>` pins the segment exactly: "≈ 1h" must not sneak past as a prefix of "≈ 1h 30m".
    const eta = (etaSeconds) => app.progressMarkup(blDetail({ snapshotSize: 140000, owned: 114800, etaSeconds }));
    assert.ok(eta(960).includes('≈ 16 min</span>'), `960 s must read "≈ 16 min": ${eta(960)}`);
    assert.ok(eta(5400).includes('≈ 1h 30m</span>'), `5400 s must read "≈ 1h 30m": ${eta(5400)}`);
    assert.ok(eta(3600).includes('≈ 1h</span>'), `3600 s must read "≈ 1h" (zero minutes omitted): ${eta(3600)}`);
    assert.ok(eta(90000).includes('≈ 1d 1h</span>'), `90000 s must read "≈ 1d 1h" (zero hours omitted): ${eta(90000)}`);
    for (const none of [0, null, undefined]) {
      const html = eta(none);
      assert.ok(!html.includes('≈'), `etaSeconds=${String(none)} must render no ETA segment: ${html}`);
    }
  } finally {
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Wiring: the segment must reach BOTH hosts that share `progressMarkup`. The banner row replaces its innerHTML on
// every render (repeat renders must not duplicate the segment), and the table's Progress cell flips in place — the
// row object itself must survive, because its inputs hold edits the user has not saved. The shim's
// querySelectorAll returns nothing, so this test hands `updateProgressCells` a live row + cell and records what
// it served: same objects across two renders = in place, no rebuild.
test('Render_EtaSegmentReachesBannerAndCellsInPlace', async () => {
  const { els, dir, child, mock, refresh, render, cleanup } = await runUi();
  const realQuery = globalThis.document.querySelectorAll;
  try {
    const snap = await refresh();
    snap.blocklists = [blDetail({ url: 'https://eta.test/l', snapshotSize: 1000, owned: 500, etaSeconds: 960 })];

    const cell = { dataset: { url: 'https://eta.test/l' }, innerHTML: '', querySelector: (sel) => (sel === 'td.bl-prog' ? cell : null) };
    const row = { querySelector: (sel) => (sel === 'td.bl-prog' ? cell : null) };
    const served = [];
    globalThis.document.querySelectorAll = (sel) => {
      const found = sel === '#blockRows tr' ? [row] : [];
      served.push(...found);
      return found;
    };

    render(snap);
    assert.ok(els.blProgressRows.innerHTML.includes('≈ 16 min'), `the banner row has no ETA segment: ${els.blProgressRows.innerHTML.slice(0, 300)}`);
    assert.ok(cell.innerHTML.includes('≈ 16 min'), `the progress cell was not flipped in place: ${cell.innerHTML}`);

    render(snap);   // second paint of the same detail: segment exactly once, row object never rebuilt
    assert.equal([...els.blProgressRows.innerHTML.matchAll(/≈ 16 min/g)].length, 1, 'the banner duplicates the ETA segment on repeat renders');
    assert.equal([...cell.innerHTML.matchAll(/≈ 16 min/g)].length, 1, 'the cell duplicates the ETA segment on repeat renders');
    assert.ok(served.length >= 2 && served.every((r) => r === row), `updateProgressCells did not reuse the same row object in place: ${served.length} serves`);
  } finally {
    globalThis.document.querySelectorAll = realQuery;
    cleanup(); child.kill(); await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
