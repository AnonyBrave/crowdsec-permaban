# Blocklist progress — design (A + B)

Date: 2026-12-25 · Status: validated by the user (mockup session A+B, column/card placement chosen) · Scope: store + pipeline detail fields, Blocklists table column, dashboard banner card.

## Intent

Show, per blocklist, how much of the list is **currently banned by the app** ("90 % des IPs de la liste sont actuellement bannies"), in two places:

- **A** — a read-only **Progress** column in the Blocklists table (chosen position: last column, before the × remove button).
- **B** — a **full-width banner card** under the dashboard KPIs (one row per list + aggregate footer).

## Metric

Per list: `owned / snapshotSize`.

- `snapshotSize` — number of IPs in the **last successful fetch** of that URL (parsed count). Persisted per URL so it survives restarts and keeps working on "not due" cycles.
- `owned` — number of tracked blocklist entries whose `sources` still include that URL: IPs the app banned through this list and the list's latest refresh still claims. (An entry with the URL in `sources` always has `removedAt === null` — absence bookkeeping strips the source — so `owned` excludes absence-window IPs.)

Display: integer % + raw counter `owned / snapshotSize` (e.g. "114 800 / 140 000 — 82 %"). Clamped 0–100; 100 % renders green, otherwise the accent gradient.

Banner footer aggregate: `N lists · X IPs banned · Y pending` where X = Σ owned and Y = Σ max(0, snapshotSize − owned) over lists with a known size.

## Edge states (per list)

| Situation | Pill | Bar |
|---|---|---|
| fetched this cycle (`skip === null`) | green "Synced" | yes |
| not due yet (`skip === 'not due'`) | gray "Up to date" | yes (last fetch's data) |
| fetch failed (`skip === 'fetch failed'`) | red "Fetch failed" | yes if size known, else none |
| no detail for the URL (new unsaved row, disabled row, no cycle yet) | gray "—" | no |
| `snapshotSize === 0` | — | muted "empty list", no bar |
| `snapshotSize === null` (never fetched successfully) | per `skip` state above | no |

## Data changes

### core/store.js

- New `listSizes` Map (url → last parsed count). `setListSize(url, n)` (readOnly-guarded like `setListSync`) and `listSizeAt(url)`.
- Persistence: extend the `blockLists` state.json entries with `size` → `{ url, at, size }`; load tolerates a missing/invalid size → null.

### core/pipeline.js (`syncBlocklist`)

- On successful fetch: `store.setListSize(url, ips.length)` and `detail.snapshotSize = ips.length`.
- Detail creation: `snapshotSize: store.listSizeAt(url) ?? null` (covers not-due and fetch-failed rows).
- After the ban/removal passes (where `result.blocklistTracked` is recomputed): one pass over `blockTracked()` counting sources per configured URL → `detail.owned`.

No settings-schema change; the cycle payload just carries two extra fields per detail (backward compatible).

## UI changes

### Blocklists table (A)

- New read-only `<th>Progress</th>` between "Per-cycle cap" and the × column (7 → 8 columns; the DOM-shim innerHTML path gets the matching cell).
- Each row gets a `<td class="bl-prog" data-url="…">`; content from a shared `progressCell(url)` helper reading the last cycle's details.
- `renderCycle` updates **only these cells in place** — never a row rebuild — so in-progress edits in the URL/scenario/cap inputs are never disturbed. `renderBlockRows` renders the same cells whenever the table is rebuilt (loadState, save, add).

### Dashboard banner (B)

- New full-width `.card` between the KPI grid and the "Events per day" chart: `<h3>` "Blocklist progress" + `#blProgressRows` (one row per list: truncated mono URL + bar + % + counter) + `#blProgressFoot` (aggregate).
- Empty state: "No blocklist configured." when the cycle carries no list details.
- Rendered inside `renderCycle` — the single funnel feeding initial load, SSE updates and poll refreshes alike.

### public/style.css

- Bar track/fill reuses the existing `.bar .track span` gradient tokens; pills reuse the ok/warn/err status tokens; banner-card rows follow the existing card paddings.

## i18n

UI strings are English like the rest of the app: "Progress", "Synced", "Up to date", "Fetch failed", "Blocklist progress", "No blocklist configured.", "IPs banned", "pending".

## Tests

- **store**: `listSizes` persist/load round-trip; legacy state without `size` → null.
- **pipeline**: details carry `snapshotSize` + `owned`; `owned` counts per URL after the ban pass; a not-due list keeps the stored size; a fetch failure keeps the last known size; `owned` drops when an unban completes.
- **ui static**: new ids paired between index.html and app.js; blocklists table column count 8; the export regex stays matched.
- **render**: `renderCycle` with list details → banner rows + footer; progress cells per state (synced / not due / failed / no detail / empty); repeated `renderCycle` does not duplicate rows.

## Out of scope

- No ban/unban logic changes, no settings-schema changes, no SSE protocol changes.
- No per-list history chart — progress is "as of the last download".
