# Layout Reorganization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user drag-reorder and drag-resize the Candidates/Banned table columns and drag-reorder the dashboard cards, persisted per browser in localStorage with a reset control.

**Architecture:** A new dependency-free ES module `public/layout.js` owns all layout state (defaults, localStorage persistence, pure order/merge/width math) and exports it for tests. `public/app.js` imports it and applies it at render time: row builders emit `<td>`s in the saved column order, header cells get DOM-ordered by the saved order, dashboard card containers get reordered by `data-card` keys. Widths apply through a `<colgroup>` + `table-layout: fixed` that only engages after the first resize (tables stay `auto` until then). Drag gestures are native Pointer Events in app.js — deliberately untested by unit tests; the logic they drive is what gets tested.

**Tech Stack:** Vanilla JS ES modules, native Pointer Events, `localStorage` (try/catch-guarded, theme precedent), Node built-in test runner (`node --test tests/`), existing DOM-shim test pattern.

**Spec:** `docs/superpowers/specs/2026-12-25-layout-reorganization-design.md`

## Global Constraints

- Zero npm dependencies — Node built-ins and browser APIs only.
- English UI strings, matching existing app copy style.
- Conventional commits; stage with path-scoped `git add --`; never commit `.session-recovery/`.
- Run the full suite from the repo root: `node --test tests/` — it must stay green after every task.
- `public/app.js` keeps its existing single `export { ... }` statement; new exports are appended to that one list (ui.test.js asserts on its shape).
- The DOM shim used by `tests/grid.test.js` has no `createElement` and no `localStorage` — layout code must degrade gracefully under it, exactly like the theme code does.
- Drag gestures (Pointer Events) are exercised manually in a browser, never by unit tests; every testable decision lives in `public/layout.js` pure functions or in the render paths.

## Review Focus

- A localStorage entry that is not valid JSON, or valid JSON of the wrong shape (arrays where objects belong, strings where numbers belong), must fall back to defaults instead of breaking page load — the theme code's try/catch precedent extended to every field. *Pinned by Task 1 tests.*
- A saved column order from an older version that no longer matches the shipped columns (renamed or removed keys, new keys added) must merge predictably: missing defaults land at their default position, unknown saved keys drop silently. *Pinned by Task 1 tests.*
- Column widths must clamp to the 60–600px bounds even when hand-edited localStorage or a drag past the edge tries to exceed them. *Pinned by Task 1 tests.*
- Column reordering must not break sorting: clicking a moved header still sorts by its key, and the ▲/▼ indicator still tracks the active sort. *Pinned by Task 2 tests.*
- Reordering dashboard cards must not break content fills: every card id (`statTotal`, `donut`, `sparkline`, …) still resolves after a reorder, and the full-width sparkline card never moves. *Pinned by Task 4 tests.*
- Reset must restore the untouched look exactly: default column order, no colgroup, `table-layout: auto`, default card order. *Pinned by Tasks 3 and 4 tests.*

---

### Task 1: `public/layout.js` — layout state module

**Files:**
- Create: `public/layout.js`
- Create: `tests/layout.test.js`

**Interfaces:**
- Consumes: nothing (first task).
- Produces (all imported by Task 2/3/4 from `./layout.js`):
  - `LAYOUT_KEY = 'permaban.layout.v1'` (string constant)
  - `COL_DEFAULTS = { candidatesGrid: [...], bannedGrid: [...] }` — arrays of column-key strings in default order: candidates `['ip','country','score','eventCount','scenarioCount','banCount','firstSeen','lastSeen','reason']`, banned `['ip','country','scenario','origin','events','bans','score','createdAt','expiresAt','autoBannedByApp']` (exactly the `th[data-key]` values, in index.html order)
  - `CARD_DEFAULTS = { kpis: ['events','candidates','banned','issued','blocklist'], charts: ['recidivism','scenarios','countries'] }`
  - `clampWidth(px: number) -> number` — clamps to `[60, 600]`, non-finite → 60
  - `mergeOrder(saved: unknown, defaults: string[]) -> string[]` — saved entries that exist in defaults keep their relative order, missing defaults are inserted at their default index, unknown saved keys dropped
  - `loadLayout(read: () => string | null) -> LayoutState` — `read` is an injectable getter (the caller passes `() => localStorage.getItem(LAYOUT_KEY)` inside try/catch, mirroring the theme pattern); result: `{ columns: { candidatesGrid: { order, widths }, bannedGrid: { order, widths } }, dashboard: { kpis, charts } }` where `widths` is `{ [colKey]: number }` (possibly empty)
  - `saveLayout(write: (key: string, value: string) => void, state: LayoutState) -> void` — JSON-stringifies and calls `write`; the caller wraps in try/catch
  - `resetLayout(remove: (key: string) => void) -> void` — calls `remove(LAYOUT_KEY)`
  - `applyWidthsToColgroup(widths: Record<string, number>, keys: string[]) -> string` — returns `<colgroup>` markup: one `<col style="width:NNNpx">` per key present in widths, in the given (current display) key order; empty object → empty string
  - `defaultLayout() -> LayoutState` — fresh defaults, no widths

Note: `getLayoutState()`, `setLayoutColumns`, `colgroupMarkup`, `applyColgroup`, `setWidth`, `resetColumnWidths`, `setDashboardOrder`, `applyDashboardOrder`, `resetLayoutAll` are app.js-level functions defined in Tasks 2–4; each task's Interfaces block declares them before its tests use them.

- [ ] **Step 1: Write the failing test file** `tests/layout.test.js`

```js
// Layout state module: defaults, merge rules, clamps, persistence round-trip — the pure logic the drag
// gestures drive. No DOM, no shim: layout.js is plain ES module state math, importable directly.
import test from 'node:test';
import assert from 'node:assert/strict';

const L = await import('../public/layout.js');
```

Tests to write (each one a `test()` with the exact assertions below):

1. `Layout_DefaultsMatchIndexHtmlColumns` — `L.COL_DEFAULTS.candidatesGrid` deep-equals `['ip','country','score','eventCount','scenarioCount','banCount','firstSeen','lastSeen','reason']`; `L.COL_DEFAULTS.bannedGrid` deep-equals `['ip','country','scenario','origin','events','bans','score','createdAt','expiresAt','autoBannedByApp']`. Also read `public/index.html` with `fs` and assert every `th data-key` of `candidatesGrid`/`bannedGrid` (same regex approach as `tests/grid.test.js` `headerList`) appears in the matching defaults array — pins the two lists together so a future column can't be added to one and not the other.
2. `Layout_CardDefaults` — `L.CARD_DEFAULTS.kpis` deep-equals `['events','candidates','banned','issued','blocklist']`; `.charts` deep-equals `['recidivism','scenarios','countries']`. (The `data-card` attributes in index.html are pinned by Task 4 — that task adds them.)
3. `Layout_ClampWidthBounds` — `clampWidth(30) === 60`, `clampWidth(900) === 600`, `clampWidth(250) === 250`, `clampWidth(NaN) === 60`, `clampWidth(Infinity) === 600`.
4. `Layout_MergeOrderRules` — `mergeOrder(['lastSeen','ip'], DEFAULTS.candidates)` → `['lastSeen','ip','country','score','eventCount','scenarioCount','banCount','firstSeen','reason']` (kept entries keep relative order; the rest fill their default indices); `mergeOrder(['ip','ghost'], DEFAULTS.candidates)` → defaults with `ghost` dropped; `mergeOrder(null, DEFAULTS.candidates)` → defaults copy; `mergeOrder('nonsense', DEFAULTS.candidates)` → defaults copy.
5. `Layout_PersistenceRoundTrip` — build a fake store: `let mem = null; const read = () => mem; const write = (k, v) => { mem = v; };` then `saveLayout(write, state)` with a state carrying custom order + widths `{ ip: 320, score: 90 }`, and `loadLayout(read)` returns the same shape back. `loadLayout(() => null)` returns `defaultLayout()`. `loadLayout(() => '{broken json')` returns `defaultLayout()`. `loadLayout(() => JSON.stringify({ columns: { candidatesGrid: { order: 'not-an-array' } }, dashboard: 42 }))` returns `defaultLayout()` (wrong-shape fallback per field, never throws).
6. `Layout_ResetClearsKey` — `resetLayout((k) => { removed = k; })` → `removed === L.LAYOUT_KEY`.
7. `Layout_ColgroupMarkup` — pinned markup: `'<colgroup>' + keys.filter((k) => widths[k]).map((k) => `<col style="width:${widths[k]}px"/>`).join('') + '</colgroup>'` — **no `<col>` for keys absent from widths** (they stay auto). Assertions: `applyWidthsToColgroup({ ip: 320, score: 90 }, ['ip','country','score'])` → `'<colgroup><col style="width:320px"/><col style="width:90px"/></colgroup>'`; `applyWidthsToColgroup({}, ['ip','score'])` → `''`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/layout.test.js`
Expected: FAIL — cannot import `../public/layout.js` (file does not exist).

- [ ] **Step 3: Implement `public/layout.js`**

Plain ES module, no imports, top comment in the style of the other `public/` modules. Export exactly the constants and functions from the Interfaces block. `mergeOrder` walks defaults, building the result: for each default key, if it appears in the saved array (after filtering saved to known keys) take saved items in their saved order — implementation: start from saved keys filtered to defaults (deduped, relative order kept), then append missing defaults **at their default indices** (rebuild by index). `loadLayout` parses inside a per-field safe access: every field validated (`Array.isArray`, numeric widths ≥ 60 after clamp), any invalid field falls back to its default. Widths object: keep only finite numbers, each through `clampWidth`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/layout.test.js`
Expected: PASS (all 7 tests).

- [ ] **Step 5: Full suite + commit**

Run: `node --test tests/`
Expected: all green.

```bash
git add -- public/layout.js tests/layout.test.js
git commit -m "feat(ui): layout state module — defaults, merge rules, width clamps, persistence"
```

---

### Task 2: Column order — apply saved order to grids at render time

**Files:**
- Modify: `public/app.js`
- Modify: `tests/grid.test.js`

**Interfaces:**
- Consumes (Task 1): `loadLayout`, `saveLayout`, `resetLayout`, `COL_DEFAULTS`, `mergeOrder`, `LAYOUT_KEY` from `./layout.js`; `defaultLayout()` for the boot state.
- Produces (used by Tasks 3–4):
  - `layoutState` — module-level state in app.js: `{ columns: { candidatesGrid: { order, widths }, bannedGrid: { order, widths } }, dashboard: { kpis, charts } }`
  - `getLayoutState() -> LayoutState` — the state object itself (test seam; treat as read-only)
  - `colOrder(name: 'candidatesGrid' | 'bannedGrid') -> string[]` — the grid's current display order of `data-key` columns (the action column is not in it; it stays last by construction)
  - `persistLayout() -> void` — `saveLayout` into a try/catch-guarded `localStorage.setItem`
  - `setLayoutColumns(name, order) -> void` — set the grid's order, persist, `renderGrid(name)`
  - `applyHeaderOrder(name) -> void` — reorder the `<thead><tr>` cells to the saved order (no-op under the shim); called at boot and by Task 4's reset

- [ ] **Step 1: Write the failing tests** — append to `tests/grid.test.js` (same shim boot; the shim has no localStorage, so app.js must boot on defaults):

1. `Grid_ColumnsRenderInDefaultOrderWithReorder` — after `renderCycle` with the existing CAND fixture, each rendered candidate row's `<td>`s follow `COL_DEFAULTS.candidatesGrid` order: assert row 1's cells contain, in order, the ip `10.0.0.9`, country `FR`, score `3,500`, events `1,200`, scenarios `4`, bans `4`, firstSeen, lastSeen, verdict (reuse the fixture's expected display strings). Then — the reorder hook: app.js exports `setLayoutColumns(name, order)` (see step 3); call it with a rotated order (e.g. banned grid `['scenario','ip',...defaults rotated]`), `renderGrid('bannedGrid')`, and assert the banned rows' `<td>`s come out in that order.
2. `Grid_HeaderReorderKeepsSortWorking` — after `setLayoutColumns('candidatesGrid', rotated)`, fire the header click handler for `th data-key="score"` (the shim's `headersById` listeners), assert rows sort by score as before (▼ indicator logic untouched — existing tests cover the indicator; here only prove sorting by a moved column still works).
3. `Grid_LayoutSurvivesBadStorage` — before importing app.js a second time is NOT needed (module cache); instead assert the boot contract statically: `appjs` source includes `try { localStorage` near the layout load (same regex-assert style as `Ui_ThemeSwitchAndHeaderTitleWired`), and `loadLayout` is called with a getter wrapped in try/catch.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/grid.test.js`
Expected: FAIL — `setLayoutColumns` is not exported; row cell order assertions fail against the current hard-coded `<td>` sequence only if the test asserts via the new seam (write the default-order assertions against today's markup first — they pass — then the rotated-order assertion fails).

- [ ] **Step 3: Implement in `public/app.js`**

- Import the layout module: `import { loadLayout, saveLayout, resetLayout, defaultLayout, COL_DEFAULTS, mergeOrder, LAYOUT_KEY, applyWidthsToColgroup, clampWidth } from './layout.js';` (only what this task uses — final import set may shrink/grow in Task 3; that's fine).
- Boot state near the theme block (~line 143): `let layoutState = defaultLayout(); try { layoutState = loadLayout(() => localStorage.getItem(LAYOUT_KEY)); } catch {}` — then `mergeOrder` inside `loadLayout` already normalized orders against defaults.
- Add `function setLayoutColumns(name, order) { layoutState.columns[name].order = order; persistLayout(); renderGrid(name); }` where `persistLayout()` calls `saveLayout((k, v) => localStorage.setItem(k, v), layoutState)` inside try/catch. Export `setLayoutColumns` (append to the existing single `export { ... }` list).
- Refactor `rowCandidate`/`rowBanned`: keep every existing cell's exact markup (classes, `title`s, tags, buttons, `fadeRowAttr`) but move each `<td>` body into a per-key function map `CAND_CELLS = { ip: (c) => ..., country: ..., ... }` and `BAN_CELLS = { ... }`; the row builders become `` `<tr${fadeRowAttr(fade)}>` + colOrder(name).map((k) => CAND_CELLS[k](row)).join('') + actionsTd + `</tr>` `` — the action `<td class="actions">` stays hard-coded last (it has no `data-key`).
- Header DOM order: in the existing `for (const name of Object.keys(grids))` wiring loop, after wrapping labels, reorder the `<thead><tr>` cells to the saved order. Get the row via `document.querySelectorAll(`#${name} thead tr`)` — the grid shim's `querySelectorAll` returns `[]` for any selector outside its `th[data-key]` regex, so the shim is a natural no-op with no extra guard — then `for (const key of order) { const th = cell-for-key; tr.appendChild(th); }` (`appendChild` of an existing node moves it; the action `<th>` with no `data-key` is re-appended last). Sort-click handlers live on the header objects themselves, so moving nodes never re-attaches or drops them.
- Sort/drag disambiguation contract for now: keep the existing `click` sort handler untouched; Task 3 adds Pointer Events around it (a click that never moved the pointer still fires `click` natively).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/grid.test.js && node --test tests/`
Expected: PASS — new tests green, and the pre-existing grid/render/ui tests (which assert the current `<td>` sequence via innerHTML) still pass because default order = today's order.

- [ ] **Step 5: Commit**

```bash
git add -- public/app.js tests/grid.test.js
git commit -m "feat(ui): grids render columns in saved order — drag-ready cell map, sort unaffected"
```

---

### Task 3: Column resize — drag handles, colgroup, fixed layout

**Files:**
- Modify: `public/app.js`
- Modify: `public/style.css`
- Modify: `tests/grid.test.js`

**Interfaces:**
- Consumes (Tasks 1–2): `clampWidth`, `applyWidthsToColgroup`, `layoutState.columns[name].widths`, `persistLayout()` from Task 2.
- Produces:
  - `setWidth(name: string, key: string, px: number) -> void` — clamps via `clampWidth`, stores, persists, re-applies colgroup (exported for tests, mirrors `setLayoutColumns`)
  - `resetColumnWidths(name: string) -> void` — empties `widths`, removes colgroup + fixed class (exported for tests)
  - `colgroupMarkup(name: string) -> string` — `applyWidthsToColgroup(widths, colOrder(name))` for that grid (exported for tests)
  - `applyColgroup(name: string) -> void` — inserts/updates/removes the `<colgroup>` in the table DOM + toggles the `.fixed` class (no-op under the shim)
  - CSS: `table.grid.fixed { table-layout: fixed; }` and `th .col-resize { ... }` handle styling

- [ ] **Step 1: Write the failing tests** — append to `tests/grid.test.js`:

1. `Grid_SetWidthClampsAndPersists` — `setWidth('candidatesGrid', 'ip', 30)` then `layoutState` inspection through the exported seam `getLayoutState()` (add to the export list): `widths.ip === 60`; `setWidth(..., 'ip', 900)` → `600`; `setWidth(..., 'score', 250)` → `250`. (Pure logic; no DOM measurement needed — the shim never measures.)
2. `Grid_ColgroupMarkupFromWidths` — `applyColgroup()` (exported; builds markup from `layoutState.columns[name].widths` + `colOrder(name)` and, in the shim, stores it on the fake table element's `innerHTML` prefix — simpler: export `colgroupMarkup(name) -> string` and assert `colgroupMarkup('candidatesGrid') === '<colgroup><col style="width:60px"/></colgroup>'` after setting only `ip`) — no `<colgroup>` in output when widths are empty.
3. `Grid_ResetWidthsBackToAuto` — after setting widths, `resetColumnWidths('candidatesGrid')` → `widths` empty, `colgroupMarkup` returns `''`.
4. Static pairing in `tests/ui.test.js` style (append a small test or extend the grid pairing test): `style.css` contains `table.grid.fixed` with `table-layout: fixed`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/grid.test.js`
Expected: FAIL — `setWidth`, `getLayoutState`, `colgroupMarkup`, `resetColumnWidths` not exported.

- [ ] **Step 3: Implement**

- app.js: `function setWidth(name, key, px) { layoutState.columns[name].widths[key] = clampWidth(px); persistLayout(); applyColgroup(name); }`; `applyColgroup(name)` inserts/updates a `<colgroup>` as the first child of the `<table>` — guard the whole thing on `typeof table.insertBefore === 'function'` (the grid shim's `getElementById` auto-mints fake elements without `insertBefore`, so this is a no-op there, not a crash); toggle the `.fixed` class on the table when `Object.keys(widths).length > 0` (the shim's classList has add/remove only — use both). `resetColumnWidths(name)` empties widths, persists, removes colgroup + `.fixed`. Call `applyColgroup(name)` once per grid at boot (after the header reorder block) so a reload with saved widths re-applies them.
- Pointer Events gesture (browser-only code, untested by design, keep it small and isolated in one function `wireColumnResize(name)`): on each `th[data-key]`, append `<span class="col-resize">` (a 6px-wide absolutely positioned grip on the header's right edge; `th` gets `position:relative` in CSS); `pointerdown` on the grip → `setPointerCapture`, track `pointermove` deltas, on move ≥ 4px set `document.body.style.userSelect='none'` and live-preview the width (write the px straight into the colgroup being built); on `pointerup` commit via `setWidth(name, key, startWidth + delta)`. A pointer sequence that never exceeds the 4px threshold commits nothing and lets the native `click` (sort) through. Double-click on the grip = remove that column's width (auto-fit back): `delete widths[key]` + persist + re-apply.
- style.css: `table.grid th { position:relative; }` (only if not already positioned), `.col-resize { position:absolute; top:0; right:0; width:6px; height:100%; cursor:col-resize; touch-action:none; }`, `table.grid.fixed { table-layout:fixed; }`, plus `table.grid td { overflow:hidden; text-overflow:ellipsis; }` under `.fixed` so narrowed columns clip cleanly.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/grid.test.js && node --test tests/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- public/app.js public/style.css tests/grid.test.js
git commit -m "feat(ui): column resize — pointer drag, colgroup widths, fixed layout after first resize"
```

---

### Task 4: Dashboard card reorder + reset control

**Files:**
- Modify: `public/index.html`
- Modify: `public/app.js`
- Modify: `public/style.css`
- Modify: `tests/ui.test.js`

**Interfaces:**
- Consumes (Task 1): `CARD_DEFAULTS`, `mergeOrder`, `layoutState.dashboard`; (Task 2): `persistLayout()`.
- Produces:
  - `data-card` keys on the 5 KPI cards (`events`, `candidates`, `banned`, `issued`, `blocklist`) and the 3 chart cards (`recidivism`, `scenarios`, `countries`) in index.html
  - `applyDashboardOrder() -> void` — reorders `.kpis.wide` and `.charts` children by `layoutState.dashboard.kpis` / `.charts` (browser DOM `appendChild` sequence; shim no-op)
  - `setDashboardOrder(container: 'kpis' | 'charts', order: string[]) -> void` (exported for tests)
  - `resetLayoutAll() -> void` — `resetLayout(remove)` + reset state to `defaultLayout()` + re-render grids + `applyDashboardOrder()` (exported; wired to the new `#layoutResetBtn`)

- [ ] **Step 1: Write the failing tests** — append to `tests/ui.test.js`:

1. `Ui_DashboardCardsCarryDataCardKeys` — index.html: the 5 `.card.kpi` divs carry `data-card="events|candidates|banned|issued|blocklist"` in document order; the 3 `.charts > .chart.card` carry `data-card="recidivism|scenarios|countries"`; the `chart-full` sparkline card carries **no** `data-card` (it stays anchored — assert its opening div has no data-card attribute).
2. `Ui_LayoutResetButtonWired` — index.html carries `<button id="layoutResetBtn"` inside `.side-foot` (below the theme radiogroup); app.js exports `resetLayoutAll` and contains `$('layoutResetBtn').addEventListener('click'` wiring; app.js source includes the localStorage key `'permaban.layout.v1'`.
3. `Ui_DashboardOrderMerge` — pure-logic test through the app seam: `setDashboardOrder('kpis', ['banned','events'])` then a fresh `loadLayout`-style merge check is overkill — instead assert `setDashboardOrder` reorders in state (`getLayoutState().dashboard.kpis` deep-equals `['banned','events','candidates','issued','blocklist']` after merge with defaults) and that `applyDashboardOrder()` under the shim does not throw.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/ui.test.js`
Expected: FAIL — no `data-card` attributes, no `#layoutResetBtn`, no `resetLayoutAll`/`setDashboardOrder` exports.

- [ ] **Step 3: Implement**

- index.html: add `data-card="…"` to the 8 card divs (values per the Interfaces block); add below the theme radiogroup in `.side-foot`: `<button id="layoutResetBtn" class="ghost-btn" title="Restore the default column and card layout">Reset layout</button>` (style `.ghost-btn` as a small muted text button consistent with existing footer styling).
- app.js: import `CARD_DEFAULTS` (already imported list extended); boot: orders already merged by `loadLayout`. `applyDashboardOrder()`: guard the whole body on `typeof document.querySelector === 'function'` first — the grid shim's `document` has no `querySelector` at all, so the guard must wrap the lookup, not just the node ops. Then for each container (`.kpis.wide`, `.charts`), `for (const key of order) { const el = host.querySelector(`[data-card="${key}"]`); if (el) host.appendChild(el); }` (appendChild of an existing node moves it; unlisted/anchored cards keep their position — the sparkline lives outside both containers so it never moves). `setDashboardOrder(container, order)`: `layoutState.dashboard[container] = mergeOrder(order, CARD_DEFAULTS[container])`, persist, `applyDashboardOrder()`. Boot calls `applyDashboardOrder()` once. `resetLayoutAll()`: `resetLayout((k) => localStorage.removeItem(k))` in try/catch, `layoutState = defaultLayout()`, `persistLayout()`, `renderGrid('candidatesGrid')`, `renderGrid('bannedGrid')`, `applyDashboardOrder()`, and re-apply column header order (factor the Task 2 header-reorder snippet into `applyHeaderOrder(name)` called from both boot and reset). Wire the button. Card drag: `wireCardDrag(container)` — pointerdown on a card (guard: only when the pointer target is not a link/button/anchor inside the card), 4px threshold, then reorder on `pointerup` by computing the drop index from sibling midpoints (`getBoundingClientRect`), commit via `setDashboardOrder`. Keep it in one isolated function like `wireColumnResize`.
- Extend the single `export { ... }` list with `setLayoutColumns`, `setWidth`, `resetColumnWidths`, `getLayoutState`, `colgroupMarkup`, `setDashboardOrder`, `resetLayoutAll`, `applyDashboardOrder` as created across tasks (final list is whatever the tests import).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/ui.test.js && node --test tests/`
Expected: PASS — and the existing `Ui_ThemeSwitchAndHeaderTitleWired` pairing test still passes (the footer gained a button; its regexes are unchanged).

- [ ] **Step 5: Full suite, manual check, commit**

Run: `node --test tests/` — all green.

Manual browser check (the only place gestures get exercised): `node server.js`, open the page, verify: drag a column header (order sticks after reload), drag a column edge (width sticks, table goes fixed), double-click an edge (column returns to auto), drag KPI/chart cards (order sticks after reload), Reset layout restores everything, sort still works on a moved column, filter still matches moved columns.

```bash
git add -- public/index.html public/app.js public/style.css tests/ui.test.js
git commit -m "feat(ui): dashboard card drag-reorder + reset layout control"
```

---

## Out of scope (do not build)

- Blocklists table / Activity log column moves; card resize/span; cross-container card moves; column show/hide; keyboard reorder controls; server-side layout sync.