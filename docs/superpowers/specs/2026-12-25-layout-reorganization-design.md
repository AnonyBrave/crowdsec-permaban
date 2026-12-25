# Layout reorganization — columns & dashboard cards

Date: 2026-12-25 · Status: builder-checked, pending approval · Companion spec: `docs/superpowers/specs/2026-12-25-blocklist-progress-design.md`

## Intent & why

The user is the solo admin of PermaBan, a LAN tool for permanent IP banning. They watch a lot of blocklists and IPs and want the UI to match how they actually work: put the columns they care about first, size them to fit, and arrange the dashboard cards around what they glance at. Pure UI personalization — no change to banning behavior.

## Goals

- Drag-to-reorder **and** drag-to-resize columns on the **Candidates** and **Banned** grids.
- Drag-to-reorder the **dashboard cards** (KPI cards + chart cards).
- Persist the layout in **localStorage** (per browser), with a **Reset layout** control.

## Non-goals / anti-goals

- The **Blocklists** settings table and the **Activity log** stay fixed — a form and a log, not data grids.
- **No card resizing/span control** in v1 (order only); noted as a possible extension.
- **No server-side sync** — layout lives in the browser, like the theme.
- **No column show/hide** (a different feature).
- **No keyboard/a11y reorder controls** in v1 — drag-only was chosen; noted as future work.

## Constraints

- **Zero npm dependencies.** Drag/resize must be vanilla JS using native **Pointer Events**.
- **Tests run under a DOM shim without `createElement`.** Drag *gestures* are not unit-testable; the layout **state**, **persistence**, and **apply-to-DOM** logic *are* (established repo pattern: export helpers, test the logic).
- **Theme precedent:** `localStorage` wrapped in `try/catch`; the app keeps running on the in-memory choice alone.
- Grids already sort on `th[data-key]` click — **sort must keep working** alongside drag.

## Approaches considered

1. **Native Pointer Events drag & drop (CHOSEN).** Full control, zero deps, works with mouse and touch. Tradeoff: the most code, and the gesture itself can't be unit-tested under the shim (the logic can).
2. **Settings panel** (lists + arrows + width fields). Fully testable, no gestures — but less direct than "rearrange it myself". The user preferred direct manipulation.
3. **External library** (SortableJS etc.). Ruled out outright by the zero-dependency constraint.

## The how — decided

- **Column order is per-grid state** (an array of column keys). `renderGrid` emits each row's cells in that order — *not* post-render DOM moves — so sorting, paging, and re-renders always honor the saved order.
- **Column keys** are the existing `th[data-key]` values (`ip`, `country`, `score`, …). The trailing action column (no `data-key`) stays **pinned last**.
- **Widths** via `<colgroup>` + `table-layout: fixed`, but only **after the first resize**: until then tables keep `table-layout: auto` (today's content-based sizing — personalization changes nothing until you personalize). On the first resize, snapshot every column's current rendered width into the colgroup, then switch that table to fixed. Per-column widths persisted and clamped to a min/max (e.g. 60–600px). Double-click a column edge = auto-fit that column (nice-to-have); resetting widths removes the colgroup and returns to auto.
- **Dashboard:** each card gets a stable `data-card` key; reorder = reorder the grid nodes + persist the order — **per container**: `.kpis.wide` and `.charts` are two grids with different card sizes, so the order is two arrays (`dashboard.kpis`, `dashboard.charts`), with no cross-container moves (a dragged card must never render at the wrong size). Content fills target cards by id, so moving DOM nodes doesn't break fills. Full-width items — the "Events per day" sparkline and the blocklist-progress banner (companion spec) — stay **anchored**; span control is a non-goal.
- **Persistence:** one versioned `localStorage` key (e.g. `permaban.layout.v1`) holding `{ columns: { candidates: { order, widths }, banned: { order, widths } }, dashboard: { kpis, charts } }`. Loading merges saved values over defaults: a default column/card **missing** from the saved order takes its **default position** (not appended — new items show up where they belong); saved keys **no longer** in defaults are dropped silently. Reset clears back to defaults.
- **Reset button:** a single global control (placement — e.g. topbar near the theme switcher — is a builder detail).

## Left to the builder

- Exact **Pointer Events mechanics**: drag threshold (to tell a click from a drag), drop-target highlighting, resize-handle hit zone, cursor/ghost feedback.
- **`<colgroup>` lifecycle**: tbody repaints (via `innerHTML`) must not clobber the colgroup — keep it outside the tbody.
- Integrating drag on `<th>` **without breaking sort-on-click** (stopPropagation / threshold).
- **localStorage schema versioning** + migration when the key version bumps.
- **Test strategy:** pure functions for order/width application + a persistence round-trip under the shim; gesture code exercised manually.
- **Visual polish** matching existing app styling (drag ghost, drop indicator, resize cursor).

## Relationship to the blocklist-progress feature

The two features are **independent**: blocklist-progress's "Progress" column lands in the Blocklists table (fixed by scope) and its banner card is full-width (anchored here), so neither needs to wait for this system, nor the reverse. The merge rules above mean future columns or cards integrate by simply updating defaults. Build order between the two is free.

## Tests (shim-aware)

- Layout state: defaults; applying a custom order reorders `th` + row cells; widths clamp to min/max; persistence round-trip (save→load) under the shim's `localStorage` guard.
- Dashboard: a reorder array reorders card nodes; fills still land on the right cards after a reorder.
- Sort still works after a reorder; Reset restores defaults.
- Merge: a saved order missing a new default column places it at its default position; saved keys no longer in defaults are dropped.
- Default look: no colgroup / no fixed-layout class until the first resize; resetting widths returns to auto.