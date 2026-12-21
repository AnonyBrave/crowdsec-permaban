// Client for the CrowdSec Web UI HTTP API (TheDuffman85/crowdsec-web-ui), mirroring
// src/PermaBan.Core/Sources/CrowdSecSource.cs: one nginx HTTP Basic layer on every request, paged reads
// (page_size clamped to 200 by the server), POST /api/decisions for bans, DELETE for unbans.
import { Buffer } from 'node:buffer';

export class SourceAuthException extends Error {}
export class SourceException extends Error {}

const PAGE_SIZE = 200;   // API clamps page_size to 10..200
const MAX_PAGES = 1000;  // safety valve, same as the C# client
const TIMEOUT_MS = 60_000;

const truncate = (s, max) => (!s || s.length <= max ? s : s.slice(0, max) + '…');

function normalizeCountry(code) {
  if (code === null || code === undefined) return '';
  const c = String(code).trim();
  if (c === '' || c.toLowerCase() === 'unknown') return '';
  return c.toUpperCase();
}

export class CrowdSecSource {
  constructor(baseUrl, username, password) {
    if (!baseUrl || !String(baseUrl).trim()) throw new SourceException('BaseUrl is required.');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.id = 'crowdsec';
    this.name = 'CrowdSec Web UI';
    this.headers = {
      authorization: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}`,
    };
  }

  async request(method, path, body) {
    const url = `${this.baseUrl}${path}`;
    const resp = await fetch(url, {
      method,
      headers: { ...this.headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await resp.text();
    return { status: resp.status, url, text };
  }

  async testConnection() {
    const r = await this.request('GET', '/api/auth/status');
    if (r.status === 401) throw new SourceAuthException('Authentication failed (HTTP 401). Check the nginx username/password.');
    if (r.status >= 400) throw new SourceException(`Connection failed: HTTP ${r.status} from ${this.baseUrl}/api/auth/status`);
  }

  /// Incremental history pull. `/api/alerts` accepts `since_ts` (Go-style spelling, the same one CrowdSec's own API
  // uses) — a poll after the first one transfers only what changed instead of re-downloading every alert: alerts older
  // than the lookback window can never gain events, so their ids are final once seen. A malformed/missing stamp falls
  // back to a full pull, and a failed page leaves the caller's watermark untouched — history is never advanced past data
  // we did not receive. `progress(line)` is an optional seam: it reports every page fetched, so a browser watching SSE
  // sees the download advance instead of waiting minutes through one silent snapshot.
  async fetchEvents(since, progress) {
    // The stamp is the newest `created_at` already held, pushed back one day: the API compares with `>=`, so a stamp set
    // exactly at that row would skip any alert created in the same second on the next poll. The overlap costs a handful
    // of duplicate rows that `store.upsertEvents` dedups, and keeps the watermark honest.
    const parsed = Number.isFinite(Date.parse(since?.alerts ?? '')) ? Date.parse(since.alerts) : null;
    const alertStart = Number.isFinite(parsed) ? new Date(Math.max(0, parsed - 86_400_000)).toISOString() : null;

    const alerts = await this.fetchPaged('/api/alerts', mapAlert, alertStart, progress);
    // Decisions are incremental now: the listing ignores every range filter, but it pages newest-first with strictly
    // monotonic IDs, so the max ID already held is a safe stop condition — walk pages until one lands entirely at or
    // below it. A null/invalid watermark (first run, corrupt state) does one full pull, then advances. See fetchDecisions.
    const { rows: decisions, maxId: decisionsMax } = await this.fetchDecisions(since?.decisions, progress);

    const newestOf = (rows) => {
      let max = null;
      for (const r of rows) if ((r.ts ?? '') > (max ?? '')) max = r.ts;   // ISO-8601 UTC compares as text
      return max;
    };
    return { items: [...alerts, ...decisions], watermarks: { alerts: newestOf(alerts), decisions: decisionsMax } };
  }

  async fetchPaged(path, map, sinceTs, progress) {
    const results = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const sep = path.includes('?') ? '&' : '?';
      // `page_size=200` is the API's own cap; `since_ts` is what makes a repeat poll cheap.
      const q = [`page=${page}`, `page_size=${PAGE_SIZE}`, ...(sinceTs ? [`since_ts=${encodeURIComponent(sinceTs)}`] : [])];
      const r = await this.request('GET', `${path}${sep}${q.join('&')}`);
      if (r.status === 401) throw new SourceAuthException('Authentication failed (HTTP 401). Check the nginx username/password.');
      if (r.status >= 400) throw new SourceException(`HTTP ${r.status} from ${r.url}: ${truncate(r.text, 300)}`);

      let doc;
      try { doc = JSON.parse(r.text); } catch { break; }
      const totalPages = doc?.pagination?.total_pages > 0 ? doc.pagination.total_pages : page;
      if (!Array.isArray(doc?.data)) break;
      for (const item of doc.data) {
        const evt = map(item);
        if (evt) results.push(evt);
      }
      // One line per page: the first cycle of a fresh deployment is ~130 requests, and a silent browser cannot tell
      // that from a hang. `total_pages` comes straight from the API's own pagination block.
      if (progress) progress(`Fetching ${path.split('?')[0]}: page ${page}/${totalPages}, ${results.length} row(s) so far.`);
      if (page >= totalPages) break;
    }
    return results;
  }

  /// Incremental decision pull with an ID-watermark early stop. `/api/decisions` ignores `since_ts`, `id_min`,
  /// `created_min` and `date_min`, but it pages newest-first with strictly monotonic IDs, so the largest ID already
  /// held bounds the work: keep walking pages, collecting rows with `id > watermark`, and stop the moment a page's
  /// smallest ID is at or below the watermark — everything after it is older and already stored. A null/invalid
  /// watermark (first launch, corrupt state) pages the whole listing once. Returns `{ rows, maxId }`: the new rows and
  /// the max ID seen, which becomes the next watermark (`null` only when the listing holds nothing).
  async fetchDecisions(watermark, progress) {
    const hasWatermark = Number.isFinite(watermark);
    const rows = [];
    let maxId = hasWatermark ? watermark : null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.request('GET', `/api/decisions?include_expired=true&page=${page}&page_size=${PAGE_SIZE}`);
      if (r.status === 401) throw new SourceAuthException('Authentication failed (HTTP 401). Check the nginx username/password.');
      if (r.status >= 400) throw new SourceException(`HTTP ${r.status} from ${r.url}: ${truncate(r.text, 300)}`);

      let doc;
      try { doc = JSON.parse(r.text); } catch { break; }
      const totalPages = doc?.pagination?.total_pages > 0 ? doc.pagination.total_pages : page;
      if (!Array.isArray(doc?.data)) break;

      let pageMinId = Infinity;
      for (const item of doc.data) {
        const evt = mapDecision(item);
        if (!evt) continue;
        if (evt.id < pageMinId) pageMinId = evt.id;
        if (maxId === null || evt.id > maxId) maxId = evt.id;
        if (!hasWatermark || evt.id > watermark) rows.push(evt);
      }
      if (progress) progress(`Fetching /api/decisions: page ${page}/${totalPages}, ${rows.length} row(s) so far.`);
      if (page >= totalPages) break;
      if (hasWatermark && pageMinId <= watermark) break;   // this page dipped to/below the watermark; older pages are all held
    }
    return { rows, maxId };
  }

  async ban(ip, duration, reason, scenario) {
    const r = await this.request('POST', '/api/decisions', { ip, duration, type: 'ban', reason, scenario });
    if (r.status >= 400) return { success: false, message: `HTTP ${r.status}: ${truncate(r.text, 300)}`, ids: null };

    let ids = null;
    try {
      const doc = JSON.parse(r.text);
      if (Array.isArray(doc.result)) ids = doc.result.map((x) => String(x)).join(',');
    } catch { /* non-JSON success body; ignore */ }
    return { success: true, message: 'Decision added', ids };
  }

  async unban(decisionId) {
    const r = await this.request('DELETE', `/api/decisions/${decisionId}`);
    if (r.status >= 400) return { success: false, message: `HTTP ${r.status}: ${truncate(r.text, 300)}`, deleted: 0 };

    let deleted = 0;
    try {
      const doc = JSON.parse(r.text);
      const n = doc.nbDeleted;
      if (typeof n === 'number') deleted = n;
      else if (typeof n === 'string' && /^\d+$/.test(n)) deleted = Number(n);
    } catch { /* ignore */ }
    return { success: true, message: 'Decision removed', deleted };
  }

  /// Server-side ground truth for one IP: the active ban decisions the server currently holds for it. The polled
  /// decision listing is capped (`MAX_PAGES`), so an old active decision can live on the server forever without ever
  /// entering the store — and the Web UI silently dedups a repeat POST for an IP it already has banned, so a "success"
  /// answer does not prove a new ban was created. This asks directly; `?ip=` is one of the few filters this Web UI
  /// build honours. Returns the active ban rows — an empty array means the filter worked and the IP holds no active
  /// ban — or null when the answer is unreliable (an older build ignoring the filter, an HTTP failure, an unparsable
  /// body) so callers keep their previous behaviour instead of acting on a wrong "no". Which scenarios count as the
  /// caller's own is the caller's call: the source stays policy-free.
  async findActiveBans(ip) {
    try {
      const r = await this.request('GET', `/api/decisions?include_expired=true&ip=${encodeURIComponent(ip)}&page=1&page_size=${PAGE_SIZE}`);
      if (r.status >= 400) return null;
      const doc = JSON.parse(r.text);
      const rows = Array.isArray(doc?.data) ? doc.data : [];
      if (rows.length === 0) return [];                       // the filter worked and this IP has no decision at all
      const want = String(ip).trim();
      if (rows.some((d) => String(d?.value ?? '').trim() !== want)) return null;   // the filter was ignored: unknown
      return rows.filter((d) => {
        const detail = d?.detail ?? {};
        return !d.expired && (detail.type ?? '') === 'ban' && (detail.action ?? '') !== 'unban';
      });
    } catch { return null; }
  }
}

function mapAlert(a) {
  const ip = a?.source?.ip ?? a?.source?.value;
  if (!ip || !String(ip).trim()) return null;   // no IP source → nothing to profile
  return {
    source: 'crowdsec', kind: 'alert', id: Number(a.id), ts: a.created_at ?? new Date().toISOString(),
    ip: String(ip).trim(), country: normalizeCountry(a.source?.cn), scenario: a.scenario ?? '',
    eventsCount: a.events_count ?? 0, rawJson: JSON.stringify(a),
  };
}

function mapDecision(d) {
  if (!d?.value || !String(d.value).trim()) return null;
  const detail = d.detail ?? {};
  return {
    source: 'crowdsec', kind: 'decision', id: Number(d.id), ts: d.created_at ?? new Date().toISOString(),
    ip: String(d.value).trim(), country: normalizeCountry(detail.country), scenario: d.scenario ?? '',
    decisionType: detail.type ?? '', decisionAction: detail.action ?? '',
    duration: detail.duration ?? '',
    expired: !!d.expired, expiresAt: detail.expiration ?? null, origin: detail.origin ?? '',
    rawJson: JSON.stringify(d),
  };
}
