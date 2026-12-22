# Design — PermaBan direct LAPI (remove the Web UI from the runtime path)

Status: **PROPOSAL — awaiting approval.** Spike evidence collected live against `http://192.168.1.30:8080` on 2026-12-22.

## 1. Goal

PermaBan talks to the CrowdSec LAPI directly (port 8080) instead of through TheDuffman85/crowdsec-web-ui (port 3000).
Wins: one less dependency in the ban path, one HTTP request per poll instead of ~27 paged ones, no nginx Basic layer,
native incremental filtering. The Web UI keeps running for the human dashboard — nothing about it changes.

## 2. Spike evidence (all verified live)

| Fact | Evidence |
|---|---|
| Auth = `POST /v1/watchers/login` `{machine_id, password, scenarios}` → `{token}` | 200 + JWT (1h TTL), `scenarios: []` accepted with no side effect |
| Login **requires a User-Agent with exactly one `/`** | CrowdSec `middlewares/v1/jwt.go`: `strings.Split(UA, "/")` must yield 2 parts, else 401 even with correct password (this caused the earlier false "incorrect Username or Password") |
| Authenticated calls = `Authorization: Bearer <token>` | All reads below pass with it |
| `GET /v1/alerts?since=<Go duration>&limit=0&simulated=false&include_capi=false` | 200; 5351 rows / 9.4 MB for 24h; array response, **no pagination** |
| Alert fields | `id` (numeric) + `uuid`, `created_at`, `start_at`, `events_count`, `scenario`, `machine_id`, `simulated`, `decisions[]`, `source` |
| **Country IS available**: real detection alerts carry `source.cn` (+ `ip`, `as_name`, `as_number`, `latitude`, `longitude`) | e.g. `source: {cn:"SE", ip:"13.53.200.171", as_number:"16509", …}`; manual-decision alerts have minimal source (scope+value only) |
| `since` accepts **Go durations only** (`168h`, `1h30m`) — ISO timestamps rejected (HTTP 500) | `pkg/database/alertfilter.go` `handleTimeFilters` + live probe |
| Unknown query params → HTTP 400 | `alertfilter.go` default case |
| `?value=<ip>` filter works, stays tiny per IP | `value=185.177.72.68&since=720h` → 2 rows / 1.3 KB |
| `GET /v1/decisions` (any filter) → **403 for machine tokens** | live probe; machines cannot list decisions — the Web UI itself never does (it derives decisions from the alerts edge) |
| `decisions[]` edge on alerts: `{duration, id, origin, scenario, scope, simulated, type, value}` — no expiry field | live probe |
| `DELETE /v1/decisions/{id}` is **authorized** for machine tokens | nonexistent id → 500 "doesn't exist" (not 403) → treat as idempotent success |
| Bans are created via `POST /v1/alerts` (manual-alert payload), duration in Go style (`876000h` = 100y, already PermaBan's format) | Web UI `lapi.ts` `addDecisions` + PermaBan `tests/server.test.js` |
| Compose credentials `crowdsec-web-ui` / `CROWDSEC_PASSWORD` **are valid** | login 200 with them |

## 3. Architecture

`core/source.js` keeps its public interface — the pipeline does not change:

```
fetchEvents(since, progress) → { items: [alertEvents, decisionEvents], watermarks: { alerts, decisions } }
ban(ip, duration, reason, scenario)   → { success, message, ids }
unban(decisionId)                     → { success, message, deleted }
findActiveBans(ip)                    → rows[] | null (null = unreliable, caller keeps old behaviour)
testConnection()                      → throws SourceAuthException / SourceException
```

Class name `CrowdSecSource` stays (it is still the CrowdSec source — now via LAPI). Internals are replaced:
Basic-auth nginx client → JWT client. `tests/source.test.js` is rewritten; pipeline/store/scoring/rules tests
(136 green today) must stay untouched and green — they mock the source interface, not HTTP.

New env vars (compose): `PERMABAN_LAPI_URL`, `PERMABAN_LAPI_USER`, `PERMABAN_LAPI_PASSWORD`,
optional `PERMABAN_LAPI_MACHINE` (default `crowdsec-web-ui`). Old `PERMABAN_BASE_URL/USERNAME/PASSWORD` dropped.
Big-bang switch; rollback = redeploy previous image.

## 4. Auth flow

1. `login()`: `POST /v1/watchers/login` `{machine_id, password, scenarios: []}` with header
   `User-Agent: crowdsec-permaban/<package.json version>` (exactly one slash — mandatory).
   → `{token}`; cache it. `scenarios: []` deliberately: empty list skips the machine-scenarios DB update
   (verified) so PermaBan never touches the Web UI machine's bookkeeping.
2. Every request: `Authorization: Bearer <token>`. On HTTP 401 → re-login once → retry once (Web UI does the same).
3. `testConnection()` = `login()` + `GET /v1/heartbeat` (200 verified).

**Open decision #1 — machine identity.**
- **A (recommended): dedicated machine** — `docker exec crowdsec cscli machines add permaban --password '<random>'` once.
  PermaBan bans then carry `machine_id=permaban` (cleaner adoption/coexistence attribution), independently revocable.
- **B: reuse `crowdsec-web-ui`** — zero setup, spike-verified, but PermaBan bans look like Web UI manual bans
  (same machine_id; scenarios column untouched thanks to `scenarios: []`).

## 5. Alert polling (fetchEvents)

`GET /v1/alerts?since=<D>&limit=0&simulated=false&include_capi=false` — single request, array response.

- **Watermark**: `since.alerts` stays an ISO timestamp (newest `created_at` held, store state unchanged).
  Each poll computes `D = now − (watermark − OVERLAP)` as a Go duration (`Nh`/`Nm`/`Ns`, format.js gains a
  hours→duration formatter). First run (no watermark): `since=168h` — **parity with today**, because the Web UI
  only caches 7 days of alerts, so 168h is exactly the horizon PermaBan sees today.
- **Overlap**: default **24h** (today's behaviour: newest−1day re-pull, needed so alerts keep gaining
  `events_count` and scores stay fresh). The big win is already structural: 1 request instead of ~27 pages.
  Optional knob `PERMABAN_OVERLAP_HOURS` (e.g. 6) if the 9.4 MB/day-window transfer ever hurts.
- **Dedup**: `store.upsertEvents` by `(kind, id)` already handles the overlap duplicates.
- **`simulated=false`**: excludes simulated alerts (today they flow through if the Web UI has simulations on —
  the only intentional behaviour difference; PermaBan should not profile test traffic).
- **Mapping** (`mapAlert`): unchanged fields — `source.ip ?? source.value` → `ip` (LAPI real alerts carry both;
  manual ones only `value`), `source.cn` → `country` (present on detection alerts), `scenario`, `events_count`,
  `id`, `created_at`.

## 6. Decisions — derived from the alerts edge (no listing possible)

`GET /v1/decisions` is 403 for machine tokens, so decision events are **derived from `decisions[]` on polled
alerts** — exactly what the Web UI itself does (its decision cache is built from alert syncs; it never lists
decisions either). Parity, not regression.

Per edge decision → store row:
- `id` = `dec.id` (LAPI decision id — the same ids `unban` already uses today ✅)
- `ts` = alert `created_at`; `ip` = `dec.value`; `scenario` = `dec.scenario`; `origin` = `dec.origin`
- `decisionType` = `dec.type`; `decisionAction` = `dec.type` (LAPI has no separate action; `!== 'unban'` checks stay harmless)
- `expiresAt` = `alert.created_at + parseDuration(dec.duration)`; `expired` = `expiresAt ≤ now`
  (the edge carries no expiry — computed; approximation documented, drift only if a decision is attached to an
  old alert after the fact, which CrowdSec does not do)
- `country`: not on decisions in LAPI — the Banned view already falls back to the profile country
  (`pipeline.js:454`), so impact is cosmetic-only for IPs without a profile. **Open decision #3: accept.**

**Liveness sync (re-homed, fixes a latent defect).** Today `pipeline.js` gates `markInvisibleDecisionsExpired`
on a 24h cadence (`full`) but still passes the held decisions watermark, so on resync cycles the source
returns only *new* decisions — and the sweep then marks every other stored decision younger than 168h as
expired (appendix A). The LAPI version makes the cadence honest: a `full` cycle re-pulls `since=168h`
alerts → re-derives the complete decision set of the horizon from the edges → the sweep sees the true live
set, so only server-side deletions (external unbans) get marked. Incremental cycles derive only what is
new or refreshed.

## 7. findActiveBans(ip) — server ground truth via the alerts edge

`GET /v1/alerts?value=<ip>&since=8760h&limit=0&simulated=false&include_capi=false`
→ collect `decisions[]` across all returned alerts → keep `type=ban` with computed expiry > now → rows shaped
like today's (`value`, `expired`, `detail.{type,origin,duration,expiration,country}`) so pipeline checks are unchanged.

- `value=` keeps the response tiny for normal IPs (2 rows / 1.3 KB verified).
- **Safety cap**: if rows ≥ 5000 → return `null` (truncation possible → unreliable) → pipeline keeps old behaviour.
- 1-year window covers every realistic ban age on a young DB; older alerts cannot hold active bans in practice.
- **Open decision #2**: this edge approach (zero setup, verified) vs a bouncer (`cscli bouncers add permaban` →
  API key → `/v1/decisions/stream`, native decision objects with real expiry, incremental `last_id`). The stream is
  cleaner long-term but adds a credential + polling contract; the edge approach ships now. Bounce later if needed.

## 8. Ban / unban

**ban()**: `POST /v1/alerts` — manual-alert payload mirroring the Web UI's `addDecisions` (the `cscli decisions add`
mechanism):

```json
[{ "scenario": "<scenario>", "campaign_name": "<scenario>", "message": "<reason>",
   "events_count": 1, "start_at": now, "stop_at": now, "capacity": 0, "leakspeed": "0",
   "simulated": false, "events": [], "scenario_hash": "", "scenario_version": "",
   "source": { "scope": "Ip|Range", "value": "<ip>", ...(range ? { "range": "<ip>" } : {}) },
   "decisions": [{ "type": "ban", "duration": "<876000h…>", "value": "<ip>", "origin": "cscli", "scenario": "<scenario>", "scope": "Ip|Range" }] }]
```

- CIDR values → `scope: "range"` (+ `range` field), same as the Web UI.
- `message`: the reason verbatim (reasons already read `permaban: …`). Display prefix changes from
  "Manual decision from Web UI: …" to the bare reason — cosmetic.
- Response shape **not yet verified** (no write probe fired — a test POST would create a real decision).
  Implementation will parse ids defensively (present → `ids`, absent → `null`; pipeline already tolerates
  `null` decisionId). **Verification plan**: one TEST-NET-3 round-trip at implementation time
  (ban `203.0.113.1` for `1s` → confirm via alerts → DELETE → confirm gone) — run only with your OK.

**unban()**: `DELETE /v1/decisions/{id}` → 2xx = success; **500 "doesn't exist" = idempotent success**
(verified: the id space is shared, so already-expired/removed decisions must not fail the cycle);
other 4xx/5xx = failure with truncated body (as today).

## 9. Config & deployment

- `compose.yaml`: replace `PERMABAN_BASE_URL/USERNAME/PASSWORD` with `PERMABAN_LAPI_URL/USER/PASSWORD`
  (+ optional `PERMABAN_LAPI_MACHINE`), `PERMABAN_OVERLAP_HOURS` optional.
- README: new env table; note the Web UI is now dashboard-only for PermaBan's purposes.
- Image/CI: unchanged pipeline; the 136-test suite gates the merge.

## 10. Test plan (TDD)

1. Rewrite `tests/source.test.js` against a mocked LAPI: login flow (UA header present, 401→re-login→retry),
   `since` duration computation (watermark→duration, first-run 168h), alerts mapping (cn/ip/AS, manual-alert
   minimal source), decisions-edge derivation (ids, computed expiry), findActiveBans (cap→null, [] vs null),
   ban payload shape (CIDR→range), unban idempotency (500-doesn't-exist → success).
2. Pipeline/store/scoring/rules/format tests: **zero changes**, must stay green (interface parity).
3. `format.js`: new hours→Go-duration formatter (+tests).
4. Pipeline liveness: a full cycle asks the source with `decisions: null` (complete re-derivation), an
   incremental cycle passes the held watermark — mirrors the appendix-A fix.

## 11. Risks

| Risk | Mitigation |
|---|---|
| CrowdSec version coupling (`/v1/watchers/login` is newer) | Verified on your exact LAPI; if a future upgrade removes it, rollback = old image |
| Country depends on CrowdSec's alert enrichment | Detection alerts carry it (verified); if enrichment ever changes, safe-country logic degrades to "unknown country → suggest" (existing rules.js behaviour, fail-safe) |
| Decisions edge has no native expiry | Computed expiry; approximation documented; Banned view already fallback-friendly |
| POST /v1/alerts response shape unknown | Defensive parse + TEST-NET-3 round-trip before production cutover |
| Pathological-IP alert volume in findActiveBans | 5000-row cap → `null` → pipeline's existing fallback |

## 12. Open decisions (yours)

1. **Machine**: dedicated `permaban` (A, recommended) vs reuse `crowdsec-web-ui` (B).
2. **findActiveBans**: alerts-edge now (recommended) vs bouncer stream.
3. **Decision country**: accept profile-country fallback (recommended) — or keep a Web UI call just for decision country (defeats the purpose; not recommended).
4. **Overlap default**: 24h parity (recommended) vs 6h leaner — knob exists either way.

## Appendix A — Latent bug found during the audit (current Web UI source; independent of the migration)

`pipeline.js:262` computes `full` (first run, or every 24h via `resyncDue`) but line 266 passes the held
decisions watermark regardless: `fetchEvents({ alerts, decisions: this.since.decisions })`. The real source's
`fetchDecisions` honours the watermark (`evt.id > watermark`), so on resync cycles only *new* decisions are
fetched — yet the liveness sweep (lines 296-300) treats the fetched set as the complete live listing and
marks every other stored decision younger than `webUiLookbackHours` (168h) as expired; `expiredOverrides`
persists the marking. Net effect: recent bans drop out of the Banned view / banned counter around each 24h
resync (revival timing depends on compaction and alert re-polling), while the code comment claims "the
decision stream is always re-read in full". No test covers the interaction — pipeline tests use fake sources.

**Proposed minimal fix (one line, `pipeline.js:266`):** `decisions: full ? null : this.since.decisions` —
a resync cycle then re-reads the full listing and the sweep is correct. All 136 tests stay green (the fake
sources in `RunCycle_FullPullAfterResync_*` do not depend on the watermark being passed through).
Recommended as a separate small change before (or alongside) the migration — your call.
---

## Update — 2026-12-22 (bouncer spike): decisions resolved, architecture revised

### Decisions (all confirmed by the user)

1. **Machine**: dedicated `permaban` — created on the NAS (`cscli machines add permaban -f -`).
2. **findActiveBans + liveness**: **bouncer + stream** — bouncer `permaban` created (`cscli bouncers add permaban`).
3. **Decision country**: profile-country fallback accepted.
4. **Overlap default**: 24h parity (`PERMABAN_OVERLAP_HOURS` knob available).
5. **Write-path verification**: TEST-NET-3 round-trip authorized at implementation time.
6. **Liveness bug**: fixed separately — commit `a16e232` (full cycles withhold the decisions watermark). 137/137 green.

### Bouncer spike results (live, 2026-12-22)

Auth matrix (all verified):

| Credential | /v1/watchers/login | /v1/alerts | /v1/decisions (list) | /v1/decisions/stream | DELETE /v1/decisions/{id} |
|---|---|---|---|---|---|
| Machine `permaban` (Bearer) | 200 | 200 | 403 | 403 | authorized (earlier spike) |
| Bouncer key (X-Api-Key) | — | 401 | **200** | **200** | (untested) |

Key findings:
- **The bouncer key CAN list decisions** (`GET /v1/decisions` → 200) — edge-derivation is dead; native decision objects everywhere.
- **Stream shape**: `GET /v1/decisions/stream?last_id=0` → `{ "new": [...], "deleted": [...] }` (top-level props; no `last_id`/`delta` wrapper in this version). `last_id=0` = full history (53.5 MB on this LAPI — one-time cold start). `deleted` = native unban/purge signal → real-time liveness without periodic re-pulls.
- Machine login verified with the dedicated `permaban` machine (200, ~1h token).
- Cold-start size: 53.5 MB JSON — acceptable one-time (Node parses in ~1-2s); chunked alternative (list pagination) unprobed.

### Revised architecture (two credentials)

- **Machine token** (`PERMABAN_LAPI_MACHINE`/`PERMABAN_LAPI_PASSWORD` → `/v1/watchers/login`): alerts polling only.
- **Bouncer key** (`PERMABAN_LAPI_BOUNCER_KEY`, `X-Api-Key` header): decisions list + stream.
- `fetchEvents`: alerts via machine token (since=Go duration, 24h overlap, first-run 168h) + decisions via bouncer:
  - incremental: `stream?last_id=<max held>` → upsert `new`, mark `deleted` ids expired (native liveness — the 24h resync/markInvisible machinery becomes a safety net, not the primary path);
  - cold start: `stream?last_id=0` (53.5 MB one-time) or paginated list if supported.
- `findActiveBans(ip)`: `GET /v1/decisions?value=<ip>` (bouncer key) → native rows, tiny response — pending filter probe.
- `ban()`: `POST /v1/alerts` (machine token) — unchanged. `unban()`: `DELETE /v1/decisions/{id}` (machine token, idempotent on 500-doesn't-exist) — unchanged.

### Open items — ALL RESOLVED (probe round 2, 2026-12-22, live + CrowdSec source `controllers/v1/decisions.go`)

1. **Decision object shape** ✅ — `{id, duration, origin, scenario, scope, type, value}` + `uuid` on some rows.
   **CRITICAL FINDING**: `duration` is the **REMAINING time**, not the original duration — source:
   `FormatDecisions` computes `dbDecision.Until.Sub(time.Now())` and formats via Go `Duration.String()`.
   Verified live: startup `deleted` sample has `"duration":"-152h55m30s"` (negative = expired); active
   100y bans show `~874433h` (876000h minus elapsed). ⇒ **`expiresAt = now + parseDuration(duration)` is exact**
   — no created_at approximation needed anywhere. `format.js` parseDurationHours must handle a leading `-`
   (negative → already expired). Note the asymmetry: **write** side (ban payload) uses the full duration
   (`876000h`); **read** side returns what's left.
2. **List filters** ✅ — `?value=<ip>` honoured (2 ms, 3 rows for the noisy IP); `?ip=<ip>` also honoured
   (slower, 353 ms — use `value`); `id_gt=<n>` **honoured** (stateless id-cursor polling possible on the list
   endpoint too); `limit` + `offset` honoured; `scope`/`scenario`/`type`/`page`/`sort`/unknown params
   **silently ignored** (full 303k-row / 42 MB list returned — never rely on them; filter client-side).
   List returns **active decisions only** (the 3 rows for 185.177.72.68 are all currently active; expired
   short bans from 12/19-21 are absent) → `findActiveBans` via `?value=` is safe.
3. **Stream semantics** ✅ — **`last_id` query param is IGNORED**; the cursor is **server-side per bouncer**
   (`bouncerInfo.StreamCursor`, advanced by `UpdateBouncerStreamPull` after each successful pull). Verified:
   plain pull #1 → 9 new (delta since previous pull), pull #2 immediately after → empty (26 bytes, 3 ms).
   `?startup=true` → cursor reset to 0 → full resync: 53.6 MB / 5.3 s, `new`=287 525 (ids 20 627 152..32 658 707),
   `deleted`=115 (all currently expired; on startup the expired query has no "since" bound).
   Non-startup pulls: `deleted` = expired **since the bouncer's last pull** (time-keyed) → gap-tolerant across
   downtime (id-cursor covers creations, time-window covers expirations). `new` = **active** decisions with
   id > cursor (paginated internally, `DecisionsStreamPageSize`). Default filter `scopes=ip,range` (CIDR covered).
   Server may 503 under concurrency limit (`max_concurrent_requests` + queue wait) → retryable cycle error.
   `HEAD /v1/decisions/stream` → 200 in 2 ms **without advancing the cursor** (cheap liveness probe option).

### Revised sync contract (replaces §6/§7 decision-derivation details)

- **Incremental cycle**: `GET /v1/decisions/stream` (bouncer key, no params) → upsert `new` rows
  (`expiresAt = now + duration`), mark `deleted` ids expired (native liveness — primary path).
- **Cold start / 24h resync**: `GET /v1/decisions/stream?startup=true` → full active set (+ expired set,
  ignored or used to pre-mark). One-time 53.6 MB acceptable; daily resync makes it a safety net.
- **Drift risk**: server cursor advances even if PermaBan crashes before persisting. Mitigations: boot with
  empty decision store → `startup=true`; daily `startup=true` bounds drift; client-side self-expiry
  (`expiresAt ≤ now`) cleans stale rows even if a `deleted` event is missed.
- **findActiveBans(ip)**: `GET /v1/decisions?value=<ip>` (bouncer key) → active-only rows, exact remaining
  duration → `expired = duration ≤ 0` (defensive); keep 5000-row cap → `null` (pipeline fallback).
- **testConnection()**: machine login (UA exactly one `/`) + `GET /v1/heartbeat` + bouncer `GET /v1/decisions?limit=1`
  (3 ms) — both credentials checked in one call.
- **unban()**: `DELETE /v1/decisions/{id}` (machine token) → 200 `{nb_deleted}`; 500 "doesn't exist" = idempotent success.
- The Web-UI-era decisions watermark (`since.decisions`) and the `markInvisibleDecisionsExpired` sweep as primary
  path are **retired**: the stream's `deleted` is the primary liveness signal; the 24h `startup=true` resync is
  the safety net. The `a16e232` fix stays harmless.

### Next steps

1. Rewrite §5-§7 of this doc to match the revised contract above (this update supersedes their details).
2. TDD implementation: `source.test.js` → LAPI + bouncer mocks (login/UA/re-login, stream delta + startup,
   value-filter findActiveBans, negative-duration parsing, ban payload, unban idempotency); 137-test baseline.
3. TEST-NET-3 write round-trip (authorized), compose env swap, README, deploy via Dockge.

### Credentials location (NOT in this repo)

Bouncer key + machine password are typed once in the settings page, then stored encrypted (AES-256-GCM) as
`credentials.enc` + `key.bin` in the app's data dir (the `/data` bind mount) — never in `settings.json`, never in this
repo. The throwaway local notes file used while wiring the compose env on Dockge has been deleted.
