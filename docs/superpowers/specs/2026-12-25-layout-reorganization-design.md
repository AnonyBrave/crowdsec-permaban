# Layout reorganization — columns & dashboard cards

Date: 2026-12-25 · Status: draft (builder check pending) · Companion spec: `docs/superpowers/specs/2026-12-25-blocklist-progress-design.md`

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
- **Widths** via `table-layout: fixed` + a `<colgroup>`; per-column pixel widths persisted and clamped to a min/max (e.g. 60–600px). Double-click a column edge = auto-fit that column (nice-to-have).
- **Dashboard:** each card gets a stable `data-card` key; reorder = reorder the grid nodes + persist the order array. Content fills target cards by id, so moving DOM nodes doesn't break fills. The full-width "Events per day" chart stays **anchored** (a different layout tier); the 6 KPI cards + 3 chart cards reorder.
- **Persistence:** one versioned `localStorage` key (e.g. `permaban.layout.v1`) holding `{ columns: { candidates: { order, widths }, banned: { order, widths } }, dashboard: { order } }`. Loading merges saved values over defaults; Reset clears back to defaults.
- **Reset button:** a single global control (placement — e.g. topbar near the theme switcher — is a builder detail).

## Left to the builder

- Exact **Pointer Events mechanics**: drag threshold (to tell a click from a drag), drop-target highlighting, resize-handle hit zone, cursor/ghost feedback.
- **`<colgroup>` lifecycle**: tbody repaints (via `innerHTML`) must not clobber the colgroup — keep it outside the tbody.
- Integrating drag on `<th>` **without breaking sort-on-click** (stopPropagation / threshold).
- **localStorage schema versioning** + migration when the key version bumps.
- **Test strategy:** pure functions for order/width application + a persistence round-trip under the shim; gesture code exercised manually.
- **Visual polish** matching existing app styling (drag ghost, drop indicator, resize cursor).

## Sequencing (recommendation)

Build this reorganization **before** (or alongside) the committed-but-unbuilt blocklist-progress feature, so its new "Progress" column and dashboard banner card plug into the reorder system from day one instead of being retrofitted.

## Tests (shim-aware)

- Layout state: defaults; applying a custom order reorders `th` + row cells; widths clamp to min/max; persistence round-trip (save→load) under the shim's `localStorage` guard.
- Dashboard: a reorder array reorders card nodes; fills still land on the right cards after a reorder.
- Sort still works after a reorder; Reset restores defaults.