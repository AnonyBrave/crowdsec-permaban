// A mock CrowdSec LAPI shared by the test suites (source, server, render) and the dev demo. It speaks the real
// protocol, verified live against CrowdSec 6.x: machine login (POST /v1/watchers/login → Bearer token, the
// one-slash User-Agent rule), the bouncer key (X-Api-Key) on the decisions routes, the server-cursored stream
// (`startup=true` full resync vs plain delta pull), the Go-duration `since` on alerts (an ISO stamp answers 500),
// null for an empty alert list, manual-alert ban batches, and the idempotent DELETE (a gone id answers 500
// "doesn't exist"). Every request is recorded in `hits`; `state` exposes the mutable server-side truth.
import http from 'node:http';
import { Buffer } from 'node:buffer';   // ESM has no guaranteed global Buffer
import { parseDurationHours } from '../core/format.js';

// The real LAPI silently drops manual-alert entries whose value is not an address (verified live: a garbage value
// comes back as a 201 with one id missing, no error word). The mock mirrors the drop so partial-batch handling is
// tested against the real contract. Loose on purpose: dotted-quad v4 (optional /len) or anything with a colon.
const isAddressValue = (v) => {
  const t = String(v ?? '').trim();
  if (t.includes(':')) return t.length > 1;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?$/.exec(t);
  return !!m && m.slice(1, 5).every((o) => Number(o) <= 255);
};

export const MACHINE = 'permaban';
export const PASSWORD = 'pw';
export const BOUNCER = 'bk-test';

export async function mockLapi({ alerts = [], active = [], expired = [], bouncerKey = BOUNCER, machine = MACHINE, password = PASSWORD, listFails = false, manyRows = false, alertsFail = false } = {}) {
  const hits = [];
  const state = {
    active: [...active],                 // live decisions, id-ascending
    pendingDeleted: [...expired],        // expired/gone since the last pull, not yet delivered
    cursor: 0,                           // max decision id already delivered as `new`
    nextId: 100,                         // ids the mock assigns to decisions born from a ban POST
    logins: 0,
    validTokens: new Set(),
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url, 'http://x');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = undefined; }
      hits.push({ method: req.method, url: req.url, query: u.searchParams, headers: req.headers, body });
      const json = (status, doc) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(doc === null ? 'null' : JSON.stringify(doc));
      };
      const auth = req.headers.authorization ?? '';
      const machineOk = state.validTokens.has(auth.replace(/^Bearer /, ''));
      const bouncerOk = req.headers['x-api-key'] === bouncerKey;
      const p = u.pathname;

      // ── machine side ─────────────────────────────────────────────────────────────
      if (p === '/v1/watchers/login') {
        if (req.method !== 'POST') return json(405, { message: 'method not allowed' });
        // The real LAPI rejects any User-Agent without exactly one '/' — the client must send one.
        const ua = String(req.headers['user-agent'] ?? '');
        if (!/^[^/]+\/[^/]+$/.test(ua)) return json(400, { message: 'invalid user-agent' });
        if (body?.machine_id !== machine || body?.password !== password) return json(401, { message: 'no machine' });
        const token = `tok-${++state.logins}`;
        state.validTokens.add(token);
        return json(200, { token });
      }
      if (p === '/v1/heartbeat') {
        if (!machineOk) return json(401, { message: 'unauthorized' });
        return json(200, { db: 'ok' });
      }
      if (p === '/v1/alerts' && req.method === 'GET') {
        if (!machineOk) return json(401, { message: 'unauthorized' });
        // `since` accepts Go durations only — an ISO stamp answers 500 on the real server. `until` (verified live
        // on v1.8.3 — an ISO or bare-number stamp answers 500 there too) is the same spelling and caps the window
        // from above: the query covers [now − since, now − until]. Inclusive end — the real server's boundary
        // spelling is unverified, and it does not matter: callers re-cover every seam with an overlap.
        const since = u.searchParams.get('since');
        const hours = since === null ? null : parseDurationHours(since);
        if (since !== null && hours === null) return json(500, { message: 'invalid since' });
        const cutoff = hours === null ? 0 : Date.now() - hours * 3600000;
        const until = u.searchParams.get('until');
        const untilHours = until === null ? null : parseDurationHours(until);
        if (until !== null && untilHours === null) return json(500, { message: 'invalid until' });
        const upperCutoff = untilHours === null ? Infinity : Date.now() - untilHours * 3600000;
        const rows = alerts.filter((a) => { const t = Date.parse(a.created_at); return t >= cutoff && t <= upperCutoff; });
        return json(200, rows.length ? rows : null);   // the real LAPI answers an empty list with null
      }
      if (p === '/v1/alerts' && req.method === 'POST') {
        if (!machineOk) return json(401, { message: 'unauthorized' });
        if (alertsFail) return json(500, { message: 'boom' });
        // A manual-alert batch: one decision per alert, exactly like `cscli decisions add`. The real LAPI answers
        // 201 with the array of created decision ids (plain strings) and silently drops entries whose value is not
        // an address — the mock mirrors both, so banBatch's partial-landing cleanup is tested for real.
        const ids = [];
        for (const a of Array.isArray(body) ? body : []) {
          const d = a?.decisions?.[0];
          if (!d || !isAddressValue(d.value)) continue;
          const id = state.nextId++;
          state.active.push({
            id, value: d.value, scenario: d.scenario ?? '', scope: d.scope ?? 'Ip',
            type: d.type ?? 'ban', origin: d.origin ?? 'cscli', duration: d.duration ?? '0s',
          });
          ids.push(String(id));
        }
        return json(201, ids);
      }

      // ── bouncer side ─────────────────────────────────────────────────────────────
      if (p === '/v1/decisions/stream') {
        if (!bouncerOk) return json(401, { message: 'unauthorized' });
        if (u.searchParams.get('startup') === 'true') {
          const doc = { new: [...state.active], deleted: [...state.pendingDeleted] };
          state.pendingDeleted = [];
          state.cursor = state.active.reduce((m, d) => Math.max(m, Number(d.id) || 0), state.cursor);
          return json(200, doc);
        }
        const fresh = state.active.filter((d) => Number(d.id) > state.cursor);
        state.cursor = fresh.reduce((m, d) => Math.max(m, Number(d.id) || 0), state.cursor);
        const doc = { new: fresh, deleted: [...state.pendingDeleted] };
        state.pendingDeleted = [];
        return json(200, doc);
      }
      if (p === '/v1/decisions') {
        if (!bouncerOk) return json(401, { message: 'unauthorized' });
        if (listFails) return json(500, { message: 'boom' });
        const value = u.searchParams.get('value');
        let rows = value === null ? state.active : state.active.filter((d) => String(d.value) === value);
        if (manyRows) rows = Array.from({ length: 5001 }, (_, i) => ({ id: i, value: '10.0.0.9', scenario: 'x', type: 'ban', duration: '1h' }));
        return json(200, rows);   // the listing answers active-only rows, exactly like the bouncer contract
      }
      const del = /^\/v1\/decisions\/(\d+)$/.exec(p);
      if (del && req.method === 'DELETE') {
        if (!machineOk) return json(401, { message: 'unauthorized' });
        const id = Number(del[1]);
        const idx = state.active.findIndex((d) => Number(d.id) === id);
        if (idx === -1) return json(500, { message: `decision ${id} doesn't exist` });   // the real answer for a gone id
        const [row] = state.active.splice(idx, 1);
        state.pendingDeleted.push(row);
        return json(200, { nbDeleted: '1' });
      }

      json(404, { message: 'not found' });
    });
  });
  const port = await new Promise((r) => server.listen(0, () => r(server.address().port)));
  return {
    // Drop keep-alive sockets (Node's fetch pool keeps them open), then close with a safety valve.
    close: () => new Promise((res) => {
      server.closeAllConnections?.();
      server.close(() => res());
      setTimeout(() => res(), 1000);
    }),
    port, url: `http://127.0.0.1:${port}`, hits, state,
    source: new (await import('../core/source.js')).CrowdSecSource(`http://127.0.0.1:${port}`, machine, password, bouncerKey),
  };
}

/// Fixture helpers: alert/decision rows in LAPI spelling, timestamps anchored to "now" so the 168h window and the
/// 14-day chart window always contain them.
export const isoHoursFromNow = (h) => new Date(Date.now() + h * 3600000).toISOString();
export const alert = (id, ts, over = {}) => ({ id, created_at: ts, scenario: 'crowdsecurity/ssh-bf', events_count: 5, simulated: false, source: { ip: `10.0.0.${id}`, cn: 'US' }, ...over });
export const decision = (id, value, duration, over = {}) => ({ id, value, scenario: 'manual/web-ui', scope: 'Ip', type: 'ban', origin: 'cscli', duration, ...over });
