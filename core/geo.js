// Geo country lookup for the DB-IP IP-to-Country-Lite CSV (ip_start,ip_end,country).
// Parses the CSV into two sorted bounds arrays — IPv4 bounds as Number (uint32, exact in a
// double), IPv6 bounds as BigInt — and looks an IP up by binary search. Malformed rows are
// skipped so a dirty dataset degrades to "no country" instead of poisoning the pipeline.
// IP geolocation data: DB-IP IP to Country Lite (https://db-ip.com), © DB-IP.com, CC BY 4.0.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const V4_OCTET = /^\d{1,3}$/;
const V6_GROUP = /^[0-9a-fA-F]{1,4}$/;
const COUNTRY_CODE = /^[A-Za-z]{2}$/;

/// Dotted-quad v4 → uint32 Number; colon v6 (with `::` compression) → BigInt; anything
/// else (empty, malformed, non-string) → null. Input is trimmed; v6 is lower-cased.
export function ipToNumber(ip) {
  if (typeof ip !== 'string') return null;
  const s = ip.trim().toLowerCase();
  if (s === '') return null;
  return s.includes(':') ? ipToBigInt(s) : ipToUint32(s);
}

function ipToUint32(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!V4_OCTET.test(p)) return null;
    const octet = Number(p);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n;
}

function ipToBigInt(s) {
  const segs = s.split('::');
  if (segs.length > 2) return null;                       // more than one `::` is invalid
  const compressed = segs.length === 2;
  const left = segs[0] === '' ? [] : segs[0].split(':');
  const right = !compressed ? [] : (segs[1] === '' ? [] : segs[1].split(':'));
  const total = left.length + right.length;
  if (total > 8 || (!compressed && total !== 8)) return null;
  for (const g of left.concat(right)) if (!V6_GROUP.test(g)) return null;
  let n = 0n;
  for (const g of left) n = (n << 16n) | BigInt(`0x${g}`);
  for (let i = total; i < 8; i++) n <<= 16n;              // zero-fill the middle for `::`
  for (const g of right) n = (n << 16n) | BigInt(`0x${g}`);
  return n;
}

function byStart(a, b) {
  return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
}

/// Parses DB-IP IP-to-Country-Lite CSV text: no header, exactly 3 comma-separated columns.
/// Rows that fail to parse (bad bounds, start > end, non-2-letter country) are skipped.
/// Returns { lookup(ip) → 'XX' | '', count } — count is the number of accepted rows.
export function parseGeoCsv(text) {
  const v4 = [];
  const v6 = [];
  if (typeof text === 'string') {
    for (const line of text.split('\n')) {
      const row = line.trim();
      if (row === '') continue;
      const parts = row.split(',');
      if (parts.length < 3) continue;
      const isV6 = parts[0].includes(':');
      if (parts[1].includes(':') !== isV6) continue;     // both bounds must be the same family
      const start = ipToNumber(parts[0]);
      const end = ipToNumber(parts[1]);
      if (start === null || end === null || start > end) continue;
      const cc = parts[2].trim();
      if (!COUNTRY_CODE.test(cc)) continue;
      (isV6 ? v6 : v4).push({ start, end, cc: cc.toUpperCase() });
    }
  }
  v4.sort(byStart);
  v6.sort(byStart);

  return {
    count: v4.length + v6.length,
    lookup(ip) {
      if (typeof ip !== 'string') return '';
      const isV6 = ip.includes(':');
      const n = ipToNumber(ip);
      if (n === null) return '';
      const arr = isV6 ? v6 : v4;
      let lo = 0;                                        // greatest start ≤ n …
      let hi = arr.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].start <= n) { found = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (found === -1) return '';
      return n <= arr[found].end ? arr[found].cc : '';   // … accepted when n ≤ end
    },
  };
}

// --- GeoCountry: the download/cache wrapper around the dataset above. ---

const DBIP_URL = (ym) => `https://download.db-ip.com/free/dbip-country-lite-${ym}.csv.gz`;
const CACHE_NAME = (ym) => `dbip-country-lite-${ym}.csv.gz`;
const CACHE_FILE = /^dbip-country-lite-(\d{4}-\d{2})\.csv\.gz$/;

function monthOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/// Downloads the monthly DB-IP dataset into `<dir>/geo/` when it is missing or stale, parses the
/// chosen file once, and answers `lookup(ip)` synchronously. Every failure degrades to "no
/// dataset" (`lookup` → `''`): a corrupt or absent cache is never trusted and never thrown into
/// the pipeline. `fetcher` defaults to the global `fetch`; tests inject their own.
export class GeoCountry {
  constructor(dir, fetcher = fetch) {
    this.dir = dir;
    this.fetcher = fetcher;
    this.index = null;          // parseGeoCsv result of the chosen file, set by ensure()
    this._ensuring = null;      // in-flight promise: concurrent ensure() calls share one run; cleared after a failed load
  }

  /// Resolve the dataset. Concurrent callers share the single in-flight promise; a SUCCESSFUL load
  /// stays memoised for the process lifetime, but a failed one (no dataset produced) clears the
  /// memo so the next cycle's ensure() retries the download. Never rejects: any failure leaves
  /// `index` null.
  async ensure() {
    if (!this._ensuring) {
      this._ensuring = this._resolve()
        .catch(() => {})
        .then(() => { if (!this.index) this._ensuring = null; });   // failure → retry next time
    }
    return this._ensuring;
  }

  /// Synchronous, never throws: '' until ensure() landed a parsable index.
  lookup(ip) {
    return this.index ? this.index.lookup(ip) : '';
  }

  async _resolve() {
    const now = new Date();
    const current = monthOf(now);
    const previous = monthOf(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const cached = this._cachedMonths();                    // newest first
    const best = cached[0];
    if (best && best.month === current) {
      const index = this._tryParse(best.path);
      if (index) { this.index = index; return; }
      // The current-month cache is corrupt — do not trust it, fall through to a download.
    }
    if (!best || best.month <= current) {
      // Nothing usable at the current month: try downloading it, then the previous month as a
      // fallback (DB-IP publishes monthly; the previous release is the safe stale copy).
      for (const ym of [current, previous]) {
        const index = await this._download(ym).catch(() => null);
        if (index) { this.index = index; return; }
      }
      // Both downloads failed: keep whatever cache exists — a stale dataset beats no dataset.
    }
    for (const file of cached) {
      const index = this._tryParse(file.path);
      if (index) { this.index = index; return; }
    }
    this.index = null;                                      // no usable dataset — lookups stay ''
  }

  /// Cache files under `<dir>/geo/` named `dbip-country-lite-YYYY-MM.csv.gz`, newest month first.
  /// An unreadable directory simply means "no cache".
  _cachedMonths() {
    const geoDir = path.join(this.dir, 'geo');
    let names;
    try { names = fs.readdirSync(geoDir); } catch { return []; }
    const out = [];
    for (const name of names) {
      const m = name.match(CACHE_FILE);
      if (m) out.push({ month: m[1], path: path.join(geoDir, name) });
    }
    out.sort((a, b) => (a.month < b.month ? 1 : -1));       // 'YYYY-MM' string order is chronological
    return out;
  }

  /// gunzip + parse a cached file; null when it is unreadable, not valid gzip, or parses to zero
  /// rows (a count-0 "dataset" is garbage — e.g. a 200 with an error-page body — never trusted).
  _tryParse(file) {
    try {
      const index = parseGeoCsv(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
      return index.count > 0 ? index : null;
    } catch {
      return null;
    }
  }

  /// Fetch one month, validate it (gunzip + parseGeoCsv, non-empty), then cache it via tmp-file +
  /// rename so a half-written file can never pose as the dataset. Throws on any failure — the
  /// caller falls back to the next month or the existing cache.
  async _download(ym) {
    const resp = await this.fetcher(DBIP_URL(ym));
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${ym}`);
    const bytes = Buffer.from(await resp.arrayBuffer());
    const index = parseGeoCsv(zlib.gunzipSync(bytes).toString('utf8'));
    if (index.count === 0) throw new Error(`no dataset rows in the ${ym} payload`);  // valid-gzip garbage
    const geoDir = path.join(this.dir, 'geo');
    fs.mkdirSync(geoDir, { recursive: true });
    const final = path.join(geoDir, CACHE_NAME(ym));
    const tmp = `${final}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, final);
    return index;
  }
}
