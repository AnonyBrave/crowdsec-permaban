# Implementation Plan — Incremental decision sync + external-ban notifications

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop re-downloading all ~220k CrowdSec decisions every cycle (fetch only the delta via a decision-ID watermark), and notify Discord on every new ban PermaBan did not issue itself.

**Architecture:** The local NDJSON store becomes the cache: `since.decisions` holds the newest decision **ID** already held; `CrowdSecSource` pages decisions newest-first and stops at the first page whose min ID is already known. Expiry is computed locally from `expiresAt`; a 24 h full re-sync is the safety net for server-side deletions and id-order anomalies. External-ban detection rides the incremental delta and reuses the existing `notify` seam + `banEmoji`.

**Tech Stack:** Node ≥ 18 ESM, zero npm dependencies, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-19-incremental-sync-external-ban-notify.md`

## Global Constraints

- Node ≥ 18, **zero npm dependencies** — no new packages, no build step.
- TDD: every behavior change lands with a failing test first.
- Suite command (repo root): `node --test tests/` — must stay fully green (116 tests before this work).
- Do not change alert sync (already incremental via `since_ts`).
- Decision rows are keyed `source:kind:id`; timestamps are ISO-8601 UTC strings.
- Live scenarios (for reference, never hardcode): rules `Permaban/recidivist`, blocklist `Permaban/blocklist30d`. Detection must read scenarios from settings, not constants.

## Review Focus

Failure modes the spec implies that no single task's happy-path test would catch:

1. **Garbage / stale decisions watermark** (string, `NaN`, negative, huge) — must fall back to a full pull, never crash and never silently skip decisions. → pinned by Task 2.
2. **A decision with an empty or missing scenario** in the delta — must be treated as external (notified), never throw. → pinned by Task 5.
3. **A ban whose `duration` is unparseable or missing** — `banEmoji` must fall back to 🔴 and the line must still render. → pinned by Task 5.
4. **Webhook failure mid-notification** — the cycle must log it and still advance the watermark (no lost decisions, no crash). → pinned by Task 5.
5. **Read-only data dir** — the numeric watermark must not be persisted, and the next cycle must degrade to a full pull without crashing. → pinned by Task 1 (store load) + existing store-fallback tests.

---

### Task 1: Decision data model — carry `duration`, numeric decisions watermark

**Files:**
- Modify: `core/source.js` (`mapDecision`)
- Modify: `core/store.js` (`normalizeEvent`, `since` load in `load()`, `since` persist in `save()`)
- Test: `tests/source.test.js`, `tests/store.test.js`

**Interfaces:**
- Consumes: nothing (foundational).
- Produces:
  - `mapDecision(d)` now returns `duration: detail.duration ?? ''` (string) on decision events.
  - `normalizeEvent(e)` keeps `duration: e.duration ?? ''`.
  - `store.since.decisions` is a **number** (max decision ID) or `null`; `save()`/`load()` round-trip it as a number (a non-finite value loads as `null`). `store.since.alerts` stays an ISO string.

- [ ] **Step 1: Write the failing tests**

`tests/source.test.js` — a decision fixture carrying `detail.duration` maps through `fetchEvents`:
```js
const d = { id: 7, value: '9.9.9.9', created_at: '2026-12-01T00:00:00.000Z', expired: false,
            detail: { type: 'ban', action: 'ban', origin: 'crowdsec', duration: '4h' } };
// mockUi({ decisions: [d] }); const pulled = await m.source.fetchEvents();
// assert.equal(pulled.items.find(e => e.id === 7).duration, '4h');
```

`tests/store.test.js` — numeric watermark round-trips, garbage does not stick:
```js
// store.since = { alerts: null, decisions: 129 }; store.save();
// reopen: assert.equal(reopened.since.decisions, 129);
// store2.since = { alerts: null, decisions: 'oops' } -> save -> reopen: assert.equal(reopened2.since.decisions, null);
// duration: a decision row upserted with duration '48h' reloads with e.duration === '48h'; missing duration -> ''.
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/source.test.js tests/store.test.js`
Expected: FAIL (`duration` undefined; watermark not persisted as a number).

- [ ] **Step 3: Implement**

- `core/source.js` `mapDecision`: add `duration: detail.duration ?? ''` next to `expiresAt`.
- `core/store.js` `normalizeEvent`: add `duration: e.duration ?? ''`.
- `core/store.js` `load()`: for the `decisions` stream accept a **finite number** (`Number.isFinite(st.since.decisions)`) and store it; `alerts` keep the existing ISO-string rule. Non-finite → `null`.
- `core/store.js` `save()`: persist `since` as-is (number for decisions). Confirm the JSON writer already emits numbers (it does — only the load guard was string-only).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/source.test.js tests/store.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add core/source.js core/store.js tests/source.test.js tests/store.test.js
git commit -m "feat(store): carry decision duration + numeric decisions watermark"
```

---

### Task 2: Incremental decision fetch with early stop

**Files:**
- Modify: `core/source.js` (`fetchEvents` decisions branch; add a `fetchDecisions(watermark, progress)` helper)
- Test: `tests/source.test.js` (update the two watermark assertions; add incremental tests)

**Interfaces:**
- Consumes: `since.decisions` (number|null) from Task 1.
- Produces: `fetchEvents(since, progress)` returns `{ items, watermarks: { alerts: iso|null, decisions: number|null } }`. `watermarks.decisions` = max decision ID seen (number), or `null` when no decisions were held. Decision rows with `id > watermark` only, on incremental pulls.

- [ ] **Step 1: Write the failing tests**

`tests/source.test.js` — update the existing assertions first (they encode the old full-read behavior):
- Line ~57: `pulled.watermarks.decisions` becomes the **max ID** (`129` for the 100–129 fixture), not an ISO string.
- Line ~110 (`IncrementalPollSkipsAlertsItAlreadyHolds`): the second poll now returns **0** new decisions (watermark 129 held) — change the assertion to `0` and rewrite the comment ("decisions are now incremental; a held watermark yields no new rows").

Add incremental tests (helper `decision(id, ts)` exists; extend it to accept a `duration`):
```js
// (a) partial: 500 decisions ids 1..500, watermark 50 -> 450 new rows (51..500),
//     pages served === 3, watermarks.decisions === 500.
// (b) nothing new: watermark 500 -> 0 rows, pages === 1, watermark stays 500.
// (c) full pull: watermark null -> 500 rows, watermark 500.
// (d) garbage: fetchEvents({ decisions: 'not-a-number' }) -> full pull (500 rows), no crash.
//     assert via m.hits page count for /api/decisions.
```

- [ ] **Step 2: Run tests to verify it fails**

Run: `node --test tests/source.test.js`
Expected: FAIL (old code ignores the numeric watermark / returns ISO).

- [ ] **Step 3: Implement `fetchDecisions` in `core/source.js`**

Signature: `async fetchDecisions(watermark, progress) -> { rows, maxId }`.
- `watermark` finite number → page `/api/decisions` newest-first (`page=1,2,…` up to `MAX_PAGES`). For each page: map rows; collect rows with `id > watermark`; track the page's min id. **Stop** when the page's min id `<= watermark` (everything older is held) or the page returned fewer than `PAGE_SIZE` rows. `maxId` = max id over all fetched rows (fall back to `watermark` when none).
- `watermark` null/invalid → full pull (all pages, as today), `maxId` = max id over all rows (or `null` when the listing is empty).
- Reuse the existing `fetchPaged` request/progress mechanics; only the stop condition differs. Keep the `progress(line)` seam reporting pages.

Wire into `fetchEvents`: read `since?.decisions`; call `fetchDecisions`; set `watermarks.decisions` to the returned `maxId` (number|null). Alerts branch unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/source.test.js`
Expected: PASS (all watermark tests, including the updated ones).

- [ ] **Step 5: Commit**

```bash
git add core/source.js tests/source.test.js
git commit -m "feat(source): incremental decision fetch with ID-watermark early stop"
```

---

### Task 3: Local expiry in active-decision queries

**Files:**
- Modify: `core/store.js` (`activeDecisions`, `topCountries`)
- Test: `tests/store.test.js`

**Interfaces:**
- Consumes: decision rows with `expiresAt` (ISO|null) and `expired` (bool) — unchanged shape.
- Produces: a module-private helper `isEffectivelyExpired(e, now)` = `e.expired || (e.expiresAt != null && Date.parse(e.expiresAt) <= now)`. `activeDecisions()` and the `topCountries` ban set skip effectively-expired decisions.

- [ ] **Step 1: Write the failing test**

`tests/store.test.js`:
```js
// ban(301, '5.5.5.5', pastTs, { expiresAt: <1h ago ISO>, expired:false })  -> NOT in activeDecisions()
// ban(302, '6.6.6.6', now,    { expiresAt: <1h future ISO>, expired:false }) -> in activeDecisions()
// ban(303, '7.7.7.7', now,    { expired:true })                              -> NOT in activeDecisions()
// topCountries: a country whose only active ban just expired -> bannedIps empty.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/store.test.js`
Expected: FAIL (past-`expiresAt` row still listed as active).

- [ ] **Step 3: Implement**

Add `isEffectivelyExpired(e, now)` in `core/store.js`; use it in `activeDecisions()` (replace `if (e.expired) continue;`) and in `topCountries` (replace `&& !e.expired`). `now = Date.now()` captured once per call. Do **not** mutate stored rows (query-time computation only).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/store.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add core/store.js tests/store.test.js
git commit -m "feat(store): treat past expiresAt as expired in active views"
```

---

### Task 4: Pipeline orchestration — adopt numeric watermark, gate liveness, 24 h re-sync

**Files:**
- Modify: `core/pipeline.js` (constructor `since` handling, `runCycle` fetch section ~L240-280)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: `store.since.decisions` (number|null, Task 1); `source.fetchEvents` numeric watermark (Task 2); `FULL_SYNC_HOURS` constant.
- Produces: a pure helper `resyncDue(lastFullIso, now, intervalMs) -> boolean` (exported for tests). `runCycle` performs a **full** pull when the watermark is null or `resyncDue`, else **incremental**; runs `markInvisibleDecisionsExpired` **only** on full pulls; adopts `watermarks.decisions` as a number; updates a full-sync stamp on every full pull via new store methods `decisionSyncAt()` (ISO|null getter) + `setDecisionSync(ts)` (setter), mirroring the existing `listSyncAt`/`setListSync` pair, persisted in `state.json`.

- [ ] **Step 1: Write the failing tests**

`tests/pipeline.test.js` (fake source pattern already in this file — a source object with `fetchEvents`/`ban`/`findActiveBan`):
```js
// resyncDue helper: (null, now) -> true; (now-25h, now, 24h) -> true; (now-1h, now, 24h) -> false.
// runCycle, no watermark: source.fetchEvents called with since.decisions === null; full pull;
//   markInvisibleDecisionsExpired invoked; lastFull stamp set.
// runCycle, watermark held + not due: fetchEvents receives the numeric watermark;
//   markInvisibleDecisionsExpired NOT invoked (spy/flag on the fake store).
// A full pull after the watermark advances the stored since.decisions to the new max id.
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/pipeline.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement**

- Add `const FULL_SYNC_HOURS = 24;` and `export function resyncDue(lastFullIso, now, intervalMs = FULL_SYNC_HOURS * 3600000)` in `core/pipeline.js`.
- In `runCycle` fetch section: compute `full = !Number.isFinite(this.since.decisions) || resyncDue(this.lastFullDecisionSync, Date.now())`. Call `this.source.fetchEvents({ alerts: this.since.alerts, decisions: this.since.decisions }, progress)`.
- Watermark adoption: alerts keep the `Date.parse` guard; **decisions adopt the returned number** when `Number.isFinite(pulled.watermarks.decisions)`.
- `markInvisibleDecisionsExpired(...)` only when `full`.
- Persist the full-sync stamp when `full`: add `store.decisionSyncAt()` + `store.setDecisionSync(ts)` (mirror `listSyncAt`/`setListSync`; persisted in `state.json` so a restart resumes the schedule). Read it via `this.store.decisionSyncAt()` for `resyncDue`.
- Keep the existing "failed pull leaves `since` untouched" rule.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/pipeline.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add core/pipeline.js core/store.js tests/pipeline.test.js
git commit -m "feat(pipeline): incremental decision cycles with 24h full re-sync"
```

---

### Task 5: External-ban notifications

**Files:**
- Modify: `core/pipeline.js` (`runCycle` notification section ~L349-373)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: `banEmoji(duration)` (`core/format.js`); `this.notify(title, text)` / `this.notifyChunked(title, lines)` seams; decision rows with `duration` (Task 1); `full` flag from Task 4.
- Produces: on **incremental (non-full), non-firstRun** cycles, each fetched ban decision (`decisionType==='ban'`, `decisionAction!=='unban'`) whose `scenario` is not in the app's own set gets one notification. Constants: `EXTERNAL_BAN_GROUP_THRESHOLD = 20`, title `PermaBan — CrowdSec ban`.

- [ ] **Step 1: Write the failing tests**

`tests/pipeline.test.js` (fake source returns an incremental delta; capture `notify` calls):
```js
// own scenarios from settings: s.banScenario='Permaban/recidivist', blocklists[{banScenario:'Permaban/blocklist30d'}].
// delta rows: A scenario 'crowdsecurity/ssh-bf' duration '4h' country 'FR';
//             B scenario 'Permaban/recidivist' (own -> excluded);
//             C scenario 'manual/web-ui' duration '2160h' (external -> 🔴);
//             D scenario '' (empty -> external, notified, no throw).
// Expect: notify called for A, C, D (one message each); NOT for B.
// Line shape: `🟠 <ip> — <scenario> — <duration> — <country>` (country omitted when empty).
// Grouping: > 20 external bans in one cycle -> a single notifyChunked call, not 20+ notify calls.
// Webhook failure: notify throws -> cycle logs it, continues, watermark still advances.
// Full cycle (full pull) -> no external-ban notifications even if deltas contain external rows.
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test tests/pipeline.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `runCycle`, after upsert and inside the `else` (non-firstRun) notification branch, gated on `!full`:
```js
const own = new Set([s.banScenario, ...(s.blocklists ?? []).map(b => b?.banScenario)].filter(Boolean));
const external = events.filter(e => e.kind === 'decision' && e.decisionType === 'ban'
  && e.decisionAction !== 'unban' && !own.has(e.scenario ?? ''));
const lines = external.map(d => `${banEmoji(d.duration)} ${d.ip} — ${d.scenario || '(no scenario)'} — ${d.duration || '?'}${d.country ? ` — ${d.country}` : ''}`);
if (lines.length === 1) await this.notify('PermaBan — CrowdSec ban', lines[0]);
else if (lines.length > 1 && lines.length <= EXTERNAL_BAN_GROUP_THRESHOLD)
  for (const l of lines) await this.notify('PermaBan — CrowdSec ban', l);
else if (lines.length > EXTERNAL_BAN_GROUP_THRESHOLD)
  await this.notifyChunked('PermaBan — CrowdSec ban', [`${lines.length} new bans:`, ...lines]);
```
Wrap each notify in the existing failure-logging pattern (a throwing webhook is logged as an activity line, never crashes the cycle). Also `this.log(...)` each detected external ban for the activity log.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/pipeline.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add core/pipeline.js tests/pipeline.test.js
git commit -m "feat(pipeline): notify Discord on CrowdSec/manual bans PermaBan did not issue"
```

---

### Task 6: Full-suite green + live-shape sanity

**Files:**
- Test: `tests/` (whole suite)

- [ ] **Step 1: Run the whole suite**

Run: `node --test tests/`
Expected: all green (≥ 116, plus the new tests). No regressions in grid/ui/store tests.

- [ ] **Step 2: Sanity-check the live decision shape once more** (read-only, no deploy)

Confirm against the live Web UI that `detail.duration` is present on native CrowdSec decisions and that `since.decisions` adoption is numeric — a one-off `curl`/probe, recorded in the activity log by hand if useful. (No code change; this guards against a fixture-only assumption.)

- [ ] **Step 3: Final commit** (if any stragglers) and hand off for review/deploy.
