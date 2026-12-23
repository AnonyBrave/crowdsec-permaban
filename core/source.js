// Client for CrowdSec's LAPI (the API server on :8080, no nginx/Web UI layer), replacing the former
// TheDuffman85/crowdsec-web-ui client. Two credentials do the work: a machine (POST /v1/watchers/login →
// Bearer token, 1 h TTL) for alerts + decisions writes, and a bouncer API key (X-Api-Key) for the decisions
// reads — a machine token gets 403 on the decision listing, which is what the bouncer key exists for.
//
// Sync shape, verified live against CrowdSec 6.x:
//   • alerts  — GET /v1/alerts?since=<Go duration>&limit=0&simulated=false&include_capi=false answers the whole
//     window at once (no pagination). `since` is a Go duration, never an ISO stamp. An optional `until` (same
//     Go-duration spelling, verified live on v1.8.3) caps the window from above — fetchEvents tiles a backlog
//     wider than MAX_ALERTS_WINDOW_MS with it. An empty list answers null.
//   • decisions — GET /v1/decisions/stream keeps its cursor server-side, per bouncer: a plain pull is the delta
//     since the last successful one, `?startup=true` resyncs everything. Rows carry the REMAINING time in
//     `duration` (negative once past expiry) and no creation stamp — expiresAt is computed from the remainder,
//     ingest time stands in for ts. The `deleted` array (expired since the last pull) maps as unban rows so
//     nothing reads them as live bans.
//   • bans — POST /v1/alerts with one manual-alert object per IP (the `cscli decisions add` shape); unbans are
//     DELETE /v1/decisions/{id}, where a gone id answering 500 "doesn't exist" is the idempotent success.
import { readFileSync } from 'node:fs';
import { parseDurationHours, goDurationFromMs } from './format.js';

export class SourceAuthException extends Error {}
export class SourceException extends Error {}

// 10 minutes, measured live: the ceiling must fit the worst single query, not the typical one. Recent windows are
// cheap (6 h = 7.5-40 s), but the Dec 22 spam era runs ~84 alerts/min: a 4 h backlog slice measured 20 118 rows /
// 12.5 MB / 187 s, so the 6 h chunk the catch-up fetches needs ~280 s — and the old 180 s ceiling aborted exactly
// those chunks (every cycle failed for 24 h+, the watermark never moved: the death spiral). The first-run 7-day
// backfill (~10 MB) and the 57 MB decisions resync ride the same ceiling. A truly hung LAPI now blocks a cycle for
// at most 10 min instead of spiraling: the pipeline's busy-join keeps ticks from piling up.
const TIMEOUT_MS = 600_000;
// The alerts watermark is pushed back this much before querying: the API compares with `>=`, so the overlap
// re-covers same-second stamps, and duplicate rows dedup in the store. It must stay well under
// MAX_ALERTS_WINDOW_MS — the chunked catch-up advances the watermark by (MAX − OVERLAP) per cycle, so an
// overlap wider than the cap would move it backwards. 2 h keeps the steady-state window ~2 h (a few seconds
// vs the 600 s ceiling); the price is that an alert's events_count stops refreshing after 2 h instead of 24 h —
// new alerts keep accruing, so only slow-drip growth on older alerts is undercounted.
const OVERLAP_MS = 2 * 3600 * 1000;
// One alerts query may never span more than this. LAPI serializes the whole window in one answer (no pagination,
// `limit=0`) and the cost scales with rows: recent 6 h = 7.5-40 s (1-5 k rows), but the Dec 22 spam era runs
// ~84 rows/min — a 4 h slice of it measured 20 118 rows / 12.5 MB / 187 s, so a 6 h backlog slice needs ~280 s.
// The cap keeps chunks inside TIMEOUT_MS (10 min) with ~2× margin; a wider backlog is tiled by fetchEvents with
// `until` instead. (12 h+ of backlog-era rows would breach even that — the tiling exists precisely to avoid them.)
const MAX_ALERTS_WINDOW_MS = 6 * 3600 * 1000;
const FIRST_RUN_SINCE = '168h';        // parity with the Web UI era's 7-day cache
const MAX_BAN_ROWS = 5000;             // findActiveBans sanity cap: above it the answer is "unknown", never a wrong "no"

// LAPI rejects any User-Agent without exactly one '/' (verified live) — spell it from the app's own version.
const USER_AGENT = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return `crowdsec-permaban/${pkg.version ?? '1.0'}`;
  } catch { return 'crowdsec-permaban/1.0'; }
})();

const truncate = (s, max) => (!s || s.length <= max ? s : s.slice(0, max) + '…');

function normalizeCountry(code) {
  if (code === null || code === undefined) return '';
  const c = String(code).trim();
  if (c === '' || c.toLowerCase() === 'unknown') return '';
  return c.toUpperCase();
}

export class CrowdSecSource {
  constructor(lapiUrl, machineId, password, bouncerKey) {
    if (!lapiUrl || !String(lapiUrl).trim()) throw new SourceException('LAPI URL is required.');
    this.baseUrl = String(lapiUrl).trim().replace(/\/+$/, '');
    this.machineId = String(machineId ?? '').trim();
    this.password = String(password ?? '');
    this.bouncerKey = String(bouncerKey ?? '').trim();
    this.token = null;
    this.loginPromise = null;
    this.id = 'crowdsec';
    this.name = 'CrowdSec LAPI';
  }

  /// Machine login (single-flight: a cycle's parallel reads share one POST). The token lives ~1 h; a 401 on any
  /// machine route clears it so the next call re-authenticates.
  async ensureToken() {
    if (this.token) return this.token;
    if (!this.loginPromise) {
      this.loginPromise = (async () => {
        if (!this.machineId || !this.password) throw new SourceAuthException('Machine id and password are required.');
        const r = await this.raw('POST', '/v1/watchers/login', { machine_id: this.machineId, password: this.password, scenarios: [] });
        if (r.status === 401) throw new SourceAuthException('Machine login rejected (HTTP 401). Check the machine id and password.');
        if (r.status >= 400) throw new SourceException(`Login failed: HTTP ${r.status} from ${r.url}: ${truncate(r.text, 300)}`);
        let token = null;
        try { token = JSON.parse(r.text)?.token; } catch { /* non-JSON body */ }
        if (!token) throw new SourceAuthException('Login response did not contain a token.');
        this.token = token;
        return token;
      })().finally(() => { this.loginPromise = null; });
    }
    return this.loginPromise;
  }

  async raw(method, path, body, headers = {}) {
    const url = `${this.baseUrl}${path}`;
    const resp = await fetch(url, {
      method,
      headers: { 'user-agent': USER_AGENT, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await resp.text();
    return { status: resp.status, url, text };
  }

  /// Machine-token request: login on demand, and on a 401 re-login once and retry once — the token's 1 h TTL
  /// (or a server-side restart) must never cost a whole cycle.
  async machineRequest(method, path, body) {
    const token = await this.ensureToken();
    let r = await this.raw(method, path, body, { authorization: `Bearer ${token}` });
    if (r.status === 401) {
      this.token = null;
      const fresh = await this.ensureToken();
      r = await this.raw(method, path, body, { authorization: `Bearer ${fresh}` });
    }
    return r;
  }

  /// Bouncer-key request. A 401 here means a wrong or revoked key — no retry can fix it, so it surfaces as an
  /// auth failure the UI can show.
  async bouncerRequest(method, path, body) {
    if (!this.bouncerKey) throw new SourceAuthException('Bouncer key is not configured.');
    const r = await this.raw(method, path, body, { 'x-api-key': this.bouncerKey });
    if (r.status === 401) throw new SourceAuthException('Bouncer key rejected (HTTP 401). Check the bouncer API key.');
    return r;
  }

  async testConnection() {
    await this.ensureToken();                                            // machine side: login must succeed
    const hb = await this.machineRequest('GET', '/v1/heartbeat');
    if (hb.status >= 400) throw new SourceException(`Connection failed: HTTP ${hb.status} from ${hb.url}`);
    const dec = await this.bouncerRequest('GET', '/v1/decisions?limit=1'); // bouncer side: the stream's credential
    if (dec.status >= 400) throw new SourceException(`Bouncer check failed: HTTP ${dec.status} from ${dec.url}`);
  }

  /// History pull. Alerts come whole-window in one answer (`limit=0`); decisions ride the bouncer stream, whose
  /// cursor lives server-side: no held watermark (first run, corrupt state, or the 24 h resync cadence) means
  /// `startup=true` full resync, a held one means the plain delta. A failed pull leaves the caller's watermarks
  /// untouched — history is never advanced past data we did not receive. `progress(line)` is the seam that lets
  /// a browser watching SSE see the import advance instead of waiting through one silent snapshot.
  async fetchEvents(since, progress) {
    // ── alerts: machine token. The stamp is the newest `created_at` already held, pushed back by the overlap:
    // the API compares with `>=`, so a stamp set exactly at that row would skip same-second alerts on the next
    // poll. The overlap costs duplicate rows that `store.upsertEvents` dedups. The window travels as a Go
    // duration — LAPI answers 500 to anything else.
    const parsed = Number.isFinite(Date.parse(since?.alerts ?? '')) ? Date.parse(since.alerts) : null;
    let sinceParam;
    let untilParam = null;
    let catchUpFromMs = 0;
    let catchUpToMs = 0;
    let catchUpRemainingMs = 0;
    if (parsed === null) {
      sinceParam = FIRST_RUN_SINCE;                     // fresh baseline: the 7-day default, never sliced
    } else {
      const startMs = parsed - OVERLAP_MS;
      const desiredMs = Math.max(1000, Date.now() - startMs);
      sinceParam = goDurationFromMs(desiredMs);
      if (desiredMs > MAX_ALERTS_WINDOW_MS) {
        // Backlog wider than one capped window: slice it server-side. `until` is the same Go-duration spelling
        // and caps the query from above — [now − since, now − until] — so this cycle fetches [start, start +
        // MAX], one tile of the backlog. The watermark then advances to the tile end (or the newest row, whichever
        // is newer) and the overlap re-covers every seam: successive cycles tile the backlog with no gaps and no
        // query over the cap. A LAPI that ignored `until` would answer the whole window instead — slow, visibly
        // failing, never silently wrong.
        untilParam = goDurationFromMs(desiredMs - MAX_ALERTS_WINDOW_MS);
        catchUpFromMs = startMs;
        catchUpToMs = startMs + MAX_ALERTS_WINDOW_MS;
        catchUpRemainingMs = desiredMs - MAX_ALERTS_WINDOW_MS;
      }
    }
    let query = `/v1/alerts?since=${encodeURIComponent(sinceParam)}&limit=0&simulated=false&include_capi=false`;
    if (untilParam) query += `&until=${encodeURIComponent(untilParam)}`;
    const ar = await this.machineRequest('GET', query);
    if (ar.status >= 400) throw new SourceException(`HTTP ${ar.status} from ${ar.url}: ${truncate(ar.text, 300)}`);
    let alertRows;
    try { alertRows = JSON.parse(ar.text); } catch { alertRows = null; }
    if (alertRows !== null && !Array.isArray(alertRows)) throw new SourceException(`Unexpected /v1/alerts answer from ${ar.url}.`);
    const alertItems = (alertRows ?? []).filter((a) => a && a.simulated !== true).map(mapAlert).filter(Boolean);

    // ── decisions: bouncer key, server-side cursor. `full` (null/invalid watermark) resyncs everything; a held
    // watermark pulls only the delta since the last successful one.
    const full = !Number.isFinite(since?.decisions);
    const dr = await this.bouncerRequest('GET', full ? '/v1/decisions/stream?startup=true' : '/v1/decisions/stream');
    if (dr.status >= 400) throw new SourceException(`HTTP ${dr.status} from ${dr.url}: ${truncate(dr.text, 300)}`);
    let decDoc = null;
    try { decDoc = JSON.parse(dr.text); } catch { /* treated as empty below */ }
    const nw = Array.isArray(decDoc?.new) ? decDoc.new : [];
    const del = Array.isArray(decDoc?.deleted) ? decDoc.deleted : [];
    const decItems = [...nw.map((d) => mapDecision(d, false)), ...del.map((d) => mapDecision(d, true))].filter(Boolean);

    if (progress) {
      progress(`Alerts: ${alertItems.length} row(s) since ${sinceParam}.`);
      if (untilParam) {
        progress(`Catch-up chunk ${new Date(catchUpFromMs).toISOString()} -> ${new Date(catchUpToMs).toISOString()}: ~${Math.round(catchUpRemainingMs / 3600000)}h of backlog remaining.`);
      }
      progress(`Decisions: ${full ? 'full resync' : 'delta'} — ${nw.length} active, ${del.length} expired.`);
    }

    // Watermarks: the max decision id seen; for alerts, the newest stamp held — or, on a capped tile, the tile end.
    // An empty resync still yields 0 — finite, so the next poll is a delta instead of another 50 MB resync — while
    // an empty delta yields undefined, so a held watermark is never lost.
    let newest = null;
    for (const a of alertRows ?? []) {
      const ts = String(a?.created_at ?? '');
      if (ts && (newest === null || ts > newest)) newest = ts;
    }
    // A capped tile trusts its end too: `limit=0` means the answer was complete, so everything past the newest row
    // is known-empty. A sparse tail (a spam burst ending mid-tile, or no rows at all) would stall max(created_at)
    // below the tile end and every next cycle would re-fetch the same rows forever; the tile end keeps the tiling
    // moving, and the 2 h overlap re-covers every seam. Normal mode (no `until`) keeps newest-only — its window
    // end is "now", which the watermark must never jump to.
    const tileEndMs = untilParam ? catchUpToMs : null;
    const newestMs = newest === null ? null : Date.parse(newest);
    const alertsWm = tileEndMs !== null && (newestMs === null || newestMs < tileEndMs)
      ? new Date(tileEndMs).toISOString()
      : newest ?? undefined;
    const ids = [...nw, ...del].map((d) => Number(d?.id)).filter((n) => Number.isFinite(n));
    // A loop, not `Math.max(...ids)`: a live full resync carries 100k+ decision ids (blocklist bans are permanent,
    // the count only grows) and spreading them as call arguments overflows the call stack — the cycle died with
    // "Maximum call stack size exceeded" on every resync.
    let maxId;
    if (ids.length > 0) {
      maxId = ids[0];
      for (const id of ids) if (id > maxId) maxId = id;
    } else maxId = full ? 0 : undefined;
    return { items: [...alertItems, ...decItems], watermarks: { alerts: alertsWm, decisions: maxId } };
  }

  /// One ban = one manual alert carrying one decision, exactly the `cscli decisions add` shape: a CIDR value
  /// travels with the range scope. Returns `{success, message, ids}` — ids are informational only (the pipeline
  /// tracks bans by IP); a failed POST reports the server's own words.
  async ban(ip, duration, reason, scenario) {
    const value = String(ip ?? '').trim();
    if (!value) return { success: false, message: 'IP is required.', ids: null };
    const dur = String(duration ?? '').trim();
    if (!dur) return { success: false, message: 'Duration is required.', ids: null };
    const scope = value.includes('/') ? 'range' : 'ip';
    const now = new Date().toISOString();
    const payload = [{
      scenario: scenario ?? '',
      campaign_name: scenario ?? '',
      message: reason ?? '',
      events_count: 1,
      start_at: now,
      stop_at: now,
      capacity: 0,
      leakspeed: '0',
      simulated: false,
      events: [],
      scenario_hash: '',
      scenario_version: '',
      source: { scope, value, ...(scope === 'range' ? { range: value } : {}) },
      decisions: [{ type: 'ban', duration: dur, value, origin: 'cscli', scenario: scenario ?? undefined, scope }],
    }];
    const r = await this.machineRequest('POST', '/v1/alerts', payload);
    if (r.status >= 400) return { success: false, message: `HTTP ${r.status}: ${truncate(r.text, 300)}`, ids: null };
    return { success: true, message: 'Decision added.', ids: extractIds(r.text) };
  }

  /// One POST /v1/alerts carrying N manual alerts — the blocklist drain sends hundreds of IPs per cycle, and the
  /// per-IP round trip dominated the old loop (prod probe 2026-02: ~20 ms/decision inside a batch vs ~50-75 ms per
  /// single POST). The real LAPI answers 201 with the array of created decision ids (strings) and SILENTLY drops
  /// entries whose value it cannot parse: a count mismatch means some alerts never landed, so the ids that did come
  /// back are deleted again — the caller retries the whole chunk next cycle with nothing half-banned and nothing
  /// recorded. Returns {success, message, ids, sent, created}.
  async banBatch(ips, duration, reason, scenario) {
    const list = (Array.isArray(ips) ? ips : []).map((ip) => String(ip ?? '').trim()).filter(Boolean);
    if (list.length === 0) return { success: true, message: 'Nothing to ban.', ids: [], sent: 0, created: 0 };
    const dur = String(duration ?? '').trim();
    if (!dur) return { success: false, message: 'Duration is required.', ids: [], sent: list.length, created: 0 };
    const now = new Date().toISOString();
    const payload = list.map((value) => {
      const scope = value.includes('/') ? 'range' : 'ip';
      return {
        scenario: scenario ?? '',
        campaign_name: scenario ?? '',
        message: reason ?? '',
        events_count: 1,
        start_at: now,
        stop_at: now,
        capacity: 0,
        leakspeed: '0',
        simulated: false,
        events: [],
        scenario_hash: '',
        scenario_version: '',
        source: { scope, value, ...(scope === 'range' ? { range: value } : {}) },
        decisions: [{ type: 'ban', duration: dur, value, origin: 'cscli', scenario: scenario ?? undefined, scope }],
      };
    });
    const r = await this.machineRequest('POST', '/v1/alerts', payload);
    if (r.status >= 400) return { success: false, message: `HTTP ${r.status}: ${truncate(r.text, 300)}`, ids: [], sent: list.length, created: 0 };
    const ids = parseIdList(r.text);
    if (ids.length !== list.length) {
      // Partial landing: delete what did land so the retry starts from a clean slate — no half-banned IP, no store
      // row claiming a ban that is not there. A gone id answering 500 "doesn't exist" is fine either way.
      for (const id of ids) {
        const n = Number(id);
        if (Number.isFinite(n)) await this.machineRequest('DELETE', `/v1/decisions/${n}`);
      }
      return { success: false, message: `LAPI created ${ids.length} of ${list.length} decisions — the created ones were removed again.`, ids, sent: list.length, created: ids.length };
    }
    return { success: true, message: 'Decision added.', ids, sent: list.length, created: ids.length };
  }

  /// One unban = DELETE /v1/decisions/{id} with the machine token. A gone id answers 500 "doesn't exist" — the
  /// end state (no active decision) is reached either way, so it counts as success with nothing removed.
  async unban(decisionId) {
    const n = Number(decisionId);
    if (!Number.isFinite(n)) return { success: false, message: 'Decision id is required.', deleted: 0 };
    const r = await this.machineRequest('DELETE', `/v1/decisions/${n}`);
    if (r.status >= 400) {
      if (/doesn't exist/i.test(r.text)) return { success: true, message: 'Decision already gone.', deleted: 0 };
      return { success: false, message: `HTTP ${r.status}: ${truncate(r.text, 300)}`, deleted: 0 };
    }
    let deleted = 0;
    try {
      const doc = JSON.parse(r.text);
      const nDel = doc?.nbDeleted ?? doc?.nb_deleted;   // the Go model spells it nbDeleted; both spellings accepted
      if (typeof nDel === 'number') deleted = nDel;
      else if (typeof nDel === 'string' && /^\d+$/.test(nDel.trim())) deleted = Number(nDel);
    } catch { /* bodyless 200: still a success, count unknown */ }
    return { success: true, message: 'Decision removed.', deleted };
  }

  /// The pre-ban check: active decisions this server holds for one IP, via the bouncer listing's `value` filter
  /// (2 ms, active-only rows — the bouncer contract). Anything that stops answering cleanly is null = "unknown",
  /// and the pipeline keeps its old flow rather than acting on a wrong "no".
  async findActiveBans(ip) {
    const value = String(ip ?? '').trim();
    if (!value) return null;
    try {
      const r = await this.bouncerRequest('GET', `/v1/decisions?value=${encodeURIComponent(value)}`);
      if (r.status >= 400) return null;
      let doc = null;
      try { doc = JSON.parse(r.text); } catch { return null; }
      const rows = Array.isArray(doc) ? doc : [];
      if (rows.length > MAX_BAN_ROWS) return null;
      return rows
        .map((d) => ({
          id: Number(d?.id), value: String(d?.value ?? '').trim(), scenario: d?.scenario ?? '', scope: d?.scope ?? 'Ip',
          expired: (parseDurationHours(d?.duration) ?? 1) <= 0,
          detail: { type: d?.type ?? 'ban', origin: d?.origin ?? '', duration: d?.duration ?? '', country: '' },
        }))
        .filter((d) => !d.expired && (d.detail.type ?? '') === 'ban');
    } catch { return null; }
  }
}

function mapAlert(a) {
  // Real alerts carry source.ip (+ source.cn); manual decision alerts carry source.value instead.
  const ip = a?.source?.ip ?? a?.source?.value;
  if (!ip || !String(ip).trim()) return null;
  return {
    source: 'crowdsec', kind: 'alert', id: Number(a.id), ts: a.created_at ?? new Date().toISOString(),
    ip: String(ip).trim(), country: normalizeCountry(a.source?.cn), scenario: a.scenario ?? '',
    eventsCount: a.events_count ?? 0, rawJson: JSON.stringify(a),
  };
}

/// LAPI decision rows carry no creation timestamp — the ingest time stands in (the store's timeline stays sane).
/// `duration` is the REMAINING time (Go Duration.String(), negative once past expiry): expiresAt = now + the
/// remainder, and a row at or past its end is expired on its own — no waiting for a `deleted` event.
/// `isDeleted` marks stream `deleted[]` rows: gone or expired since the last pull. They stay bans (type and action
/// untouched — the recidivist count must still see them); the expiry is what marks them dead, never a rewritten
/// action, and no consumer reads an expired row as a live ban.
function mapDecision(d, isDeleted) {
  if (!d?.value || !String(d.value).trim()) return null;
  const remainingH = parseDurationHours(d.duration);
  const expired = isDeleted || (remainingH !== null && remainingH <= 0);
  const expiresAt = remainingH === null ? null : new Date(Date.now() + remainingH * 3600000).toISOString();
  return {
    source: 'crowdsec', kind: 'decision', id: Number(d.id), ts: new Date().toISOString(),
    ip: String(d.value).trim(), country: '', scenario: d.scenario ?? '',
    decisionType: d.type ?? 'ban', decisionAction: d.type ?? 'ban',
    duration: d.duration ?? '', expired, expiresAt, origin: d.origin ?? '',
    rawJson: JSON.stringify(d),
  };
}

/// The ban response's created ids as an array: the real LAPI answers a plain array of id strings
/// (["1621237",…] — verified live); object shapes ({id}, {uuid}, arrays thereof) stay tolerated best-effort.
function parseIdList(text) {
  try {
    const doc = JSON.parse(text);
    const arr = Array.isArray(doc) ? doc : [doc];
    return arr.map((a) => String(typeof a === 'object' && a !== null ? (a.id ?? a.uuid ?? '') : (a ?? ''))).filter(Boolean);
  } catch { return []; }
}

/// The ban response's ids, best-effort: the pipeline tracks bans by IP, so a missing id is never a failure.
function extractIds(text) {
  return parseIdList(text).join(',') || null;
}
