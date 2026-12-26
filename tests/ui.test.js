// Static cross-checks between the page and its scripts: every element app.js touches exists in index.html,
// every sortable column is a field the server actually sends in its snapshot, and every export link points at
// a route the server implements. All three break silently when one side of the pair is renamed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, '..', 'public');
const read = (p) => fs.readFileSync(p, 'utf8');

const html = read(path.join(PUBLIC, 'index.html'));
const appjs = read(path.join(PUBLIC, 'app.js'));
const serverjs = read(path.join(HERE, '..', 'server.js'));
const css = read(path.join(PUBLIC, 'style.css'));

// The row fields of a cycle snapshot, straight from core/pipeline.js (`result.candidates` / `result.banned`).
const CANDIDATE_KEYS = ['ip', 'country', 'score', 'eventCount', 'scenarioCount', 'banCount',
  'firstSeen', 'lastSeen', 'action', 'reason', 'isRecidivist', 'isAggressive', 'autoBannedByApp'];
const BANNED_KEYS = ['id', 'ip', 'scenario', 'country', 'createdAt', 'expiresAt', 'origin',
  'autoBannedByApp', 'events', 'bans', 'score'];

test('Ui_EveryElementThePageTouchesExistsInTheHtml', () => {
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  // The page looks elements up with `$('id')`; dynamic names built by template literals are views, checked next.
  const used = [...appjs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);

  assert.ok(used.length > 30, 'the page reads far fewer ids than it should — is app.js the right file?');
  for (const id of new Set(used)) assert.ok(ids.has(id), `app.js uses #${id}, index.html has no such element`);

  // Sidebar buttons → the view section they show (`data-view="x"` ↔ `#view-x`).
  const views = [...html.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(views, ['dashboard', 'candidates', 'banned', 'activity', 'blocklists', 'settings']);
  for (const v of views) {
    assert.ok(ids.has(`view-${v}`), `no #view-${v} section for the sidebar button`);
    assert.ok(appjs.includes('`view-${b.dataset.view}`'), 'the page does not switch sections by data-view');
  }
});

test('Ui_SortableColumnsAreFieldsTheServerSends', () => {
  const keysOf = (gridId) => {
    // Pick exactly this table: from its opening tag to the next `</table>`; a lazy match on both grids'
    // names would always return the first one in the page.
    const open = html.indexOf(`<table id="${gridId}"`);
    assert.ok(open >= 0, `${gridId} is not in the page`);
    const table = html.slice(open, html.indexOf('</table>', open));
    return [...table.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
  };

  const candKeys = keysOf('candidatesGrid');
  for (const k of candKeys) assert.ok(CANDIDATE_KEYS.includes(k), `candidate column "${k}" is not a snapshot field`);
  // The score column and the numeric ones are marked so clicking them starts high-first.
  for (const k of ['score', 'eventCount', 'scenarioCount', 'banCount'])
    assert.ok(candKeys.includes(k) && new RegExp(`data-key="${k}" data-numeric`).test(html), `${k} must sort as a number`);

  const banKeys = keysOf('bannedGrid');
  for (const k of banKeys) assert.ok(BANNED_KEYS.includes(k), `banned column "${k}" is not a snapshot field`);
  assert.deepEqual(
    ['ip', 'country', 'scenario', 'origin', 'events', 'bans', 'score', 'createdAt', 'expiresAt'],
    banKeys.slice(0, 9));

  // The filter boxes search one derived field per row (`_s`), the whole row as displayed — so every column above, numbers
  // grouped and dates in the page's `dd/mm/yyyy, hh:mm:ss` form included, is matchable. `tests/grid.test.js` drives real typing; here we keep the static pair:
  // the builder must mention every sortable column of its grid, or a renamed field silently stops being filterable.
  const filters = [...appjs.matchAll(/keys:\s*\[([^\]]+)\]/g)].map((m) => m[1].split(',').map((s) => s.trim().replace(/'/g, '')));
  assert.deepEqual(filters, [['_s'], ['_s']]);

  const builder = (name) => new RegExp(`function ${name}\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\}`).exec(appjs)[1];
  for (const k of candKeys) assert.ok(new RegExp(`c\\.${k}\\b`).test(builder('searchCandidate')), `Candidates filter misses column "${k}"`);
  for (const k of banKeys) assert.ok(new RegExp(`b\\.${k}\\b`).test(builder('searchBanned')), `Banned filter misses column "${k}"`);

  // Grid bodies and filter inputs referenced by the grid state exist in the page.
  const grids = [...appjs.matchAll(/(candidatesGrid|bannedGrid):\s*\{([\s\S]*?)\}/g)].map((m) => m[2]);
  assert.equal(grids.length, 2);
  for (const g of grids) {
    for (const key of ['filter', 'body']) {
      // `\\s` because the pattern is built inside a template literal: one backslash there disappears from the regex.
      const id = new RegExp(`${key}:\\s*'([^']+)'`).exec(g)[1];
      assert.ok(html.includes(`id="${id}"`), `grid state references #${id}, the page has no such element`);
    }
  }
});

test('Ui_ExportLinksMatchTheServerRoutes', () => {
  const routes = ['/export/events.ndjson', '/export/candidates.csv', '/export/banned.csv',
    '/export/candidates.json', '/export/banned.json'];
  for (const r of routes) assert.ok(serverjs.includes(`'${r}'`), `server.js does not implement ${r}`);

  const links = [...html.matchAll(/href="(\/export\/[^"]+)"/g)].map((m) => m[1]);
  assert.equal(links.length, routes.length);
  for (const l of new Set(links)) {
    assert.ok(routes.includes(l), `the page links ${l}, no such route`);
    assert.ok(serverjs.includes(`'${l}'`));
  }

  // The per-IP profile viewer calls the endpoint it is supposed to.
  assert.match(appjs, /fetch\(`\/api\/profile\?ip=\$\{encodeURIComponent\(ip\)\}`\)/);
  assert.ok(html.includes('id="profileModal"') && html.includes('id="closeProfile"'));
});

// Page strips + scroll sentinels under each grid (the reference UI's footer row, adapted to the window model): the static pairing must
// hold — a pager host id app.js paints lives in index.html right after its table, each table carries a sentinel app.js observes,
// and delegation is wired from the pager host itself (`data-loadmore` button, `data-pagesize` select).
test('Ui_GridPaginationWired', () => {
  const grids = [...html.matchAll(/(candidatesGrid|bannedGrid)/g)].map((m) => m[1]);
  assert.ok(html.includes('<div class="pager" id="candidatePager">') && html.includes('<div class="pager" id="bannedPager">'),
    'both grids need a static pager host');
  assert.ok(html.includes('<div class="sentinel" id="candidateSentinel">') && html.includes('<div class="sentinel" id="bannedSentinel">'),
    'both grids need a static scroll sentinel');
  for (const g of grids) {
    const open = html.indexOf(`<table id="${g}"`);
    assert.ok(open >= 0, `${g} is not in the page`);
    const section = html.slice(open, html.indexOf('</section>', open));
    const hostId = g === 'candidatesGrid' ? 'candidatePager' : 'bannedPager';
    const sentId = g === 'candidatesGrid' ? 'candidateSentinel' : 'bannedSentinel';
    assert.ok(section.includes(`id="${hostId}"`), `${hostId} pager is not inside the ${g} view`);
    assert.ok(section.includes(`id="${sentId}"`), `${sentId} sentinel is not inside the ${g} view`);
  }

  assert.match(appjs, /data-loadmore/, 'the painted footer strip must carry its Load-more button');
  assert.match(appjs, /<select data-pagesize>/, 'the painted strip needs its batch-size select');
  assert.ok(/host\.addEventListener\('click'/.test(appjs) && /host\.addEventListener\('change'/.test(appjs),
    'pager hosts must be wired by delegation from the host itself');
  assert.match(appjs, /grids\[name\]\.text = [^]*renderGrid\(name\)/, 'typing a new filter re-renders the window from its top');

  // The window model: the DOM holds the loaded slice, a scroll appends the next batch, and the observer is guarded for the
  // offline shim (no IntersectionObserver in Node — `tests/grid.test.js` drives `appendBatch` directly).
  assert.match(appjs, /loaded:\s*\d+,\s*batch:\s*25/, 'grid state must track the loaded window and its batch size');
  assert.match(appjs, /g\.loaded = Math\.min\(g\.batch, total\)/, 'renderGrid restarts the window at the top of its order');
  assert.match(appjs, /typeof IntersectionObserver === 'function'/, 'the scroll observer must be guarded (offline shims have none)');
  assert.match(appjs, /insertAdjacentHTML === 'function'/, 'appended batches must go through insertAdjacentHTML in a browser, innerHTML in the shim');

  const css = read(path.join(PUBLIC, 'style.css'));
  assert.ok(/\.pager\s*\{/.test(css), 'no .pager rule for the footer strip under each grid');
  assert.ok(/\.sentinel\s*\{/.test(css), 'no .sentinel rule for the scroll sentinel under each grid');
  assert.ok(/@keyframes fadeRow/.test(css) && /tr\.in\s*\{/.test(css), 'appended rows need the fade-in keyframes + .in rule');
  assert.ok(/prefers-reduced-motion[\s\S]{0,60}tr\.in/.test(css), 'the fade-in must be disabled under prefers-reduced-motion');

  // The exported helpers drive the window in `tests/grid.test.js` (no DOM): sorting + filtering stay over the whole list, one batch appends.
  assert.match(appjs, /export \{[^}]*setBatch[^}]*appendBatch/, 'window helpers must be exported for offline driving');
});

// app.js loads as an ES module, so every relative import must be a real file the static UI serves.
test('Ui_AppImportsResolveToRealServedFiles', async () => {   // async: it executes the chart module to prove the strip
  const specifiers = [...appjs.matchAll(/from\s*'(\.[^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(specifiers, ['./sort.js', './charts.js', './layout.js']);   // the page keeps to its three helper modules — layout.js joined with the layout reorganization
  for (const s of specifiers) assert.ok(fs.existsSync(path.join(PUBLIC, s.slice(2))), `import ${s} is not a file`);

  // The functions app.js calls from charts.js are the ones it exports.
  const chartsSrc = read(path.join(PUBLIC, 'charts.js'));
  for (const fn of ['sparkBars', 'barWidthPct', 'shortScenario']) {
    assert.ok(chartsSrc.includes(`export function ${fn}`), `charts.js does not export ${fn}`);
    assert.ok(appjs.includes(`${fn}(`), `app.js never uses ${fn}`);
  }

  // Every chart name app.js touches must be in its import list. A constant used without importing throws
  // ReferenceError in the browser, and everything after that throw stops rendering — this is exactly how the
  // dashboard went blank ("nothing shows"): `SPARK_VIEW_W` was referenced with only functions imported.
  const importLine = /import\s*\{([^}]*)\}\s*from\s*'\.\/charts\.js'/.exec(appjs)[1].split(',').map((s) => s.trim());
  const exportedNames = [...chartsSrc.matchAll(/^export\s+(?:function|const)\s+(\w+)/gm)].map((m) => m[1]);
  assert.ok(exportedNames.length >= 5, `charts.js exports look wrong: ${exportedNames.join(', ')}`);
  const appBody = appjs.replace(/import\s*\{[^}]*\}\s*from\s*'[^']*'/g, '');   // usage counts, the import line does not
  for (const name of exportedNames) {
    if (!new RegExp(`\\b${name}\\b`).test(appBody)) continue;                  // unused export is fine
    assert.ok(importLine.includes(name), `app.js uses ${name} from charts.js without importing it`);
  }

  // Sections render independently: guard() wraps each chart in renderCycle so one failure shows a hint, not a blank page.
  assert.ok(/function guard\(hostId, fn\)/.test(appjs) &&
    /guard\('sparkline', \(\) => renderSparkline/.test(appjs) &&
    /guard\('topScenarios', \(\) => renderBars/.test(appjs),
    'chart sections must each be guarded — a crash in one must not blank out the others');

  // index.html's sparkline box must match the geometry module, or bars would sit in a resized frame.
  const view = /<svg id="sparkline" viewBox="([^"]+)"/.exec(html)[1];
  assert.match(chartsSrc, new RegExp(`SPARK_VIEW_W = ${view.split(' ')[2]}`));
  assert.match(chartsSrc, new RegExp(`SPARK_VIEW_H = ${view.split(' ')[3]}`));

  // The scenario labels go through shortScenario (crowdsecurity/ prefix stripped for the row).
  assert.ok(appjs.includes('shortScenario(s.name)') && /title="\$\{esc\(full \?\? name\)\}"/.test(appjs),
    'top scenarios must show shortened names with the full name in the tooltip');

  // Top-scenario labels come from `shortScenario` in app.js — proved here on the two spellings CrowdSec
  // delivers, so a vendor prefix can never reach a grid row: strip → label, full name stays for its tooltip.
  const { shortScenario } = await import(chartsP);
  const strip = (n) => { const t = shortScenario(n); return [t.name, t.full]; };   // exactly app.js's mapping of topScenarios
  assert.deepEqual(strip('crowdsecurity:sshd-max'), ['sshd-max', 'crowdsecurity:sshd-max']);
  assert.deepEqual(strip('crowdsecurity/ssh-badlogin'), ['ssh-badlogin', 'crowdsecurity/ssh-badlogin']);
  for (const live of ['http-crawl-non_statics', 'vpatch-CVE-2025-29927'])          // the production rows are untouched
    assert.deepEqual(strip(live), [live, live]);

  // The chart needs its axis line, zero-day stub colour and roomier labels in CSS.
  const css = read(path.join(PUBLIC, 'style.css'));
  assert.ok(/\.base\s*\{/.test(css), 'no .base rule for the axis line class the SVG emits');
});

// The chart geometry module is pure — it can be executed directly from Node here.
const chartsP = new URL('../public/charts.js', import.meta.url);
test('Ui_ShortScenarioStripsTheVendorPrefixForLabels', async () => {
  const { shortScenario } = await import(chartsP);
  assert.deepEqual(shortScenario('crowdsecurity:sshd-max'), { name: 'sshd-max', full: 'crowdsecurity:sshd-max' });
  assert.deepEqual(shortScenario('crowdsecurity/ssh-badlogin'), { name: 'ssh-badlogin', full: 'crowdsecurity/ssh-badlogin' });
  for (const n of ['crowdsec:sshd-max', 'sshpbrute', 'crowdsecx:y'])   // near-misses keep the full name
    assert.equal(shortScenario(n).name, n);
  assert.equal(shortScenario('').name, '');
});

// The window from the user's screen: one spike of 2886 next to days of 5..703 — linear scaling made every
// small day an invisible line. Bars must stay in bounds and every real day keeps a visible stub.
test('Ui_SparkBarsStayInBoundsAndSmallDaysStayVisible', async () => {
  const { sparkBars, SPARK_VIEW_H } = await import(chartsP);
  const window14 = [5, 21, 0, 71, 8, 0, 703, 2886, 1431, 1145, 490, 341, 268, 153].map((events, i) =>
    ({ date: `2026-10-${String(24 + i).padStart(2, '0')}`, events }));

  const chart = sparkBars(window14);
  assert.equal(chart.viewBox, `0 0 560 ${SPARK_VIEW_H}`);
  const bars = chart.parts.filter((s) => s.startsWith('<rect'));
  assert.equal(bars.length, 14);   // gap-filled window: every day answers with a bar

  const numOf = (raw, attr) => Number(new RegExp(`${attr}="([\\d.]+)"`).exec(raw)?.[1]);
  for (const raw of bars) {
    assert.ok(numOf(raw, 'y') >= 0 && numOf(raw, 'y') + numOf(raw, 'height') <= SPARK_VIEW_H, `bar ${raw} runs off the box`);
    assert.ok(numOf(raw, 'width') >= 2, `bar ${raw} is less than 2 units wide`);
    if (raw.includes('fill="#4ac1ff"')) {                       // a day with events: a readable stub at minimum, max bar below the number band
      assert.ok(numOf(raw, 'height') >= 6 && numOf(raw, 'height') <= 50, `positive bar height ${numOf(raw, 'height')} is not visible`);
    } else {
      assert.ok(raw.includes('fill="#6a7078"'));                // zero days are muted, never the accent colour
      assert.ok(numOf(raw, 'height') >= 1 && numOf(raw, 'height') <= 2, 'zero-day stubs must stay hairlines on the baseline');
    }
  }

  // The printed number sits above its bar's top (SVG text y is the baseline: gap = bar top − label y), inside
  // the box; dates sit under the axis line. Tall bars clamp at the top edge — the same pairing rule as /api/inspect.
  const vals = chart.labels.map((t) => t.y);
  assert.equal(vals.length, 14);   // zero days print their '0' too — the visibility is the point
  for (const y of vals) { assert.ok(y >= 9 && y <= SPARK_VIEW_H - 8, `value label at y=${y} can clip`); }

  const tops = chart.bars.map((b) => b.y);
  for (let i = 0; i < 14; i++) {
    assert.ok(chart.labels[i].date === window14[i].date, `label ${i} belongs to another day`);
    assert.ok(tops[i] > vals[i] + 3, `day ${i}: the number sits inside its bar`);
  }

  const axisYs = chart.parts.filter((s) => s.includes('class="ax"')).map((t) => numOf(t, 'y'));
  assert.equal(axisYs.length, 14);
  for (const y of axisYs) assert.ok(y > chart.axisBaseline && y < SPARK_VIEW_H, `date label at y=${y} collides with bars`);

  // The spike must not swallow the small days, and it must not flatten them into one plateau either: heights follow
  // `h = √events · band/√max` exactly (clamped to the band's top and to the visible floor), so neighbouring big days
  // stay distinguishable — multiplying events by a `band/√max` scale saturates every day above ~√max at the same bar.
  const heights = bars.map((r) => numOf(r, 'height'));
  const evs = window14.map((d) => d.events);
  assert.ok(heights[evs.indexOf(Math.max(...evs))] === Math.max(...heights), 'the biggest day is not the tallest bar');
  for (let i = 1; i < 14; i++)
    if (evs[i] > evs[i - 1]) assert.ok(heights[i] >= heights[i - 1], `day ${i} (${evs[i]} events) is shorter than day ${i - 1} (${evs[i - 1]})`);

  const scale = 50 / Math.sqrt(Math.max(...evs));   // band = axisBaseline(70) − barsTop(20)
  for (let i = 0; i < 14; i++) {
    if (evs[i] === 0) continue;
    const want = Math.min(50, Math.max(6, Math.sqrt(evs[i]) * scale));
    assert.ok(Math.abs(heights[i] - want) < 0.02, `day ${i} (${evs[i]} events): bar ${heights[i]} ≠ √-scaled ${want.toFixed(2)} — the scale is applied to raw events again`);
  }

  // Days big enough to leave the visible floor must be distinguishable from each other (no plateau).
  const above = window14.map((d, i) => [i, d.events]).filter(([, e]) => Math.sqrt(e) * scale > 6.02);   // h not clamped at 6
  for (const a of above) for (const b of above)
    if (a[1] !== b[1]) assert.ok(heights[a[0]] !== heights[b[0]],
      `days with ${a[1]} and ${b[1]} events draw the same bar — a spike flattened its neighbours`);

  const linear = (v) => Math.min(50, 50 * v / Math.max(...evs));   // the old geometry: h = band·events/max (band was 58)
  assert.ok(linear(21) < 2 && heights[1] >= 6, 'the 21-events day is a sub-2-unit hairline — invisible');
  const midRatio = heights[8] / Math.max(...heights), linearMid = linear(1431) / 50;   // index 8: the 1431-event day
  assert.ok(midRatio > linearMid + 0.1, `mid-size day keeps ratio ${midRatio.toFixed(2)} (linear ${(linearMid).toFixed(2)}) — not compressed`);

  // The axis line the bars stand on is emitted once.
  const bases = chart.parts.filter((s) => s.startsWith('<line'));
  assert.equal(bases.length, 1);
});

test('Ui_BarTrackWidthsKeepRelativeScale', async () => {
  const { barWidthPct } = await import(chartsP);
  assert.equal(barWidthPct(2886, 2886), 100);
  assert.equal(barWidthPct(1443, 2886), 50);      // top-country rows keep honest proportions
  for (const v of [0, -5]) assert.equal(barWidthPct(v, 2886), 0);
  for (const [v, m] of [[1, 1], [703, 1431], [99, 5]]) {
    const w = barWidthPct(v, m);
    assert.ok(w >= 0 && w <= 100, `width ${w} escapes the track`);
  }
});

// Theme & header chrome, the CrowdSec Web UI pattern the page copies: a sidebar theme radiogroup (light / system / dark)
// applied on load + persisted, an icon pill per view, and the sticky header title following the active view. The pairing test above
// already proves the ids app.js touches exist — these checks prove the wiring itself.
test('Ui_ThemeSwitchAndHeaderTitleWired', () => {
  const radios = [...html.matchAll(/<button id="(themeLight|themeSystem|themeDark)" data-theme-choice="([^"]+)"/g)];
  assert.deepEqual(radios.map((m) => [m[1], m[2]]), [['themeLight', 'light'], ['themeSystem', 'system'], ['themeDark', 'dark']],
    'the sidebar footer must carry the three theme choices, in order');

  // app.js reads localStorage, applies data-theme on load and wires all three buttons — no browser needed to prove it.
  assert.ok(appjs.includes("'permaban.theme'"), 'no persisted key for the stored theme choice');
  assert.ok(/applyTheme\(savedTheme\)/.test(appjs), 'the page never applies the stored theme on load');
  assert.ok(/\['themeLight', 'themeSystem', 'themeDark'\]\)\s*\$\(id\)\.addEventListener/.test(appjs), 'the three theme buttons are not wired to chooseTheme');

  // Each sidebar pill carries its icon (svg) — exactly the reference nav item pattern: icon + label, icons wired to views.
  const views = [...html.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]);
  const pills = [...html.matchAll(/<button data-view="([^"]+)"[^>]*>(?:\s*<span>)?/g)].map((m) => m[1]);
  for (const v of views) {
    const block = html.slice(html.indexOf(`data-view="${v}"`), html.indexOf('</button>', html.indexOf(`data-view="${v}"`)));
    assert.ok(block.includes('<svg'), `nav pill "${v}" has no icon svg`);
  }

  // Header title mapping + the stamping of "last cycle" into the sidebar footer card.
  for (const v of views) assert.ok(appjs.includes(`${v}:`), `VIEW_TITLE has no entry for ${v}`);
  assert.ok(/\$\('viewTitle'\)\.textContent\s*=\s*VIEW_TITLE\[b\.dataset\.view\]/.test(appjs), 'the header title does not follow the active view');
  assert.ok(/const lat = \$\('lastAt'\)[\s\S]{0,45}lat\.textContent\s*=\s*fmtTs\(c\.at\)/.test(appjs), 'the sidebar footer never stamps the cycle time');
});

// The page-load bug the user reported: opening the dashboard showed no graph and no numbers until "Refresh now" was
// clicked. Static proof that a fresh load can paint on its own — `/api/state` answers with the last snapshot, `loadState`
// draws it, and SSE `hello` carries the same snapshot for a tab opened between two polls (or a reconnect).
test('Ui_PagePaintsOnLoadFromStateAndSseHello', () => {
  assert.ok(/if \(s\.cycle\)[^\n]*renderCycle\(s\.cycle\)/.test(appjs), 'loadState does not draw the snapshot it gets from /api/state');
  assert.ok(/addEventListener\('hello'[\s\S]{0,320}?d\.cycle[^\n]*renderCycle\(d\.cycle\)/.test(appjs),
    'the SSE hello frame does not paint the last snapshot for a loading/reconnecting page');
  assert.ok(serverjs.includes('cycle: lastCycleResult'), '/api/state must answer with the last cycle snapshot');
  assert.ok(/function loadState\(\)/.test(appjs) && /export \{[^}]*loadState/.test(appjs),
    'loadState must exist and be exported — tests/render.test.js runs the real load path under a DOM shim');
});

// The theme radiogroup is only half the feature: style.css has to paint whichever value app.js writes. A stale selector
// (an old `data-theme="system-light"` spelling survived here) matched nothing, so the active segment stayed transparent and
// switching themes looked dead in light mode. Every theme-qualified rule must name a value applyTheme can actually emit.
test('Ui_ThemeSelectorsMatchTheAttributeApplyThemeWrites', () => {
  const css = read(path.join(PUBLIC, 'style.css'));
  const emitted = [...css.matchAll(/html\[data-theme="([^"]+)"\]/g)].map((m) => m[1]);
  assert.ok(emitted.length > 0, 'no theme-qualified rule in style.css at all');
  for (const v of new Set(emitted))
    assert.ok(['light', 'dark'].includes(v), `style.css qualifies data-theme="${v}", which app.js never sets`);

  // The radiogroup's selected state is aria-checked + .on, and both themes need a visible answer for it.
  const seg = css.match(/\.seg3 button\[aria-checked="true"\][^{]*\{[^}]*\}/g) ?? [];
  assert.ok(seg.some((r) => !r.includes('data-theme')), 'no theme-independent selected-segment rule');
  assert.ok(seg.some((r) => r.includes('data-theme="light"') && r.includes('background:#fff')),
    'the selected segment has no light-theme treatment');

  // The sidebar nav rule paints every button it contains on :hover, and the switcher sits inside that sidebar — an id
  // selector outranks the class-based selected-state rules, so hovering the very segment that is active repainted it to a
  // flat grey chip and hid which option was chosen. The hover must be neutralised for these segments specifically.
  assert.ok(/\.seg3 button:hover\s*\{[^}]*background:\s*none/.test(css),
    'the sidebar hover rule wins over the selected theme segment, so hovering it hides the choice');
});

// ── layout reorganization, task 4: dashboard card keys + the reset control ─────────────────────────────
// Static pairs first (page ↔ scripts), then the one state seam: app.js booted under a compact shim — no
// querySelector, no createElement, EventSource/fetch stubs — which is exactly the guard set the dashboard
// code must survive. tests/grid.test.js and render.test.js carry the fuller shims for the grids.
test('Ui_DashboardCardsCarryDataCardKeys', () => {
  const kpis = [...html.matchAll(/<div class="card kpi" data-card="(\w+)">/g)].map((m) => m[1]);
  assert.deepEqual(kpis, ['events', 'candidates', 'banned', 'issued', 'blocklist'],
    'the 5 KPI cards carry their data-card keys in document order');
  const charts = [...html.matchAll(/<div class="chart card" data-card="(\w+)">/g)].map((m) => m[1]);
  assert.deepEqual(charts, ['recidivism', 'scenarios', 'countries'],
    'the 3 chart cards carry their data-card keys in document order');
  // The full-width sparkline card is a member of the charts group: it is the first child of .charts,
  // carries data-card="sparkline", and spans the grid — so it drags among the other chart cards.
  const fullTag = /<div class="chart card chart-full" data-card="sparkline"[^>]*>/.exec(html);
  assert.ok(fullTag, 'the sparkline card must carry data-card="sparkline" — it is draggable now');
  assert.ok(/<div class="charts">\s+<div class="chart card chart-full" data-card="sparkline">/.test(html),
    'the sparkline card must be the first child of .charts — containment, not just document order');
});

test('Ui_LayoutResetButtonWired', () => {
  assert.ok(/<button id="layoutResetBtn"/.test(html), 'index.html has no #layoutResetBtn');
  const foot = html.slice(html.indexOf('<footer class="side-foot">'), html.indexOf('</footer>'));
  assert.ok(foot.includes('id="layoutResetBtn"'), 'the reset button must sit inside .side-foot, below the theme radiogroup');
  assert.ok(/export \{[^}]*resetLayoutAll/.test(appjs), 'resetLayoutAll is not exported');
  assert.ok(appjs.includes("$('layoutResetBtn').addEventListener('click'"), 'the reset button is not wired to resetLayoutAll');
  assert.ok(appjs.includes('resetLayout((k) => localStorage.removeItem(k))'), 'reset does not clear the storage key');
  assert.ok(read(path.join(PUBLIC, 'layout.js')).includes("'permaban.layout.v1'"), 'the layout storage key is not permaban.layout.v1');
});

test('Ui_DashboardOrderMerge', async () => {
  // Boot app.js under the compact shim: module init must survive a document without querySelector.
  const els = new Map();
  const fake = (id) => {
    if (!els.has(id)) els.set(id, { id, dataset: {}, style: {}, innerHTML: '', textContent: '',
      classList: { add() {}, remove() {} }, listeners: {},
      addEventListener(t, fn) { this.listeners[t] = fn; }, hasAttribute: () => false,
      setAttribute() {}, removeAttribute() {} });
    return els.get(id);
  };
  globalThis.document = { getElementById: fake, querySelectorAll: () => [], addEventListener() {} };
  globalThis.EventSource = class { addEventListener() {} };
  globalThis.fetch = async () => { throw new Error('offline'); };
  const app = await import(new URL('../public/app.js', import.meta.url).href);

  // A partial drag order merges with the defaults: the dragged keys lead, missing keys land at their default position.
  app.setDashboardOrder('kpis', ['banned', 'events']);
  assert.deepEqual(app.getLayoutState().dashboard.kpis, ['banned', 'events', 'candidates', 'issued', 'blocklist'],
    'setDashboardOrder merges the dragged order with the card defaults');
  app.setDashboardOrder('kpis', ['events', 'candidates', 'banned', 'issued', 'blocklist']);   // leave the defaults behind
  app.applyDashboardOrder();   // shim: the querySelector guard makes it a no-op — the point is that it does not throw
});

test('Ui_DragAffordancesAreStyled', () => {
  const css = read(path.join(PUBLIC, 'style.css'));
  // Whole declarations, not substrings: 'cursor:grab' must not be satisfied by 'cursor:grabbing'.
  assert.ok(/cursor:grab\s*[;}]/.test(css), 'draggable cards must show the grab cursor at rest');
  assert.ok(/cursor:grabbing\s*[;}]/.test(css), 'an active drag must show the grabbing cursor');
  // .card.kpi and .chart.card declare cursor:grab at (0,2,0); a bare .dragging (0,1,0) loses the
  // cascade, so the grabbing cursor needs two-class selectors to win at (0,3,0).
  assert.ok(/\.card\.kpi\.dragging,\s*\.chart\.card\.dragging\s*\{[^}]*cursor:grabbing/.test(css),
    'the grabbing cursor must out-specify .card.kpi/.chart.card (0,2,0)');
  assert.ok(css.includes('⠿'), 'the hover handle glyph is missing');
  assert.ok(/\.dragging\b/.test(css), 'no .dragging lift styles');
  assert.ok(/\.dragging\.snap\b/.test(css), 'no .dragging.snap settle transition');
  // The specific rule, not just the media-query name (which predates the drag feature).
  assert.ok(/@media \(prefers-reduced-motion: reduce\)\{\s*\.dragging\.snap,\s*\[data-card\]::after\s*\{\s*transition:none;\s*\}\s*\}/.test(css),
    'the drag settle/handle transitions must be disabled under reduced motion');
});

test('Ui_CardDragLiftsAndFollowsCursor', () => {
  const wire = new RegExp('function wireCardDrag\\([\\s\\S]*?\\n\\}').exec(appjs)[0];
  assert.ok(wire.includes("classList.add('dragging')"), 'the dragged card must get the lift class');
  assert.ok(/translate\(/.test(wire) && wire.includes('e.clientX - p0.x'), 'the card must track the cursor');
  assert.ok(wire.includes("closest('a, button')"), 'a press on a card link/button must stay a click');
  assert.ok(wire.includes('setPointerCapture'), 'the drag must survive leaving the container');
  assert.ok(appjs.includes('function endDragVisual('), 'the lift cleanup helper must exist');
  assert.ok(wire.indexOf('endDragVisual(dragged)') > wire.indexOf('const dragged = card'), 'cleanup must run after the card is captured');
  assert.ok(/pointercancel[\s\S]*endDragVisual|endDragVisual[\s\S]*pointercancel/.test(wire), 'pointercancel must clean the lift state');
  // A cancelled gesture was never committed — the DOM must snap back to the committed order.
  assert.ok(/pointercancel[\s\S]*?applyDashboardOrder\(\)/.test(wire),
    'pointercancel must snap the live-reordered DOM back to the committed order');
  // Re-grab inside the settle/FLIP window: the new gesture invalidates the card's pending cleanups
  // and resets its inline state, or a stale finish strips the lift mid-drag.
  assert.ok(wire.includes('el._settleDone = null') && wire.includes('el._flipDone = null'),
    'a new gesture must invalidate the card pending settle/FLIP cleanups');
  assert.ok(wire.includes("el.classList.remove('snap')") && wire.includes("el.style.transition = ''"),
    'a new gesture must reset the card snap class and inline transition');
});

test('Ui_CardDragReordersLiveWithFlip', () => {
  assert.ok(/function flipReorder\(/.test(appjs), 'no flipReorder helper');
  const wire = new RegExp('function wireCardDrag\\([\\s\\S]*?\\n\\}').exec(appjs)[0];
  assert.ok(wire.includes('flipReorder('), 'the drag must reorder siblings live through flipReorder');
  assert.ok(wire.includes("classList.add('snap')"), 'the drop must settle with the snap transition');
  assert.ok(/dataset\.card/.test(wire) && !/before\.dataset\.card/.test(wire), 'drop commits the DOM order, not the old midpoint splice');
  const flip = /function flipReorder\([\s\S]*?\n\}/.exec(appjs)[0];
  assert.ok(flip.includes('setTimeout(done, 250)'), 'flipReorder needs a timer fallback — transitionend can be swallowed by DOM moves');
  // Stale-round guard: a newer FLIP round replaces the token, so an old done/timer no-ops instead of
  // clearing the new round's inverse transform mid-animation.
  assert.ok(flip.includes('el._flipDone = token'), 'flipReorder must stamp each round with a token');
  assert.ok(/if \(el\._flipDone !== token\) return/.test(flip), 'stale FLIP cleanups must no-op against a newer round');
  assert.ok(flip.includes("e.propertyName !== 'transform'"), 'cleanup listeners must ignore non-transform transitionends');
  assert.ok(/dragged\._settleDone = settleToken[\s\S]*?if \(dragged\._settleDone !== settleToken\) return/.test(wire),
    'a stale settle must not strip a re-grabbed card mid-drag');
});

test('Ui_FlipReorderPlaysSiblingsBackAndCleansUp', async () => {
  // Behavioural pin for the exported flipReorder: inverse-transform math, rAF playback, and the
  // token-guarded cleanup. The string guards above cannot catch wrong math or a stale-round clobber.
  const els = new Map();
  const fake = (id) => {
    if (!els.has(id)) els.set(id, { id, dataset: {}, style: {}, innerHTML: '', textContent: '',
      classList: { add() {}, remove() {} }, listeners: {},
      addEventListener(t, fn) { this.listeners[t] = fn; }, hasAttribute: () => false,
      setAttribute() {}, removeAttribute() {} });
    return els.get(id);
  };
  globalThis.document = { getElementById: fake, querySelectorAll: () => [], addEventListener() {} };
  globalThis.EventSource = class { addEventListener() {} };
  globalThis.fetch = async () => { throw new Error('offline'); };
  const app = await import(new URL('../public/app.js', import.meta.url).href);
  const rafQueue = [];
  globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); };
  globalThis.window = { matchMedia: () => ({ matches: false }) };

  const host = { offsetWidth: 300, children: [] };
  const rectOf = (card) => ({ left: host.children.indexOf(card) * 100, top: 0, width: 100, height: 50 });
  const mkCard = (key) => {
    const card = { dataset: { card: key }, style: {}, offsetWidth: 100,
      classList: { add() {}, remove() {} }, _tl: null,
      getBoundingClientRect: () => rectOf(card),
      addEventListener(t, fn) { this._tl = fn; } };
    host.children.push(card);
    return card;
  };
  const a = mkCard('a'), b = mkCard('b'), c = mkCard('c');   // [a,b,c] at 0/100/200
  host.querySelectorAll = () => host.children.slice();
  host.insertBefore = (node, ref) => {
    host.children.splice(host.children.indexOf(node), 1);
    host.children.splice(host.children.indexOf(ref), 0, node);
  };
  host.appendChild = (node) => { host.children.push(host.children.splice(host.children.indexOf(node), 1)[0]); };

  app.flipReorder(host, a, () => { host.appendChild(a); });   // a → tail: b and c each shift one slot left
  assert.equal(b.style.transition, 'none', 'inverse transforms must commit before playback');
  assert.equal(b.style.transform, 'translate(100px, 0px)');
  assert.equal(c.style.transform, 'translate(100px, 0px)');
  assert.equal(a.style.transform, undefined, 'the dragged card is excluded from the FLIP — never touched');

  for (const fn of rafQueue.splice(0)) fn();   // play back
  assert.equal(b.style.transition, 'transform 160ms ease');
  assert.equal(b.style.transform, '');
  const staleDone = b._tl;
  app.flipReorder(host, a, () => { host.insertBefore(a, b); });   // second round while the first is pending
  staleDone({ propertyName: 'transform' });   // stale round: must NOT clear the new inverse transform
  assert.equal(b.style.transition, 'none', 'a stale done must no-op against the newer round');
  assert.equal(b.style.transform, 'translate(-100px, 0px)');
  for (const fn of rafQueue.splice(0)) fn();   // round 2 plays back: registers the current done
  assert.equal(b.style.transition, 'transform 160ms ease');
  b._tl({ propertyName: 'opacity' });   // a non-transform transitionend must not clean up early
  assert.equal(b.style.transition, 'transform 160ms ease');
  b._tl({ propertyName: 'transform' });
  assert.equal(b.style.transition, '', 'the current round cleans up on its transform transitionend');
  assert.equal(b.style.transform, '');
});

// ── blocklist progress, task 3: the static pairing ─────────────────────────
// The table header and the dashboard banner are painted by app.js (task 4); here the static halves must
// already be in place: 8 header cells with "Progress" in the Blocklists table, the banner card between
// the KPI grid and the charts grid with its two paint hosts, and the stylesheet carrying the row classes.
test('Ui_BlocklistProgressColumnAndBannerArePaired', () => {
  // The dedicated tab's table: from its section to the closing </table>.
  const sec = html.indexOf('id="view-blocklists"');
  const table = html.slice(sec, html.indexOf('</table>', sec));
  // `<th[ >]` — `<thead` also starts with `<th`; the brief's count is of header cells, not the wrapper.
  assert.equal([...table.matchAll(/<th[ >]/g)].length, 8, 'the Blocklists table must carry 8 header cells');
  assert.match(table, /<th[^>]*>Progress<\/th>/, 'no Progress column header');

  // The banner card sits between the KPI grid and the charts grid, with the two hosts app.js paints.
  assert.ok(html.includes('id="blProgressRows"') && html.includes('id="blProgressFoot"'), 'banner hosts missing');
  const card = html.indexOf('class="card bl-progress"');
  const kpis = html.indexOf('class="kpis wide"');
  const charts = html.indexOf('<div class="charts">');
  assert.ok(card >= 0 && card > kpis && card < charts, 'the banner card must sit between the KPIs and the charts');
  assert.match(html, /Blocklist progress/, 'banner title missing');

  // The stylesheet carries the new classes (loose pins — exact rules are the implementer's).
  for (const cls of ['.bl-progress', '.bl-row', '.bl-url', '.bl-pill'])
    assert.ok(css.includes(cls), `style.css has no ${cls} rule`);
});

// ── blocklist progress, task 4: the row-builder wiring ─────────────────────────
test('Ui_BlocklistProgressCellsAreWiredInTheRowBuilder', () => {
  // Both renderBlockRows paths emit the progress cell in the same position (7th, before the remove cell).
  assert.match(appjs, /class="bl-prog" data-url=/, 'the shim innerHTML path has no progress cell');
  assert.match(appjs, /className = 'bl-prog'/, 'the real-DOM path has no progress cell');
  const builder = /function renderBlockRows\(\)\s*\{([\s\S]*?)\n\}/.exec(appjs)[1];
  assert.equal([...builder.matchAll(/cell\(\)/g)].length, 8, 'the real-DOM path must append 8 cells per row');
});
