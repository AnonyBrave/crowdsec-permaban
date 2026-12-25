# Geo country lookup + unknown-country policy — design

Date: 2026-12-25 · Status: proposed

## Intent

Two changes requested together:

1. Better country recognition for IPs PermaBan holds no country data for. Today only alert
   events carry `source.cn`; decision rows (CAPI bans, propagated bans) never do, so
   decision-only recidivists (e.g. the ~5 100 CAPI `http:scan` repeat offenders) end up as
   candidates with `country: ''`.
2. Policy change: an unknown country is no longer a suggest-only safety net — treat it like
   any other non-safe-listed country, i.e. foreign → auto-ban when the rule fires.

## Goals

- Resolve IP→country locally for every candidate whose aggregate country is empty, from a
  downloadable offline dataset.
- Keep the zero-dependency, offline-first posture: no per-IP third-party calls, no rate
  limits — lookups are local binary searches over the cached dataset.
- Unknown country → same treatment as foreign (auto-ban when `autoBanEnabled` and the
  candidate rule fires).

## Non-goals

- City/ASN/ISP enrichment (country only).
- A settings toggle for the lookup (can be added later if wanted).
- Changing how alert `source.cn` is used — still the first country source; the dataset only
  fills the gaps.

## Approaches considered

- **A. Online API** (ip-api.com/batch — free, no key, 100 IPs/request, 15 req/min, HTTP
  only) with a permanent per-IP cache. Rejected by the operator in favour of offline.
- **B. Offline GeoIP dataset** — chosen. Dataset: DB-IP "IP to Country Lite" CSV —
  CC BY 4.0 (attribution required), no account needed, monthly releases, ~711k ranges
  (IPv4+IPv6), `dbip-country-lite-YYYY-MM.csv.gz` (~8 MB compressed / 29.6 MB plain).
- Rejected sub-option: bundling the dataset in the git repo — every monthly update would add
  ~8 MB to git history forever. Instead: download when missing or stale, cache under
  `/data/geo/`, keep the last good copy forever. After the first successful download,
  lookups are fully offline.

## Design

### New module `core/geo.js`

- `class GeoCountry` with:
  - `ensureDataset()` — when no cached file exists, or the newest cached file is older than
    the current month, download `https://download.db-ip.com/free/dbip-country-lite-<YYYY>-<MM>.csv.gz`;
    on 404/failure fall back to the previous month; on total failure keep using the existing
    cache (or none). Built-in `fetch` + `zlib.gunzipSync`, no dependencies.
  - Parse: columns are start_ip, end_ip, continent_code, continent_name, country_iso,
    eu_membership, country_name. Build bounds arrays sorted by start, binary-search
    `lookup(ip) → 'FR' | ''`. Uniform BigInt encoding for IPv4 and IPv6 (one code path;
    node has no built-in IP parser, so a small one ships here).
  - A bad dataset never throws into the pipeline: malformed rows are skipped, a whole-file
    parse error degrades to "no dataset".
- Attribution: comment in `geo.js` + README line — "IP geolocation by DB-IP.com, CC BY 4.0".

### Pipeline enrichment

After scoring, before rules: for every candidate (`isCandidate`) whose `country` is empty,
call `geo.lookup(ip)` and set the resolved country on the profile before `evaluate()`.
Local lookups are microseconds — no batching or per-cycle cap needed; every unknown-country
candidate is enriched every cycle. The enriched country also shows in the candidate list.

### Rule change (`core/rules.js`)

Remove the `isUnknownCountry → Suggest` early return (lines 50-51). Empty/unknown country
then flows through the normal path: `isSafeCountry('')` is false → foreign → `AutoBan`
when `autoBanEnabled`. Safe-country logic is unchanged. The reason string stays identical
to a foreign candidate ("treat it like the rest").

### Failure modes

- Dataset never downloaded (first run, no network): lookups return '' → unknown → foreign
  policy applies from day one (intended consequence of the rule change; flagged to the
  operator before deploy).
- Download fails later: the last good cache keeps working; retried next cycle/startup.
- Malformed CSV: rows skipped; whole-file parse error → dataset treated as absent.

### Expected operational effect

First cycle after deploy: the ~5 100 unknown-country CAPI recidivists get real countries;
foreign ones (most) auto-ban on top of CrowdSec's own CAPI bans (coexistence is existing
product behaviour), safe-country ones fall to the safe-country path. One storm-summary
webhook message covers the burst.

## Tests (TDD)

- `geo.js`: fixture CSV (v4+v6 ranges, malformed rows) — parse, boundary hits/misses,
  staleness/month logic with an injected fetch.
- `rules.js`: unknown country + autoBanEnabled → AutoBan (replaces the old suggest test);
  autoBanEnabled off → still suggest.
- Pipeline: candidate with empty aggregate country + dataset hit foreign → auto-ban; hit
  safe country → safe-country path; no dataset → unknown → auto-ban.
- Update existing tests that encoded the unknown→suggest behaviour.

## Left to the builder

Exact IP→BigInt encoding details, retry/staleness mechanics, where `ensureDataset` hooks
into the cycle (startup vs first enrichment need), and whether `isUnknownCountry` stays
exported for display use.