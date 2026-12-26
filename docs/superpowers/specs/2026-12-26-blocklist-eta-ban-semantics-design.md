# Blocklist progress: ETA + ban adoption/imposition — design

Date: 2026-12-26 · Status: approved by the user in conversation · Scope: pipeline ban-loop semantics, cycle payload, progress UI

Supersedes one line of `2026-12-25-blocklist-progress-design.md` ("foreign decisions are never adopted" → imposed on, see Behavior 2). Everything else there stands.

## Intent

The blocklist-progress feature (shipped same day) shows per-list progress (`owned / snapshotSize`) but the user asks for three changes:

1. **ETA** — "how long until this list is 100 % banned?": an estimate next to the progress, per list.
2. **Adoption gap** — IPs PermaBan already banned (via rules/scenarios, not via a list) that appear in a blocklist are skipped today: the `byIp.has(ip)` skip runs *before* the `isAutoBanned` adoption check, so they never enter `owned` and progress/ETA under-report. The user wants them counted.
3. **Imposition** — IPs with foreign CrowdSec decisions are skipped today. The user wants the blocklist's more severe (permanent) ban imposed on them instead.

## Goals

- Per-list ETA to 100 % shown in the banner card row and the Progress table cell, updated in place with the cycle like the rest of the progress UI.
- App-banned IPs (any PermaBan channel) adopted into list ownership on sight — counted in `owned`, no extra POST.
- Foreign-decision IPs in a list receive PermaBan's permanent blocklist ban (coexisting; CrowdSec applies the most severe).
- `owned`, progress %, and ETA all reflect the true drain state.

## Non-goals

- No ban-severity comparison engine: the blocklist ban is always permanent; imposition is unconditional when a foreign decision exists (a foreign permanent ban simply coexists with ours).
- No per-list history/EMA of drain rate — ETA is a static projection from current config.
- No footer aggregate ETA (summing ETAs across lists with different caps is meaningless).
- No changes to the removal/unban window logic; only *which decision* the removal path targets changes (Behavior 5).
- No settings-schema change; the cycle payload only grows additively.

## Constraints

- Zero npm dependencies; Node built-ins only; `node --test tests/` green at every commit.
- UI strings English; existing exact strings unchanged.
- The 140k-IP list must stay cheap: no new per-IP scans beyond the existing work loop.
- Backward compatible: state.json and cycle payload shapes only grow; old builds ignore new fields.

## Approaches considered

**ETA computation — client-side vs server-side.** A client-side lookup of `capPerCycle`/`pollIntervalSeconds` is fragile (live row refs vs saved settings; the dashboard view has no row refs at all). The pipeline already holds `cfg.capPerCycle` and the settings at end of cycle. **Chosen:** the pipeline computes `etaSeconds` onto each detail; the client only formats (pure, testable).

**Adoption fix — reorder vs new path.** The skip-before-adopt ordering is the defect; moving the `isAutoBanned` adoption above the `byIp.has` skip is a two-line reorder with no new state. **Chosen** over a parallel adoption pass.

**Foreign imposition — coexistence vs replacement.** Replacing (deleting) the foreign decision would require identifying it among coexisting decisions (the store records no decision ids; the pipeline's `byIp` map is order-dependent) and would touch another tool's bans. **Chosen:** coexist — POST our permanent ban; CrowdSec applies the most severe. The foreign decision is never touched at impose time.

## Behavior changes

1. **Adoption reorder** (`syncBlocklist` work loop, no-entry branch): `isAutoBanned(ip)` → `recordBlockBan(ip, url)` + continue (no POST), checked **before** `byIp.has(ip)`. App-banned IPs count in `owned` from the first cycle their list is fetched or drained.
2. **Imposition** (same branch): the `byIp.has(ip) continue` skip is **removed** — a foreign-decision IP becomes an ordinary eligible ban: cap applies, the POST goes through the existing chunk path, `recordAutoBan` + `recordBlockBan` as any list ban. It counts in `owned` and `detail.added`.
3. **Tracked-branch tweak**: in the tracked (`orig`) branch, the re-ban skip `byIp.has(ip)` becomes `byIp.has(ip) && this.store.isAutoBanned(ip)` — a tracked IP whose absence window closed while only a foreign decision is live gets re-banned (imposition) instead of skipped.
4. **ETA fields** (end of `syncBlocklist`, after the owned pass): per detail, `pending = max(0, snapshotSize − owned)` and `etaSeconds = pending === 0 ? 0 : ceil(pending / max(1, capPerCycle)) × pollIntervalSeconds × 1000`; both `null` while `snapshotSize` is null. Client formats: `pending 0` or null size → nothing rendered; `< 60 min` → "≈ N min"; `< 24 h` → "≈ Xh Y"; else "≈ Nd Xh" (exact wording left to the builder, pinned by tests).
5. **Unban targets only list bans** (removal path): the decision unbanned when an IP leaves every refreshing list must be one this app issued under a **blocklist scenario** — the configured set `{row.banScenario ?? s.banScenario}` deduped — matched against the cycle's active decisions per IP (one extra O(decisions) pass per successful cycle, same shape as the existing `byIp` build; the pipeline's `byIp` map alone is order-dependent and cannot identify ownership). A tracked IP whose only live decisions are foreign or rule-scenario gets `completeBlockUnban` without a POST: the list lifecycle releases only list bans. Foreign bans are never lifted (the 2026-12-21 coexistence decision holds), and an IP adopted from a rule ban (Behavior 1) keeps its rule ban when it leaves a list.

## Rulings (stated in conversation, approved as a package)

- **Coexistence**: an imposed ban never deletes a foreign decision.
- **Unban safety (corrected during planning; replaces an earlier caveat ruling that would have allowed lifting foreign decisions):** the first version of this design accepted that the removal path "may lift the foreign decision instead of ours". That contradicted the 2026-12-21 coexistence product decision ("the foreign decision stays") and an existing test pinning it. Corrected to scenario-matched unban (Behavior 5): foreign and rule-scenario decisions are never lifted by list lifecycle. Cost if wrong: a row whose `banScenario` is renamed mid-flight leaves its old decisions unmatchable — those tracked IPs keep tracking until their next completion path; stale tracking, no wrong ban lifted.
- **ETA approximations accepted**: the list is assumed stable between refreshes; the cap is not projected as shared with unbans; the 30 s error-cycle cadence is ignored (configured interval used).
- **Tests pinning "foreign never adopted" are superseded** by this change (explicit user request): they are rewritten to pin the new semantics, not deleted.

## What's left to the builder

- Exact ETA wording/thresholds rendering (compact units, English UI), pinned by tests.
- Exact placement of the ETA string: banner row after the counter (muted), cell as a muted line under the counter — follow existing markup patterns.
- Test seeding for foreign-decision and app-banned scenarios (existing harness patterns).
- The `banDecision` test helper currently stamps no `scenario` (defaults to foreign-looking `''`): extend it with an optional `scenario` so own-scenario decisions can be seeded; existing unban-by-id tests' seeds must carry the row's scenario under Behavior 5.
- Progress % semantics stay `owned / snapshotSize` — adoption and imposition naturally raise `owned`.
