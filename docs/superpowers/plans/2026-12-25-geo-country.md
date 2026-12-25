# Geo Country Lookup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve IP→country locally from a cached DB-IP dataset for candidates with no country data, and treat an unknown country as foreign (auto-ban) instead of suggest-only.

**Architecture:** A new `core/geo.js` module parses the DB-IP IP-to-Country-Lite CSV (3 columns: `ip_start,ip_end,country`, dotted-quad v4 / colon v6) into sorted bounds arrays with binary-search lookup; a `GeoCountry` wrapper downloads the monthly `.csv.gz` into `<dataDir>/geo/` when missing or stale and degrades to "no country" on any failure. The pipeline enriches empty-country candidates in place after scoring and before `evaluate()`; `rules.js` loses its unknown→suggest early return so unknown falls through to the foreign branch.

**Tech Stack:** Node ≥ 18 built-ins only (`node:fs`, `node:zlib`, `node:path`, global `fetch`) — zero npm dependencies. Tests: `node --test tests/` from the repo root (~4.5 s, 162 tests today).

**Spec:** `docs/superpowers/specs/2026-12-25-geo-country-design.md`

## Global Constraints

- Zero npm dependencies; node built-ins only. Node ≥ 18 (`fetch` is already used by `core/source.js`).
- Every test stays offline: dataset downloads go through an injected fetcher, enrichment through an injected fake geo.
- `GeoCountry.lookup()` must never throw and never return anything but `''` or a 2-letter uppercase code.
- Reason strings and UI copy stay in English, matching existing style.
- Conventional commits (`feat:`, `fix:`, `test:`, `docs:`); never commit `.session-recovery/`.
- Full suite green before each commit: `node --test tests/`.

## Review Focus

The spec implies these failure modes; each is pinned by a test in the owning task:

1. IPv6 candidate IPs must not crash or mis-resolve the lookup → Task 2 v6 tests (hit, `::` compression, malformed v6 skipped).
2. Garbage in the dataset (malformed rows, corrupt gz, missing file) must degrade to "no country", never into the pipeline → Task 2 skip tests + Task 3 corrupt/absent tests.
3. First run without network: lookups return `''`, and the new unknown→foreign policy still applies from day one → Task 3e + Task 4c.
4. A known country from alert `source.cn` must never be overwritten by the dataset → Task 4d.
5. The master auto-ban switch must still win over an unknown-country auto-ban → Task 1 `UnknownCountry_MasterSwitchOff_StillSuggests`.

---

### Task 1: rules.js — unknown country is treated as foreign

**Files:**
- Modify: `core/rules.js`
- Test: `tests/rules.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `evaluate(profile, settings)` — an empty/unknown `profile.country` now flows through the normal path (`isSafeCountry('')` is false → foreign → `AutoBan` when `autoBanEnabled`). `isUnknownCountry` stays exported (unchanged behaviour, still tested at rules.test.js:105).

- [ ] **Step 1: Write the failing tests** — in `tests/rules.test.js`, replace `UnknownCountry_IsSuggestOnly` (lines 78-86) with two tests:

```js
test('UnknownCountry_TreatedAsForeign_IsAutoBanned', () => {
  for (const country of ['', '   ', 'Unknown', 'unknown']) {
    const p = profile('1.2.3.4', { bans: 5, country });       // score clears every threshold
    p.score = 9000;
    const d = evaluate(p, settings());
    assert.equal(d.action, Action.AutoBan);
    assert.match(d.reason, /recidivist \(5 bans\)/);
    assert.ok(!/unknown country/.test(d.reason));             // treated like the rest — no special suffix
  }
});

test('UnknownCountry_MasterSwitchOff_StillSuggests', () => {
  const p = profile('1.2.3.4', { bans: 5, country: '' });
  p.score = 9000;
  const s = settings();
  s.autoBanEnabled = false;
  const d = evaluate(p, s);
  assert.equal(d.action, Action.Suggest);
  assert.match(d.reason, /auto-ban disabled/);
});
```

- [ ] **Step 2: Run to verify failure** — `node --test tests/rules.test.js`. Expected: the new auto-ban test FAILS (old code returns `Suggest` + "unknown country"); the master-switch test may already pass.

- [ ] **Step 3: Implement** — in `core/rules.js`: delete the early return at lines 50-51 (`if (isUnknownCountry(profile.country)) return { action: Action.Suggest, … }`), and update the header comment block (line 2): replace "candidate + country unknown / empty → suggest" with "unknown country → treated as foreign (not safe-listed)". Keep `isUnknownCountry` exported.

- [ ] **Step 4: Run full suite** — `node --test tests/`. Expected: all green. `tests/grid.test.js:81` uses a static reason fixture (not `evaluate`-produced) and needs no change; no other test encodes unknown→suggest (verified by grep).

- [ ] **Step 5: Commit** — `git add core/rules.js tests/rules.test.js` + `git commit -m "feat(rules): treat unknown country as foreign (auto-ban), not suggest-only"`.

---

### Task 2: core/geo.js — CSV parsing + binary-search lookup

**Files:**
- Create: `core/geo.js`
- Test: `tests/geo.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces (Task 3 builds on these):
  - `ipToNumber(ip) → BigInt | null` — dotted-quad v4 → `Number` (uint32, exact in double); colon v6 (with `::` compression) → `BigInt`; anything else (empty, malformed, non-string) → `null`. Input is trimmed; v6 is lower-cased.
  - `parseGeoCsv(text) → { lookup(ip) → 'XX' | '', count }` — parses DB-IP IP-to-Country-Lite CSV: RFC4180, no header, exactly 3 comma-separated columns `ip_start,ip_end,country`. Rows that fail to parse (bad bounds, non-2-letter country) are skipped. `count` is the number of accepted rows. `lookup` returns `''` for unknown IPs, invalid input, or an empty dataset.

- [ ] **Step 1: Write the failing tests** — create `tests/geo.test.js` with a fixture and assertions:

```js
const CSV = [
  '1.0.0.0,1.0.0.255,US',
  '8.8.8.0,8.8.8.255,us',                 // lowercase code normalises to US
  '2001:db8::,2001:db8::ffff,FR',
  'not,an,ip',                            // malformed: skipped
  '9.9.9.9,8.8.8.8,DE',                   // start > end: skipped
  '172.16.0.0,172.31.255.255,ZZ',         // 3-letter code: skipped
].join('\n');
```

Assert: `count === 3`; boundary hits `1.0.0.0`→US, `1.0.0.255`→US, `8.8.8.100`→US; miss `1.0.1.0`→''; v6 hit `2001:db8::1`→FR and `2001:db8::ffff`→FR; v6 miss `2001:db9::1`→''; invalid inputs `''`, `'abc'`, `null`, `'1.2.3.4.5'`→''; empty text → `count === 0`, lookup ''. Also `ipToNumber('8.8.8.8')` is a finite Number, `ipToNumber('2001:db8::1')` is a BigInt, `ipToNumber('nope')` is null.

- [ ] **Step 2: Run to verify failure** — `node --test tests/geo.test.js`. Expected: FAIL (module missing).

- [ ] **Step 3: Implement `core/geo.js`** — two exports:
  - `ipToNumber`: v4 → split on `.`, require 4 octets 0-255, combine into a Number; v6 (contains `:`) → expand `::` (left groups + right groups, zero-fill the middle to 8 groups), parse hex groups into a BigInt; else `null`.
  - `parseGeoCsv`: split lines, skip blanks, `split(',')` requiring ≥3 parts, parse both bounds via `ipToNumber`, country must match `/^[A-Za-z]{2}$/` (upper-case it); collect `{start, end, cc}`; **sort by start**; binary search in `lookup`: find the greatest `start ≤ ip`, accept when `ip ≤ end`. Keep v4 bounds as Number and v6 as BigInt in two separate sorted arrays (v4 dominates and must stay cheap; the deployment's RAM is tight) — route on `ip.includes(':')`.

- [ ] **Step 4: Run to verify pass** — `node --test tests/geo.test.js` then `node --test tests/`. Expected: green.

- [ ] **Step 5: Commit** — `git add core/geo.js tests/geo.test.js` + `git commit -m "feat(geo): parse DB-IP country CSV + binary-search lookup"`.

---

### Task 3: core/geo.js — GeoCountry (download, cache, staleness) + README attribution

**Files:**
- Modify: `core/geo.js` (add `GeoCountry`)
- Test: `tests/geo.test.js` (append)
- Modify: `README.md`

**Interfaces:**
- Consumes: `parseGeoCsv` from Task 2.
- Produces (Task 4 wires this): `class GeoCountry { constructor(dir, fetcher = fetch); async ensure(); lookup(ip) → 'XX' | '' }` — `ensure()` downloads/loads/parses the dataset (memoised; concurrent calls share one promise); `lookup()` is synchronous and never throws.

- [ ] **Step 1: Write the failing tests** — append to `tests/geo.test.js`, using a temp dir and a fake fetcher that records calls and returns `zlib.gzipSync(fixtureCsv)`:
  - (a) empty cache dir + working fetcher → `await geo.ensure()` then `lookup('8.8.8.8') === 'US'`; a `dbip-country-lite-<YYYY>-<MM>.csv.gz` file exists under `<dir>/geo/`; the fetch URL matches `https://download.db-ip.com/free/dbip-country-lite-<YYYY>-<MM>.csv.gz` for the current month.
  - (b) current-month cache file already present → fetcher never called; lookup still works.
  - (c) only a stale-month file present → fetcher called for the current month.
  - (d) current-month fetch throws → falls back to the previous month's URL; that succeeds → lookup works.
  - (e) all fetches fail and no cache → `ensure()` resolves, `lookup('8.8.8.8') === ''` (never throws).
  - (f) corrupt cache file (garbage bytes, current month) + no network → lookup '' and the corrupt file is not trusted.

- [ ] **Step 2: Run to verify failure** — `node --test tests/geo.test.js`. Expected: the new GeoCountry tests FAIL.

- [ ] **Step 3: Implement `GeoCountry`** — constructor stores `dir` + `fetcher`. `ensure()` (memoised promise): scan `<dir>/geo/` for `dbip-country-lite-*.csv.gz`, parse the `YYYY-MM` from each filename, keep the newest; when none exists or the newest month is older than the current month, try downloading the current month, then the previous month (`fetch` → `arrayBuffer` → `gunzipSync` → validate through `parseGeoCsv` → write via tmp-file + `renameSync`); on any failure keep the existing cache. Parse the chosen file once (`parseGeoCsv`), store the index. `lookup(ip)`: if not yet ensured or no index, return `''` — but the pipeline always calls `ensure()` first (Task 4), so `lookup` stays sync. All errors inside `ensure` are caught; `lookup` never throws.
  - **README attribution** (fold into this task): add a line/section — "IP geolocation data: [DB-IP IP to Country Lite](https://db-ip.com), © DB-IP.com, licensed under CC BY 4.0." — placed near the existing credits/data notes.

- [ ] **Step 4: Run to verify pass** — `node --test tests/geo.test.js` then `node --test tests/`. Expected: green.

- [ ] **Step 5: Commit** — `git add core/geo.js tests/geo.test.js README.md` + `git commit -m "feat(geo): monthly DB-IP dataset download + data-dir cache + attribution"`.

---

### Task 4: pipeline + server wiring — enrich candidates before rules

**Files:**
- Modify: `core/pipeline.js` (constructor option + enrichment step)
- Modify: `server.js` (import + wire `geo`)
- Test: `tests/pipeline.test.js`

**Interfaces:**
- Consumes: `GeoCountry` (Task 3), new `evaluate` semantics (Task 1), candidate fixtures in `tests/pipeline.test.js` (`harness`, direct `new Pipeline({...})` pattern at line 740).
- Produces: `Pipeline` accepts an optional `geo` (default `null`); when present and any candidate has an empty country, the pipeline `await`s `geo.ensure()` once, then fills `c.country` in place for every empty-country candidate before the rules loop. `server.js` passes `geo: new GeoCountry(path.join(dir, 'geo'))` (where `dir` is the effective data dir, server.js:38).

- [ ] **Step 1: Write the failing tests** — in `tests/pipeline.test.js`, mirror the direct-construction pattern (line 740) and the `initialized: true` setting used to avoid baseline suppression. Seed ≥ `recidivistBanThreshold` ban-decision rows for one IP with no country (decision rows carry `country: ''`), `autoBanEnabled: true`, then:
  - (a) fake `geo: { lookup: () => 'US', ensure: async () => {} }` → the candidate is auto-banned (foreign), `ensure` was called.
  - (b) fake geo returning `'FR'` (safe list `['FR']`, score below the safe gate) → suggest, reason matches `/safe country/`.
  - (c) no `geo` option → the unknown-country candidate is auto-banned (new default behaviour from Task 1).
  - (d) candidate whose profile already carries a country (seed an alert with `cn: 'FR'`) + fake geo that would return `'US'` → the ban/suggest decision uses FR (dataset never overwrites a known country).
  - (e) `ensure()` rejects → the cycle completes, the candidate is treated as unknown (auto-banned per Task 1), no crash.

- [ ] **Step 2: Run to verify failure** — `node --test tests/pipeline.test.js`. Expected: (a), (b), (e) FAIL (no enrichment yet); (c) may already pass via Task 1.

- [ ] **Step 3: Implement** —
  - `core/pipeline.js`: constructor gains `geo = null` in the options destructure (line 38) + `this.geo = geo;`. After the `candidates` array is built and sorted (line 412) and before the rules loop (line 422): when `this.geo` is present, `await this.geo.ensure()` inside a try/catch (a rejecting `ensure` logs one activity line and leaves countries empty — test (e)), then for every candidate with an empty `country`, `const cc = this.geo.lookup(c.ip); if (cc) c.country = cc;`. The enriched country then flows into `evaluate`, the auto-ban marker (`recordAutoBan` already receives `c.country`), the candidate list and the CSV export — no other changes.
  - `server.js`: add `import { GeoCountry } from './core/geo.js';` and pass `geo: new GeoCountry(path.join(dir, 'geo')),` in the `new Pipeline({...})` options (line 59-64).

- [ ] **Step 4: Run full suite** — `node --test tests/`. Expected: all green, offline.

- [ ] **Step 5: Commit** — `git add core/pipeline.js server.js tests/pipeline.test.js` + `git commit -m "feat(pipeline): enrich unknown-country candidates from the geo dataset before rules"`.

---

### Task 5: full verification + deploy to TrueNAS

**Files:** none (operational).

- [ ] **Step 1: Full suite + push** — `node --test tests/` green; `git push origin main`.
- [ ] **Step 2: Deploy** — via the established SSH protocol (pwsh here-string → base64 → `ssh -i …id_ed25519_truenas root@192.168.1.30`): in `/mnt/.ix-apps/app_mounts/dockge/stacks/permaban`, `docker compose pull && docker compose up -d --force-recreate`, sleep, verify the in-container marker + `docker ps` health.
- [ ] **Step 3: Watch the first cycles** — `curl -s http://127.0.0.1:8780/api/state` in-container: confirm the geo dataset downloads on the first cycle (activity line or cycle timing), candidates now carry countries, and the expected burst: the ~5 100 unknown-country CAPI recidivists auto-ban (foreign ones) with ONE storm-summary webhook message; safe-country ones fall to the safe-country path. Confirm no `NOTIFY FAILED`/cycle crash, store growth sane.
- [ ] **Step 4: Report** — tell the operator what the first cycle did (ban count, storm message, countries resolved).