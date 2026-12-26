# Blocklist Progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show, per configured blocklist, how much of the list the app currently bans (`owned / snapshotSize`), as a read-only Progress column in the Blocklists table (A) and a full-width dashboard banner card under the KPIs (B).

**Architecture:** The store persists the last parsed size per URL (`listSizes`, alongside the existing `listSyncs` stamps); `syncBlocklist` stamps it on every successful fetch and recomputes `owned` per URL in one pass over `blockTracked()` after the ban/removal passes; both detail fields ride the existing cycle payload. The UI shares one pure renderer (`progressMarkup(detail)`) between the table cells (updated **in place**, never a row rebuild) and the banner card.

**Tech Stack:** Node.js built-ins only, zero npm dependencies. Server: `core/store.js`, `core/pipeline.js`, `server.js`. UI: vanilla ES module `public/app.js` + `public/index.html` + `public/style.css`. Tests: `node --test tests/` (store/pipeline/ui/render suites).

**Spec:** `docs/superpowers/specs/2026-12-25-blocklist-progress-design.md`

## Global Constraints

- Zero npm dependencies; Node built-ins only.
- Tests run as `node --test tests/` from the repo root; the existing suite (206 tests) must stay green at every commit.
- UI strings English, exact spec copy: "Progress", "Synced", "Up to date", "Fetch failed", "Blocklist progress", "No blocklist configured.", "IPs banned", "pending".
- No settings-schema change; the cycle payload just carries two extra fields per list detail (`snapshotSize`, `owned`) — backward compatible.
- No ban/unban logic changes, no SSE protocol changes, no per-list history.
- Conventional commits; path-scoped `git add --`; never commit `.session-recovery/`.
- Work on branch `2026-12-26-blocklist-progress` cut from `main`; ledger at `.superpowers/sdd/2026-12-26-blocklist-progress/progress.md`.

## Review Focus

1. Legacy or garbage `size` in `state.json` (missing, string, negative) → `listSizeAt` returns null, load never throws. → pinned in Task 1.
2. A not-due or fetch-failed cycle must report the **last stored** size, never blank/0. → pinned in Task 2.
3. `owned` counts only entries whose `sources` still include the URL: it drops as absence bookkeeping strips sources and when an unban completes. → pinned in Task 2.
4. `owned` can exceed `snapshotSize` (adopted/app-banned IPs the latest fetch never listed) → the percentage clamps to 0–100, never NaN/negative. → pinned in Task 4.
5. Repeated `renderCycle` must not duplicate banner rows and must never rebuild table rows (in-progress input edits in the URL/scenario/cap fields survive). → pinned in Task 4 (no-dup) + Task 3 (in-place pin).

---

### Task 1: Store — per-URL list sizes, persisted

**Files:**
- Modify: `core/store.js`
- Test: `tests/store.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `store.listSizes` (Map url → number); `setListSize(url, n)` (readOnly-guarded like `setListSync`); `listSizeAt(url) → number | null`; `state.json` `blockLists` entries gain a `size` field (`{ url, at, size }`). Task 2 consumes `setListSize`/`listSizeAt`.

- [ ] **Step 1: Write the failing test** — `tests/store.test.js`, next to `BlockBans_ScheduleAndOwnershipRoundTripThroughState`:

```js
test('BlockListSizes_PersistPerUrl_AndLegacyOrGarbageLoadsAsNull', () => {
  const dir = tempDir();
  const s = EventStore.open(dir);
  assert.equal(s.listSizeAt('https://example.test/listA'), null);

  s.setListSize('https://example.test/listA', 140000);
  s.setListSync('https://example.test/listA', '2026-12-26T00:00:00.000Z');
  s.setListSize('https://example.test/listB', 0);            // a fetched-but-empty list is a real size
  s.setListSync('https://example.test/listB', '2026-12-26T00:00:00.000Z');
  assert.ok(s.persist());

  const again = EventStore.open(dir);
  assert.equal(again.listSizeAt('https://example.test/listA'), 140000);
  assert.equal(again.listSizeAt('https://example.test/listB'), 0);
  assert.equal(again.listSizeAt('https://example.test/listC'), null);

  // Legacy entry without `size`, and garbage sizes: null, never a throw (same rule as every other state field).
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    blockLists: [
      { url: 'https://example.test/legacy', at: '2026-12-25T00:00:00.000Z' },
      { url: 'https://example.test/garbage', at: '2026-12-25T00:00:00.000Z', size: 'huge' },
      { url: 'https://example.test/negative', at: '2026-12-25T00:00:00.000Z', size: -5 },
    ],
  }));
  const legacy = EventStore.open(dir);
  assert.equal(legacy.listSizeAt('https://example.test/legacy'), null);
  assert.equal(legacy.listSizeAt('https://example.test/garbage'), null);
  assert.equal(legacy.listSizeAt('https://example.test/negative'), null);

  // Read-only launch: loaded sizes stay readable, setListSize records nothing (same freeze as setListSync).
  const ro = EventStore.open(dir, { simulateBlockedWrites: true });
  assert.equal(ro.listSizeAt('https://example.test/legacy'), null);
  ro.setListSize('https://example.test/new', 7);
  assert.equal(ro.listSizeAt('https://example.test/new'), null);

  fs.rmSync(dir, { recursive: true, force: true });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/store.test.js`
Expected: FAIL — `s.listSizeAt is not a function`.

- [ ] **Step 3: Implement in `core/store.js`**

- Constructor: `this.listSizes = new Map();` next to `listSyncs` — comment: `url -> last parsed count of that list; persisted as `size` on the blockLists entries`.
- Next to `setListSync`/`listSyncAt`: `setListSize(url, n) { if (!this.readOnly && url) this.listSizes.set(url, n); }` and `listSizeAt(url) { return this.listSizes.get(url) ?? null; }`.
- `load()`, inside the `for (const e of st.blockLists ?? [])` loop (after the `listSyncs.set`): accept a finite `>= 0` size — `const size = Number.isFinite(e.size) && e.size >= 0 ? Math.floor(e.size) : null; if (size !== null) this.listSizes.set(e.url, size);` — the size loads independently of `at` (an entry with garbage `at` but a real size still keeps its size).
- `persist()`: the `blockLists` mapping gains the size — `blockLists: [...this.listSyncs.entries()].map(([url, at]) => ({ url, at, size: this.listSizes.get(url) ?? null })).sort(...)` (sort unchanged). A size only ever exists for a URL that also has a stamp (`setListSize` rides successful fetches, which always stamp), so iterating `listSyncs` loses nothing.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/store.test.js` then `node --test tests/`
Expected: PASS, whole suite green.

- [ ] **Step 5: Commit**

```bash
git add -- core/store.js tests/store.test.js
git commit -m "feat(store): persist the last parsed size of every blocklist URL"
```

---

### Task 2: Pipeline — `snapshotSize` + `owned` on every list detail

**Files:**
- Modify: `core/pipeline.js` (`syncBlocklist`, ~L88-236)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: `store.setListSize(url, n)` / `store.listSizeAt(url)` (Task 1); `store.blockTracked()` entries `{ ip, addedAt, removedAt, sources: [urls] }`.
- Produces: every `result.blocklists[i]` detail carries `snapshotSize: number | null` (last successful fetch's parsed count) and `owned: number` (tracked entries whose `sources` include that URL, counted after the ban/removal passes). Task 4 consumes both fields.

- [ ] **Step 1: Write the failing tests** — `tests/pipeline.test.js`, in the imported-lists section (after `BlocklistSchedule_RefreshesOnlyWhenDue_...`):

```js
test('BlocklistDetail_CarriesSnapshotSizeAndOwned', async () => {
  const h = harness([], listSettings(), async () => '198.51.100.4\n5.6.7.8\nbogus line\n172.20.1.5');
  const r = await h.pipeline.runCycle();
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.snapshotSize, 2, 'the parsed count of public IPs only');
  assert.equal(d.owned, 2, 'both banned IPs are owned by the URL');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistDetail_NotDueAndFetchFailed_KeepTheLastKnownSize', async () => {
  let calls = 0;
  const h = harness([], listSettings(), async () => {
    calls++;
    if (calls === 1) return '198.51.100.4\n5.6.7.8';
    throw new Error('bad HTTP day');
  });
  const r1 = await h.pipeline.runCycle();
  assert.equal(r1.blocklists[0].snapshotSize, 2);

  // Cycle 2: not due — the stored size and the ownership stand, no fetch.
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklists[0].skip, 'not due');
  assert.equal(r2.blocklists[0].snapshotSize, 2);
  assert.equal(r2.blocklists[0].owned, 2);

  // Cycle 3: the schedule is due again but the fetch fails — last known size survives (spec: size known → bar stays).
  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');
  const r3 = await h.pipeline.runCycle();
  assert.equal(r3.blocklists[0].skip, 'fetch failed');
  assert.equal(r3.blocklists[0].snapshotSize, 2);
  assert.equal(r3.blocklists[0].owned, 2);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistDetail_OwnedDropsWhenTheUnbanCompletes', async () => {
  const calls = [];
  const h = harness([], listSettings({ unbanMinutes: 0 }), async () => {
    calls.push(1);
    return calls.length === 1 ? '198.51.100.4\n5.6.7.8' : '198.51.100.4';   // cycle 2: the list dropped 5.6.7.8
  });
  const r1 = await h.pipeline.runCycle();
  assert.deepEqual([r1.blocklists[0].snapshotSize, r1.blocklists[0].owned], [2, 2]);

  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');   // due again
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistUnbanned, 1, 'the absence window is 0 → the unban runs this cycle');
  assert.equal(r2.blocklists[0].snapshotSize, 1);
  assert.equal(r2.blocklists[0].owned, 1, 'the unbanned IP left the ownership count');
  fs.rmSync(h.dir, { recursive: true, force: true });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/pipeline.test.js`
Expected: FAIL — `snapshotSize`/`owned` are `undefined` on the details.

- [ ] **Step 3: Implement in `core/pipeline.js` (`syncBlocklist`)**

- Detail creation (the `const detail = { url, ... }` line): add `snapshotSize: this.store.listSizeAt(url) ?? null` — covers not-due and fetch-failed rows (spec's edge table).
- Success branch (right after `this.store.setListSync(url, nowIso)`): `this.store.setListSize(url, ips.length);` and `detail.snapshotSize = ips.length;`.
- Owned pass — unconditional, after the removal pass block closes and before the `result.blocklistAdded = addedAll.length;` assignments (so a not-due cycle recounts too, and `owned` reflects post-unban state): one pass building a per-URL count, then stamp every detail —

```js
// Ownership count for the progress UI: one pass over the tracked entries (a 140k list must stay cheap),
// counting how many each URL still claims. An entry whose sources no longer include the URL is gone
// from its count by construction — absence bookkeeping strips the source.
const ownedBy = new Map();
for (const e of this.store.blockTracked())
  for (const u of e.sources) ownedBy.set(u, (ownedBy.get(u) ?? 0) + 1);
for (const d of result.blocklists) d.owned = ownedBy.get(d.url) ?? 0;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/pipeline.test.js` then `node --test tests/`
Expected: PASS, whole suite green (the existing detail assertions at ~L274-277 and server.test.js ~L364 keep passing — two added fields are backward compatible).

- [ ] **Step 5: Commit**

```bash
git add -- core/pipeline.js tests/pipeline.test.js
git commit -m "feat(pipeline): every list detail carries its last parsed size and owned count"
```

---

### Task 3: Static markup — Progress column header + banner card shell + CSS

**Files:**
- Modify: `public/index.html`, `public/style.css`
- Test: `tests/ui.test.js`

**Interfaces:**
- Consumes: nothing (markup only).
- Produces: the blocklists table `<thead>` has 8 `<th>` (new "Progress" between "Per-cycle cap" and the empty × column); `index.html` has a full-width `<div class="card bl-progress">` between `.kpis.wide` and `.charts` containing `<h3>` "Blocklist progress", `<div id="blProgressRows">` and `<div id="blProgressFoot" class="hint muted">`; CSS classes `.bl-progress`, `.bl-row`, `.bl-url`, `.bl-pill` (+ `.ok`/`.dim`/`.err` variants), `.bl-pct.full`, and the `.track`/`.track span` rules extended to `.bl-row`. Task 4 wires app.js to these ids/classes.

- [ ] **Step 1: Write the failing test** — `tests/ui.test.js`:

```js
test('Ui_BlocklistProgressColumnAndBannerArePaired', () => {
  // The dedicated tab's table: from its section to the closing </table>.
  const sec = html.indexOf('id="view-blocklists"');
  const table = html.slice(sec, html.indexOf('</table>', sec));
  assert.equal([...table.matchAll(/<th/g)].length, 8, 'the Blocklists table must carry 8 header cells');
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
```

(`css` = `fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8')` — add the read next to the existing `html`/`appjs`/`serverjs` reads at the top of `tests/ui.test.js`. The banner-order check uses the first occurrence of each anchor; if the markup shape shifts the anchors, adjust the test to the real page — the point is `bl-progress` sits after `.kpis.wide` and before `.charts`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/ui.test.js`
Expected: FAIL — 7 `<th>`, no Progress header, no banner card.

- [ ] **Step 3: Implement markup + CSS**

- `public/index.html`, blocklists `<thead>`: insert before the empty `<th></th>`:
  `<th title="How much of the list the app currently bans, as of the last successful download.">Progress</th>`
- `public/index.html`, dashboard: between the closing `</div>` of `.kpis.wide` and `<div class="charts">`:

```html
      <div class="card bl-progress">
        <h3><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>Blocklist progress</h3>
        <div id="blProgressRows"></div>
        <div id="blProgressFoot" class="hint muted"></div>
      </div>
```

  No `data-card` — the banner is static between the two drag groups, not part of the saved dashboard layout.
- `public/style.css`: `.bl-progress` (full-width card, same vertical rhythm as the grids around it), `.bl-row` (grid row: truncated mono URL | pill | bar | % | counter — reuse the `.bar` rhythm), `.bl-url` (`font-family` mono + `white-space:nowrap; overflow:hidden; text-overflow:ellipsis`, full URL in the `title` attribute), `.bl-pill` (small rounded pill; `.ok` → `var(--ok-fg)/var(--ok-bg)`, `.dim` → `var(--muted)/var(--soft)`, `.err` → `var(--err-fg)/var(--err-bg)` — the existing status tokens). Bar fill reuses the existing `.bar .track` / `.bar .track span` rules and gradient — extend those two selectors to also match inside `.bl-row` (same tokens, no new gradient). `.bl-pct.full` renders at `var(--ok-fg)` (100 % is green, everything else the accent gradient).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/ui.test.js` then `node --test tests/`
Expected: PASS, whole suite green (`Ui_ExportLinksMatchTheServerRoutes` unchanged — no new export links).

- [ ] **Step 5: Commit**

```bash
git add -- public/index.html public/style.css tests/ui.test.js
git commit -m "feat(ui): Progress column header in the Blocklists table + dashboard banner card shell"
```

---

### Task 4: UI render — shared `progressMarkup`, row cells, banner, in-place updates

**Files:**
- Modify: `public/app.js`
- Test: `tests/render.test.js`, `tests/ui.test.js`

**Interfaces:**
- Consumes: Task 1–2 detail fields (`snapshotSize: number | null`, `owned: number`) on `cycle.blocklists`; Task 3 ids (`blProgressRows`, `blProgressFoot`) and classes (`bl-prog`, `bl-row`, `bl-url`, `bl-pill`, `bl-pct`, `full`).
- Produces: `progressMarkup(d)` — pure `(detail | null) → string`, **exported** (test seam, like `guard`); `lastBlocklists` module state (set by `renderCycle`); `progressCell(url)`; `updateProgressCells()`; `renderBlockProgress()`; `renderBlockRows` paints the `<td class="bl-prog" data-url="…">` cell in both paths (7th cell, before the × cell — 8 `cell()` appends in the real-DOM path); `renderCycle` calls the banner + in-place cell updates.

- [ ] **Step 1: Write the failing tests**

`tests/render.test.js` — following the file's teardown pattern (`finally { cleanup(); child.kill(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); }`); `refresh()` already returns the parsed cycle:

```js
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
```

`tests/ui.test.js` — the row-builder pins (the file already loads `appjs`):

```js
test('Ui_BlocklistProgressCellsAreWiredInTheRowBuilder', () => {
  // Both renderBlockRows paths emit the progress cell in the same position (7th, before the remove cell).
  assert.match(appjs, /class="bl-prog" data-url=/, 'the shim innerHTML path has no progress cell');
  assert.match(appjs, /className = 'bl-prog'/, 'the real-DOM path has no progress cell');
  const builder = /function renderBlockRows\(\)\s*\{([\s\S]*?)\n\}/.exec(appjs)[1];
  assert.equal([...builder.matchAll(/cell\(\)/g)].length, 8, 'the real-DOM path must append 8 cells per row');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/render.test.js tests/ui.test.js`
Expected: FAIL — `blProgressRows` never painted, `app.progressMarkup` undefined, no `bl-prog` in the row builder.

- [ ] **Step 3: Implement in `public/app.js`**

- Module state next to `lastCycle`: `let lastBlocklists = [];`.
- The shared renderer (pure, near the other cell builders):

```js
// One list's progress markup — the Blocklists table cell and the dashboard banner row share it.
// `d` is the last cycle's detail for that URL (null → nothing known yet). The percent clamps 0–100:
// `owned` can exceed the last fetch's size (adopted/app-banned IPs the fetch never listed).
function progressMarkup(d) {
  if (!d) return '<span class="bl-pill dim">—</span>';
  const pill = d.skip === 'not due' ? '<span class="bl-pill dim">Up to date</span>'
    : d.skip === 'fetch failed' ? '<span class="bl-pill err">Fetch failed</span>'
    : '<span class="bl-pill ok">Synced</span>';
  if (!(d.snapshotSize > 0)) {
    return pill + (d.snapshotSize === 0 ? ' <span class="muted">empty list</span>' : '');
  }
  const owned = Math.max(0, d.owned ?? 0);
  const pct = Math.min(100, Math.max(0, Math.round((owned / d.snapshotSize) * 100)));
  return `${pill} <span class="track"><span${pct === 100 ? ' class="full"' : ''} style="width:${pct}%"></span></span>`
    + ` <b class="bl-pct${pct === 100 ? ' full' : ''}">${pct} %</b> <span class="muted">${n0(owned)} / ${n0(d.snapshotSize)}</span>`;
}
```

- `const progressCell = (url) => progressMarkup(lastBlocklists.find((d) => d.url === url) ?? null);`
- `renderBlockRows`, real-DOM path: after the cap cell, before the remove button — `const prog = cell(); prog.className = 'bl-prog'; prog.dataset.url = String(obj.url ?? ''); prog.innerHTML = progressCell(obj.url);`. Shim innerHTML path, same position: `+ `<td class="bl-prog" data-url="${esc(String(obj.url ?? ''))}">${progressCell(obj.url)}</td>``.
- Banner + in-place updates:

```js
function renderBlockProgress() {
  const rows = $('blProgressRows'), foot = $('blProgressFoot');
  if (lastBlocklists.length === 0) {
    rows.innerHTML = '<div class="hint muted">No blocklist configured.</div>';
    foot.textContent = '';
    return;
  }
  rows.innerHTML = lastBlocklists.map((d) =>
    `<div class="bl-row"><span class="bl-url" title="${esc(d.url)}">${esc(d.url)}</span>${progressMarkup(d)}</div>`).join('');
  const known = lastBlocklists.filter((d) => Number.isFinite(d.snapshotSize));
  const banned = known.reduce((s, d) => s + Math.max(0, d.owned ?? 0), 0);
  const pending = known.reduce((s, d) => s + Math.max(0, d.snapshotSize - Math.max(0, d.owned ?? 0)), 0);
  foot.textContent = `${lastBlocklists.length} list(s) · ${n0(banned)} IPs banned · ${n0(pending)} pending`;
}

// In-place only: renderCycle must never rebuild the table rows — the URL/scenario/cap inputs hold
// in-progress edits the user has not saved.
function updateProgressCells() {
  for (const tr of document.querySelectorAll('#blockRows tr')) {
    const cell = tr.querySelector('td.bl-prog');
    if (!cell) continue;
    cell.innerHTML = progressMarkup(lastBlocklists.find((d) => d.url === cell.dataset.url) ?? null);
  }
}
```

- `renderCycle`: after the `statBlock*` lines set `lastBlocklists = Array.isArray(c.blocklists) ? c.blocklists : [];`, then `guard('blProgressRows', renderBlockProgress);` and `guard('blockRows', updateProgressCells);` (both guard hosts exist; a crash in one must not blank the other).
- Export seam: add `progressMarkup` to the `export { ... }` line.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/render.test.js tests/ui.test.js` then `node --test tests/`
Expected: PASS, whole suite green (210+ tests; the existing render tests drive disabled-list cycles → empty banner state, no crash).

- [ ] **Step 5: Browser spot-check**

Start the dev server (`node server.js` with a scratch `PERMABAN_DATA_DIR`, background job), open `http://127.0.0.1:8780/?v=N` with a fresh N (HTML caches), and verify: the banner card sits between the KPIs and the charts ("No blocklist configured." with no lists); with one saved list the banner row + table Progress cell show pill/bar/%/counter; dragging a dashboard card still reorders (banner untouched — it has no `data-card`); a row edit in progress survives a live cycle. Kill the server afterwards.

- [ ] **Step 6: Commit**

```bash
git add -- public/app.js tests/render.test.js tests/ui.test.js
git commit -m "feat(ui): blocklist progress — banner card, table cells updated in place, shared markup"
```

---

## Ledger notes (record deviations as they happen)

- Counter format: the spec example shows `114 800 / 140 000` (space-grouped); the app's convention everywhere is `n0()` (en-US comma grouping) — the plan pins `n0()`.
- Footer copy: spec shows `N lists`; the app convention for counts is `list(s)` — the plan pins `${n} list(s)`.
- 100 % rendering: spec says "100 % renders green, otherwise the accent gradient" — pinned as: bar fill green at 100 % (`.full`), accent gradient otherwise; the % number keeps its own colour.
- Table-cell states in the shim: `updateProgressCells` is a no-op under the shim (`querySelectorAll` → []); the states are pinned through `progressMarkup` (exported seam) + the banner rows, and the cell wiring through the static row-builder test (Task 4).