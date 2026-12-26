# Blocklist ETA + Ban Adoption/Imposition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-list ETA to 100 % in the progress UI, plus ban-loop semantics where app-banned IPs are adopted into list ownership and foreign-banned IPs receive PermaBan's permanent list ban.

**Architecture:** The pipeline computes the ETA server-side at the end of each cycle onto every list detail (`pending`, `etaSeconds`); the client only formats it inside the shared `progressMarkup`. The work loop reorders adoption (app-banned IPs adopted before the active-decision skip) and drops the foreign skip (imposition). The removal-path unban targets only decisions issued under a blocklist scenario, so foreign bans are never lifted.

**Tech Stack:** Node built-ins only (zero npm dependencies), vanilla ES-module frontend, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-26-blocklist-eta-ban-semantics-design.md`

## Global Constraints

- Zero npm dependencies; Node built-ins only.
- Tests run as `node --test tests/` from the repo root; the suite must be green at every commit.
- UI strings English; existing exact strings unchanged: "Progress", "Synced", "Up to date", "Fetch failed", "Blocklist progress", "No blocklist configured.", "IPs banned", "pending".
- No settings-schema change; the cycle payload only grows additively (`pending`, `etaSeconds`).
- The 140k-IP list must stay cheap: no new per-IP scans beyond the existing work loop; the extra per-cycle decision grouping is one O(decisions) pass on successful cycles only.
- Backward compatible: `state.json` and cycle payload shapes only grow; old builds ignore new fields.
- Never commit `.session-recovery/`; path-scoped `git add --` only.

## Review Focus

1. An IP we just banned (imposed or adopted) must not be re-POSTed on the next cycle — second sighting goes through bookkeeping only. → T1 adoption/imposition tests pin cycle-2 re-fetch issues no new ban call.
2. Imposition still obeys `capPerCycle` — foreign IPs beyond the cap defer, never POST over cap. → T1 cap test.
3. The removal path must never lift a foreign or rule-scenario decision (2026-12-21 coexistence promise). → T1 rewrite test (no unban call on foreign-only) + T2 seed updates keep the id-match tests.
4. ETA must never render NaN/negative/infinite: null size, `owned > size`, missing/zero cap. → T2 ETA tests (null + pending-0 cases) + T3 format tests (0/undefined render nothing).
5. Repeated `renderCycle` must not duplicate the ETA segment and must keep cell updates in place. → T3 no-dup + in-place tests.

---

### Task 1: Ban loop — adoption reorder, foreign imposition, tracked-branch tweak

**Files:**
- Modify: `core/pipeline.js` (work loop, ~lines 153-193)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: work-loop semantics — imposed IPs counted in `owned` and `detail.added`; adopted app-banned IPs counted in `owned` with no POST. Task 2's unban/ETA code reads the same details.

- [ ] **Step 1: Rewrite the foreign test as an imposition test (failing)**

Replace `Blocklist_DoesNotAdoptForeignActiveDecisions` (tests/pipeline.test.js ~line 517) with `Blocklist_ImposesPermanentBanOnForeignDecisions`: seed `harness([banDecision(200, '7.7.7.7', new Date().toISOString())], listSettings(), async () => '7.7.7.7')`. Cycle 1 asserts: `r.blocklistAdded === 1`; the ban call for `7.7.7.7` carries the row scenario `'blocklist/permaban'`; `h.store.blockEntry('7.7.7.7')` is tracked; the cycle detail's `owned === 1`. (The leaving-the-lists "never lifts" half belongs to Task 2, whose scenario-matched unban implements it — see Task 2 Step 4.)

- [ ] **Step 2: Add the adoption test (failing)**

New test `Blocklist_AdoptsAppBannedIps_WithoutRePosting`: `harness([], listSettings(), async () => '1.2.3.4\n5.6.7.8')`; before the cycle call `h.store.recordAutoBan('1.2.3.4', null, '', 0, 'permaban: test')`. Cycle asserts: ban calls are exactly `['5.6.7.8']` (no POST for the app-banned IP); detail `owned === 2`, `added === 1`; `h.store.blockEntry('1.2.3.4')` tracked. Rewind the stamp and run cycle 2 (same content): assert no new ban call at all (bookkeeping only).

- [ ] **Step 3: Add the cap test (failing)**

New test `Blocklist_ImpositionStillObeysCapPerCycle`: `listSettings({ capPerCycle: 1 })`, content `'1.1.1.1\n2.2.2.2'`, seed one foreign decision on `2.2.2.2`. Cycle 1 asserts: exactly one ban call (`1.1.1.1`), detail `added === 1`, and `2.2.2.2` deferred (its `owned` stays 0).

- [ ] **Step 4: Run the focused tests to verify they fail**

Run: `node --test tests/pipeline.test.js`
Expected: the three named tests FAIL (imposition currently skips foreign IPs; adoption unreachable behind the `byIp.has` skip).

- [ ] **Step 5: Implement the work-loop changes in `core/pipeline.js`**

In the no-entry branch of the work loop, in this order: cap check (unchanged), then the `isAutoBanned(ip)` adoption (`recordBlockBan(ip, f.url); continue;` — no POST) moved **above** the decision skip, then the `byIp.has(ip) continue` line **deleted** so foreign-decision IPs fall through to `eligible.push({ ip, rebanned: false })`. In the tracked (`orig`) branch, replace `if (!wasAbsent || byIp.has(ip)) continue;` with `if (!wasAbsent || (byIp.has(ip) && this.store.isAutoBanned(ip))) continue;`. Update the branch comments to the new semantics (adopt app-banned first; impose on foreign; a live own ban skips the re-ban).

- [ ] **Step 6: Run the focused tests, then the full suite**

Run: `node --test tests/pipeline.test.js` then `node --test tests/`
Expected: PASS; full suite green (rule-path coexistence tests untouched — they live in the candidate path, not the work loop).

- [ ] **Step 7: Commit**

```bash
git add -- core/pipeline.js tests/pipeline.test.js
git commit -m "feat(pipeline): adopt app-banned list IPs and impose on foreign decisions"
```

---

### Task 2: Unban scenario-matching + `pending`/`etaSeconds` fields

**Files:**
- Modify: `core/pipeline.js` (removal path ~lines 202-232; end of `syncBlocklist` after the owned pass)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: Task 1's work-loop semantics (imposed/adopted IPs tracked).
- Produces: per detail `pending: number | null` and `etaSeconds: number | null` (null while `snapshotSize` is null; 0 when pending is 0); unban targets only decisions under a configured blocklist scenario. Task 3 consumes `d.etaSeconds`.

- [ ] **Step 1: Extend the `banDecision` helper with an optional scenario**

In `tests/pipeline.test.js`, the `banDecision` helper (~line 26) stamps no `scenario` (decisions default to foreign-looking `''`). Add an optional `scenario` option defaulting to `''` so own-scenario decisions can be seeded; existing call sites keep working unchanged.

- [ ] **Step 2: Update the two unban-by-id tests' seeds (they pin the old lookup)**

The tests asserting `h.source.calls.some((c) => c.unban === 101)` (~line 425) and `... c.unban === 10)` (~line 570, `BlocklistsUnion_PresenceProtects_AndLongestGraceWinsTheGlobalWindow`) seed decisions with no scenario; under scenario-matched unban those seeds would find no own decision. Pass the banning row's scenario in their `banDecision` seeds (`'blocklist/abuseA'` for the union test's row A; the row scenario of whichever list issued the ban in the first test). Assertions stay the same.

- [ ] **Step 3: Add the ETA tests (failing)**

New tests: `BlocklistEta_PendingAndSecondsPerCycle` — `listIps(10)` content, `listSettings({ capPerCycle: 2 })`: cycle 1 asserts detail `pending === 8` and `etaSeconds === 240` (ceil(8/2) cycles × 60 s); rewind the stamp, cycle 2 asserts `pending === 6`, `etaSeconds === 180`. `BlocklistEta_ZeroPendingAndNullSize` — `capPerCycle: 200`: cycle 1 asserts `pending === 0`, `etaSeconds === 0`; a fetcher that throws (`async () => { throw new Error('x'); }`) on a fresh harness asserts `snapshotSize === null`, `pending === null`, `etaSeconds === null`.

- [ ] **Step 4: Add the imposed-IP removal test (failing)**

New test `BlocklistUnban_NeverLiftsForeignBansOnRemoval`: seed `harness([banDecision(200, '7.7.7.7', new Date().toISOString())], listSettings(), async () => '7.7.7.7')` — Task 1's imposition makes cycle 1 track the IP with the foreign decision live. Then: set the content to `''`, rewind the stamp, run a cycle (absence window opens), set `entry.removedAt` to a past stamp, run the final cycle and assert: no call with `c.unban === 200` (the foreign decision is never lifted), no unban call of any id, `h.store.blockEntry('7.7.7.7') === undefined` (completeBlockUnban without a POST), and the foreign scenario never appears in any call.

- [ ] **Step 5: Run the focused tests to verify they fail**

Run: `node --test tests/pipeline.test.js`
Expected: the four named tests FAIL (no `pending`/`etaSeconds` fields yet; unban still picks the order-dependent `byIp.get` entry).

- [ ] **Step 6: Implement unban scenario-matching in the removal path**

On successful cycles, group the cycle's active decisions per IP once (`Map ip → decisions[]`, newest first — the existing `activeDecisions()` call already iterates once; build both maps from it). Build the own-scenario set `new Set(configs.map((c) => c.banScenario ?? s.banScenario))`. In the unban step: pick the first decision for the IP whose `scenario` is in the set; none → `completeBlockUnban(ip); continue;` (no POST, no cap consumed); one → require cap room as today (`relevant.find((x) => x.remaining > 0)`), then `unban` its id. `unbansSkipped` accounting unchanged.

- [ ] **Step 7: Implement the ETA fields at the end of `syncBlocklist`**

After the owned pass: `const pollMs = Math.max(5, s.pollIntervalSeconds ?? 60) * 1000;` then per detail: `d.pending = d.snapshotSize === null ? null : Math.max(0, d.snapshotSize - (d.owned ?? 0));` and `d.etaSeconds = d.pending === null ? null : d.pending === 0 ? 0 : Math.ceil(d.pending / Math.max(1, cfg.capPerCycle)) * (pollMs / 1000);` with `cfg` looked up by URL from `configs` (a detail without a config row cannot happen — every detail is built from a config).

- [ ] **Step 8: Run the focused tests, then the full suite**

Run: `node --test tests/pipeline.test.js` then `node --test tests/`
Expected: PASS; full suite green.

- [ ] **Step 9: Commit**

```bash
git add -- core/pipeline.js tests/pipeline.test.js
git commit -m "feat(pipeline): scenario-matched unban and per-list ETA fields"
```

---

### Task 3: ETA rendering in the shared progress markup

**Files:**
- Modify: `public/app.js` (`progressMarkup`, ~line 41)
- Test: `tests/render.test.js`

**Interfaces:**
- Consumes: Task 2's `d.etaSeconds` (`number | null`).
- Produces: the ETA segment inside `progressMarkup` (shared by the banner row and the table cell, so both update in place); internal pure `fmtEta(seconds) → string`.

- [ ] **Step 1: Write the failing format tests**

In `tests/render.test.js`, extend the `progressMarkup` fixture test: `etaSeconds: 960` → output contains `≈ 16 min`; `5400` → `≈ 1h 30m`; `3600` → `≈ 1h`; `90000` → `≈ 1d 1h`; `0`, `null`, and absent → no `≈` in the output. Keep the existing clamp/state assertions unchanged (their fixtures carry no `etaSeconds`, so the segment must not appear).

- [ ] **Step 2: Write the failing wiring tests**

Using the `runUi()` pattern: `renderCycle` with a detail carrying `etaSeconds: 960` → the banner host innerHTML contains `≈ 16 min`; a second `renderCycle` with the same detail does not duplicate the segment (no-dup pattern); `updateProgressCells` flips the `td.bl-prog` innerHTML in place with the segment (in-place pattern, no row rebuild).

- [ ] **Step 3: Run the focused tests to verify they fail**

Run: `node --test tests/render.test.js`
Expected: the new tests FAIL (no ETA segment yet).

- [ ] **Step 4: Implement `fmtEta` and the segment in `public/app.js`**

Pure `fmtEta(seconds)`: minutes = round(seconds / 60); `< 60` → `≈ N min`; `< 1440` → `≈ Hh[ Mm]` (minutes part omitted when 0); else `≈ Dd[ Hh]` (hours part omitted when 0). In `progressMarkup`, after the counter span, append ` <span class="muted">` + fmt + `</span>` only when `d.etaSeconds > 0`. Keep `progressMarkup(d)`'s signature pure (argument-only reads).

- [ ] **Step 5: Run the focused tests, then the full suite**

Run: `node --test tests/render.test.js` then `node --test tests/`
Expected: PASS; full suite green (existing markup pins carry no `etaSeconds` and stay byte-identical).

- [ ] **Step 6: Commit**

```bash
git add -- public/app.js tests/render.test.js
git commit -m "feat(ui): per-list ETA to 100 % in the progress banner and cells"
```

## Ledger notes (record deviations as they happen)

- ETA wording pinned by Task 3 tests: `≈ N min` / `≈ Hh Mm` / `≈ Dd Hh` (zero parts omitted) — the spec left wording to the builder.
- The unban scenario set uses `row.banScenario ?? s.banScenario`; a row renamed mid-flight leaves old decisions unmatchable (stale tracking until the next completion path) — accepted in the spec Rulings.
- `etaSeconds` uses the configured poll interval; the 30 s error-cycle cadence is ignored (spec Rulings).