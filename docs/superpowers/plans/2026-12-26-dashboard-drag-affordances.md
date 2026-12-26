# Dashboard drag affordances + live-reorder animation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make dashboard card drag & drop discoverable (grab cursor + ⠿ handle) and animate it Notion-style: the dragged card follows the cursor while sibling cards make room live, then everything settles with a smooth snap.

**Architecture:** Pure CSS affordances on the existing `[data-card]` cards; `wireCardDrag` in `public/app.js` gains a lift/follow phase (transform on the dragged card) and a live-reorder phase (midpoint crossing moves DOM nodes, siblings animate via a small hand-rolled FLIP helper). Drop commits the DOM order through the existing `setDashboardOrder`.

**Tech Stack:** Vanilla JS + CSS (zero npm deps — repo rule), Node built-in test runner (`node --test tests/`), browsermcp for the manual gesture checks.

**Spec:** `docs/superpowers/specs/2026-12-26-dashboard-drag-affordances-design.md`

## Global Constraints

- Zero npm dependencies; Node built-ins only; tests run as `node --test tests/` from the repo root.
- Conventional commits; stage with path-scoped `git add -- <paths>`; never commit `.session-recovery/`.
- Card contract (unchanged): draggable cards are `[data-card]` direct children of `.kpis.wide` (KPI cards, `class="card kpi"`) or `.charts` (chart cards, `class="chart card"`); the sparkline card has no `data-card` and stays anchored.
- Gesture contract (unchanged): a press landing on `a, button` inside a card never starts a drag; the 4px horizontal threshold still separates click from drag; pointer capture on the host keeps the drag alive outside the container.
- New class contract: the dragged card carries `dragging` while the gesture is active; release adds `snap` for the settle transition.

## Review Focus

- Press on the card's download link/button must stay a click, never a drag — pinned in Task 2's guard (`closest('a, button')` guard + capture still present).
- Touch scroll over a card must stay native: the browser cancels the pointer, cleanup must leave no `dragging`/transform/`userSelect` residue — pinned in Task 2's guard (pointercancel path).
- Drop after dragging past the container edge (capture path): order commits, no stuck selection — pinned in Task 3's browser check.
- `prefers-reduced-motion: reduce` must disable the FLIP/snap transitions — pinned in Task 1's guard + browser check.
- Order persists across reload after a live-reordered drop — pinned in Task 3's browser check (reload, order sticks).

---

### Task 1: CSS affordances (grab cursor, ⠿ handle, drag styles, reduced motion)

**Files:**
- Modify: `public/style.css`
- Test: `tests/ui.test.js`

**Interfaces:**
- Consumes: nothing (pure CSS).
- Produces: the class contract Task 2/3 rely on — `.dragging` (lifted card: shadow, `scale(1.02)`, `z-index:5`, `cursor:grabbing`, no transform transition), `.dragging.snap` (settle: `transition: transform 160ms ease`), hover handle `[data-card]::after` with `content:'⠿'`.

- [ ] **Step 1: Write the failing test** in `tests/ui.test.js` (read `style.css` via `fs`, same pattern as the existing guards — the file already reads `public/` files; add `const stylecss = read(path.join(PUBLIC, 'style.css'));` next to the other reads):

```js
test('Ui_DragAffordancesAreStyled', () => {
  assert.ok(stylecss.includes('cursor:grab'), 'draggable cards must show the grab cursor');
  assert.ok(stylecss.includes('cursor:grabbing'), 'an active drag must show the grabbing cursor');
  assert.ok(stylecss.includes('⠿'), 'the hover handle glyph is missing');
  assert.ok(/\.dragging\b/.test(stylecss), 'no .dragging lift styles');
  assert.ok(/\.dragging\.snap\b/.test(stylecss), 'no .dragging.snap settle transition');
  assert.ok(stylecss.includes('prefers-reduced-motion'), 'animations must honour reduced motion');
});
```

- [ ] **Step 2: Run it to verify it fails** — `node --test tests/ui.test.js` → FAIL on `Ui_DragAffordancesAreStyled`.

- [ ] **Step 3: Implement the CSS** in `public/style.css`:
  - Line 151 `.card.kpi { … cursor:default; … }` → `cursor:grab`; add the same for chart cards: `.chart.card { cursor:grab; }`.
  - Anchor + handle: `[data-card] { position:relative; }` and
    `[data-card]::after { content:'⠿'; position:absolute; top:6px; right:10px; font-size:13px; line-height:1; color:var(--muted); opacity:0; transition:opacity .15s; pointer-events:none; }`
    `[data-card]:hover::after { opacity:.65; }` — `pointer-events:none` keeps the handle out of the drag/click targets.
  - Lift + settle:
    `.dragging { cursor:grabbing; z-index:5; box-shadow:0 10px 24px rgba(0,0,0,.45); scale:1.02; }`
    `.dragging.snap { transition:transform 160ms ease; }`
  - Reduced motion at the end of the file:
    `@media (prefers-reduced-motion: reduce){ .dragging.snap, [data-card]::after { transition:none; } }`

- [ ] **Step 4: Run the tests** — `node --test tests/` → all pass (203).

- [ ] **Step 5: Commit** — `git add -- public/style.css tests/ui.test.js && git commit -m "feat(ui): drag affordances — grab cursor, hover handle, lift and settle styles"`

### Task 2: Lift + follow — the dragged card tracks the cursor

**Files:**
- Modify: `public/app.js` (`wireCardDrag`, ~line 326)
- Test: `tests/ui.test.js`

**Interfaces:**
- Consumes: `.dragging` class + styles from Task 1.
- Produces: `endDragVisual(el)` helper (removes `dragging`/`snap`, clears inline `transform`, restores `userSelect`) used by Task 3's drop path; `wireCardDrag` keeps its current signature and the existing pointerdown guards.

- [ ] **Step 1: Write the failing test** in `tests/ui.test.js` (extract the `wireCardDrag` body with the existing `builder(name)` helper pattern from `Ui_SortableColumnsAreFieldsTheServerSends`):

```js
test('Ui_CardDragLiftsAndFollowsCursor', () => {
  const wire = new RegExp('function wireCardDrag\\([\\s\\S]*?\\n\\}').exec(appjs)[0];
  assert.ok(wire.includes("classList.add('dragging')"), 'the dragged card must get the lift class');
  assert.ok(/translate\(/.test(wire) && wire.includes('e.clientX - p0.x'), 'the card must track the cursor');
  assert.ok(wire.includes("closest('a, button')"), 'a press on a card link/button must stay a click');
  assert.ok(wire.includes('setPointerCapture'), 'the drag must survive leaving the container');
  assert.ok(/pointercancel[\s\S]*endDragVisual|endDragVisual[\s\S]*pointercancel/.test(wire), 'pointercancel must clean the lift state');
});
```

- [ ] **Step 2: Run it to verify it fails** — `node --test tests/ui.test.js` → FAIL.

- [ ] **Step 3: Implement in `wireCardDrag`:**
  - Add the helper above `wireCardDrag`:

```js
function endDragVisual(el) {
  el.classList.remove('dragging', 'snap');
  el.style.transform = '';
  document.body.style.userSelect = '';
}
```

  - In `pointermove`, when the 4px threshold is first crossed (`moved = true`): record `p0 = { x: e.clientX, y: e.clientY }`, `card.classList.add('dragging')`, then set `card.style.transform = translate(dx, dy)` with `dx = e.clientX - p0.x`, `dy = e.clientY - p0.y`. On every subsequent move update the same transform (the card now follows the cursor; DOM order unchanged — Task 3 adds live reorder).
  - In `pointerup`: keep the existing drop-index commit for now, but route cleanup through `endDragVisual(dragged)` (replacing the inline `userSelect` reset).
  - In `pointercancel`: call `endDragVisual(card)` when a card is held.

- [ ] **Step 4: Run the tests** — `node --test tests/` → all pass (204).

- [ ] **Step 5: Browser smoke** — `node server.js` (port 8780, background), drag a KPI card in the browser: it lifts and follows the cursor, drops in the new order, reload keeps the order; « Reset layout » restores defaults. Kill the server.

- [ ] **Step 6: Commit** — `git add -- public/app.js tests/ui.test.js && git commit -m "feat(ui): dragged dashboard card lifts and follows the cursor"`

### Task 3: Live reorder — siblings make room (FLIP) + settle snap

**Files:**
- Modify: `public/app.js` (`wireCardDrag`, new `flipReorder` helper)
- Test: `tests/ui.test.js`

**Interfaces:**
- Consumes: `endDragVisual` + `.dragging`/`.snap` contract from Tasks 1–2.
- Produces: `flipReorder(host, mutate)` — FLIP animation around a DOM mutation of `[data-card]` siblings (exported in the module's export list next to `setDashboardOrder` for symmetry with the existing guards).

- [ ] **Step 1: Write the failing test** in `tests/ui.test.js`:

```js
test('Ui_CardDragReordersLiveWithFlip', () => {
  assert.ok(/function flipReorder\(/.test(appjs), 'no flipReorder helper');
  const wire = new RegExp('function wireCardDrag\\([\\s\\S]*?\\n\\}').exec(appjs)[0];
  assert.ok(wire.includes('flipReorder('), 'the drag must reorder siblings live through flipReorder');
  assert.ok(wire.includes("classList.add('snap')"), 'the drop must settle with the snap transition');
  assert.ok(/dataset\.card/.test(wire) && !/before\.dataset\.card/.test(wire), 'drop commits the DOM order, not the old midpoint splice');
});
```

- [ ] **Step 2: Run it to verify it fails** — `node --test tests/ui.test.js` → FAIL.

- [ ] **Step 3: Implement:**
  - `flipReorder(host, mutate)`: snapshot `getBoundingClientRect()` of every `[data-card]` in `host`; run `mutate()`; for each snapshot whose rect moved, apply the inverse `translate` with `transition:'none'`, then on the next frame (`requestAnimationFrame`) set `transition:'transform 160ms ease'` and clear the transform; clear inline transition/transform on `transitionend`. The dragged card is excluded (it carries its own cursor-following transform).
  - In `pointermove` (only while `moved`): compute the insertion index exactly like the current drop logic (`before` = first sibling whose horizontal midpoint is past `e.clientX`); when that index differs from the card's current index, call `flipReorder(host, () => host.insertBefore(dragged, beforeEl))` — and compensate the dragged card's own transform for the layout shift it just underwent (clear transform → measure rect → mutate → measure rect → adjust `p0`-relative dx/dy by the rect delta → reapply), so the card stays glued to the cursor.
  - In `pointerup` (when `moved`): `dragged.classList.add('snap')`, `endDragVisual`-style transform clear **without** removing `dragging` yet so the 160ms settle plays, commit the order from the live DOM (`keys = [...host.querySelectorAll('[data-card]')].map(el => el.dataset.card)` → `setDashboardOrder(...)`), then after the settle (`transitionend` once, or a 200ms `setTimeout` fallback) drop `dragging`/`snap` and clear inline styles. Remove the old drop-index splice block — the midpoint logic now lives in `pointermove`.

- [ ] **Step 4: Run the tests** — `node --test tests/` → all pass (205).

- [ ] **Step 5: Browser verification** (server + browsermcp, then kill the server): drag a KPI card across two siblings — siblings slide live as the cursor crosses midpoints; on release the card settles into its slot; order persists after reload; drag released outside the container commits and leaves `userSelect` clean; with `prefers-reduced-motion: reduce` emulated, no transitions play; « Reset layout » still restores everything.

- [ ] **Step 6: Commit** — `git add -- public/app.js tests/ui.test.js && git commit -m "feat(ui): dashboard cards make room live while dragging — FLIP reorder + settle snap"`

---

## Post-plan (not a task)

Fresh-subagent review of the whole branch diff, then push `main`, CI deploys, TrueNAS `docker compose pull && up -d` (routine established this session).