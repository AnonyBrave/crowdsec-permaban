// The HTTP source client: paged reads, the incremental `since_ts` pull that keeps a big deployment's polls cheap, and
// ban/unban round-trips against a mock Web UI answering like TheDuffman85/crowdsec-web-ui.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Buffer } from 'node:buffer';   // ESM has no guaranteed global Buffer (core/source.js does the same)
import { CrowdSecSource } from '../core/source.js';

/// A mock Web UI that answers paging exactly like the real one (`page`/`page_size`, `pagination.total_pages`) and honours
/// `since_ts` as a `created_at >= value` filter. Every request it received is recorded so tests can count pages.
async function mockUi({ alerts = [], decisions = [], ignoreIp = false } = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    // `Buffer` is imported explicitly: this file runs in ESM, where the global is not guaranteed.
    if (req.headers.authorization !== 'Basic ' + Buffer.from('u:p').toString('base64')) {
      res.writeHead(401, { 'content-type': 'application/json', connection: 'close' }); return res.end('{}');
    }
    const u = new URL(req.url, 'http://x');
    const since = u.searchParams.get('since_ts');
    const page = Number(u.searchParams.get('page') ?? 1);
    const size = Number(u.searchParams.get('page_size') ?? 200);

    const stream = u.pathname === '/api/alerts' ? alerts : decisions;
    // The real Web UI honours `ip=` (one of the few filters this build does not ignore) — the `findActiveBans`
    // tests rely on it; `ignoreIp` simulates an older build that silently ignores the parameter, so the honest
    // answer for such a server is "unknown" (null), never a wrong "no".
    const ipFilter = u.searchParams.get('ip');
    let rows = since ? stream.filter((r) => String(r.created_at) >= since) : stream;
    if (ipFilter && !ignoreIp) rows = rows.filter((r) => String(r.value ?? r.source?.ip ?? '') === ipFilter);
    const slice = rows.slice((page - 1) * size, page * size);
    const doc = { pagination: { page, page_size: size, total_items: rows.length, total_pages: Math.max(1, Math.ceil(rows.length / size)) }, data: slice };
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify(doc));
  });
  const port = await new Promise((r) => srv.listen(0, () => r(srv.address().port)));
  return { close: () => { srv.close(); srv.closeAllConnections?.(); }, hits, source: new CrowdSecSource(`http://127.0.0.1:${port}`, 'u', 'p') };
}

const alert = (id, ts) => ({ id, created_at: ts, scenario: 'ssh-bf', events_count: 5, source: { ip: `10.0.0.${id % 200}`, cn: 'US' } });
const decision = (id, ts) => ({ id, value: `10.0.0.${id % 200}`, created_at: ts, expired: false, detail: { type: 'ban', action: 'ban', origin: 'crowdsec' } });

test('SourceFetchEvents_PagesEveryListing_AndReportsWatermarks', async () => {
  const alerts = Array.from({ length: 450 }, (_, i) => alert(i + 1, `2026-11-0${1 + (i % 5)}T0${i % 9}:00:00.000Z`));
  const decisions = Array.from({ length: 30 }, (_, i) => decision(100 + i, `2026-11-0${1 + (i % 5)}T1${i % 9}:00:00.000Z`));
  const m = await mockUi({ alerts, decisions });

  // The progress seam is what lets a browser watch a ~130-page first import advance: one line per fetched page, naming
  // the stream, the page number out of the API's own `total_pages`, and the running row count.
  const lines = [];
  const pulled = await m.source.fetchEvents(undefined, (l) => lines.push(l));
  assert.equal(pulled.items.length, alerts.length + decisions.length);   // every row mapped, both streams merged
  assert.deepEqual(Object.keys(pulled.watermarks).sort(), ['alerts', 'decisions']);
  // The alerts watermark is the newest `created_at`; the decisions watermark is now the max decision ID (the
  // incremental stop bound), not a timestamp. (Alerts run 00–08 h; decision ids 100..129 in this fixture.)
  assert.equal(pulled.watermarks.alerts, '2026-11-05T08:00:00.000Z');
  assert.equal(pulled.watermarks.decisions, 129);

  // Paging: 450 alerts at the API's own 200-row cap is three pages, 30 decisions is one.
  assert.equal(m.hits.filter((h) => h.startsWith('/api/alerts')).length, 3);
  assert.equal(m.hits.filter((h) => h.startsWith('/api/decisions')).length, 1);

  // Progress lines mirror those requests: 3 alert pages + 1 decision page, each naming its stream and total.
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Fetching \/api\/alerts: page 1\/3, 200 row\(s\) so far\.$/);
  assert.match(lines[2], /^Fetching \/api\/alerts: page 3\/3, 450 row\(s\) so far\.$/);
  assert.match(lines[3], /^Fetching \/api\/decisions: page 1\/1, 30 row\(s\) so far\.$/);

  m.close();
});

test('SourceFindActiveBans_AskedByIp_ActiveExpiredUnbanAndIgnoredFilter', async () => {
  // The pipeline asks the server directly before re-posting a ban, because the polled decision listing is capped
  // and an old active decision can live on the server forever without entering the store. The source returns the
  // active ban ROWS and stays policy-free — the pipeline decides which scenarios are its own. The answers that
  // matter: active ban → [row]; expired/unban/no rows → []; an older build that ignores `ip=` → null ("unknown").
  const ban = (id, over = {}) => ({ id, value: '10.0.0.5', created_at: '2026-12-01T10:00:00.000Z', expired: false, scenario: 'ssh-bf', detail: { type: 'ban', action: 'ban', origin: 'crowdsec' }, ...over });
  // `finally` closes the mock even when the assertion fails — an unclosed server would hang the suite instead.
  const answer = async (opts, ip) => {
    const m = await mockUi(opts);
    try { return await m.source.findActiveBans(ip); } finally { m.close(); }
  };

  const active = await answer({ decisions: [ban(1)] }, '10.0.0.5');
  assert.ok(Array.isArray(active) && active.length === 1);          // the row itself, scenario carried through
  assert.equal(active[0].scenario, 'ssh-bf');
  assert.deepEqual(await answer({ decisions: [ban(1, { expired: true })] }, '10.0.0.5'), []);          // expired ban
  assert.deepEqual(await answer({ decisions: [ban(1, { detail: { type: 'ban', action: 'unban', origin: 'crowdsec' } })] }, '10.0.0.5'), []);   // unban is not a ban
  assert.deepEqual(await answer({ decisions: [] }, '10.0.0.5'), []);                                    // no decision at all
  assert.equal(await answer({ ignoreIp: true, decisions: [ban(1), { id: 2, value: '10.9.9.9', created_at: '2026-12-01T11:00:00.000Z', expired: false, detail: { type: 'ban', action: 'ban', origin: 'crowdsec' } }] }, '10.0.0.5'), null);   // filter ignored → unknown
});

test('SourceFetchEvents_IncrementalPollSkipsAlertsItAlreadyHolds', async () => {
  const alerts = Array.from({ length: 450 }, (_, i) => alert(i + 1, `2026-11-0${1 + (i % 5)}T0${i % 9}:00:00.000Z`));
  const decisions = Array.from({ length: 30 }, (_, i) => decision(100 + i, `2026-11-0${1 + (i % 5)}T1${i % 9}:00:00.000Z`));
  const m = await mockUi({ alerts, decisions });

  const first = await m.source.fetchEvents();
  assert.ok(first.watermarks.alerts > '2026-11-04');   // newest alert of the full pull

  // Second poll with those watermarks: the stamp is pushed back a day (the API compares `>=`, so same-second rows must
  // not be skipped), which costs only the handful of alerts inside that overlap — one page, deduped by the store — instead
  // of ~2000 pages for hundreds of thousands of stored rows.
  m.hits.length = 0;
  const second = await m.source.fetchEvents(first.watermarks);
  assert.equal(m.hits.filter((h) => h.startsWith('/api/alerts')).length, 1);
  const alertHits = m.hits.filter((h) => h.startsWith('/api/alerts'));
  assert.match(alertHits[0], /since_ts=/);
  assert.ok(second.items.filter((e) => e.kind === 'alert').length <= 200, 'overlap must stay inside one page');

  // Decisions are incremental now: the held watermark (129) bounds the pull and nothing newer exists, so the second
  // poll returns zero new decision rows. Expiry changes are reconciled locally, not by re-reading the listing.
  assert.equal(second.items.filter((e) => e.kind === 'decision').length, 0);

  // A new alert after the stamp does land next poll — the watermark advances, nothing is lost in between. Counting it
  // means resetting the fixture's overlap: only rows newer than the previous newest alert are genuinely new.
  alerts.push(alert(900, '2026-12-10T08:00:00.000Z'));
  const third = await m.source.fetchEvents(second.watermarks);
  assert.ok(third.items.some((e) => e.kind === 'alert' && e.id === 900));
  assert.equal(third.watermarks.alerts, '2026-12-10T08:00:00.000Z');

  m.close();
});

test('SourceFetchEvents_GarbageWatermarkFallsBackToAFullPull', async () => {
  const alerts = [alert(1, '2026-11-05T09:00:00.000Z'), alert(2, '2026-11-06T09:00:00.000Z')];
  const m = await mockUi({ alerts, decisions: [] });

  const pulled = await m.source.fetchEvents({ alerts: 'not-a-date', decisions: '' });
  assert.equal(pulled.items.filter((e) => e.kind === 'alert').length, 2);   // unparsable stamp → full pull, no crash
  assert.match(m.hits[0], /page=1/);
  assert.ok(!m.hits.some((h) => h.includes('since_ts=')));

  m.close();
});

test('SourceBanAndUnban_RoundTripAgainstTheMockWebUi', async () => {
  // The real UI answers `{ result: [id] }` on a ban and `{ nbDeleted: "1" }` on a delete; the pipeline needs that id
  // to unban by it later. A dedicated mock speaks only those two routes.
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/api/decisions') && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }); return res.end('{"result":[77]}');
    }
    if (req.url.startsWith('/api/decisions/') && req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }); return res.end('{"nbDeleted":"1"}');
    }
    res.writeHead(404, { connection: 'close' }); res.end('{}');
  });
  const port = await new Promise((r) => srv.listen(0, () => r(srv.address().port)));
  const src = new CrowdSecSource(`http://127.0.0.1:${port}`, 'u', 'p');

  const ban = await src.ban('8.8.8.8', '2160h', 'permaban: recidivist (3 bans)', 'manual/web-ui');
  assert.equal(ban.success, true);
  assert.equal(ban.ids, '77');

  const un = await src.unban(77);
  assert.equal(un.success, true);
  assert.equal(un.deleted, 1);

  srv.close(); srv.closeAllConnections?.();
});

test('SourceFetchEvents_MapsDecisionDuration', async () => {
  const decisions = [{
    id: 7, value: '9.9.9.9', created_at: '2026-12-01T00:00:00.000Z', expired: false,
    detail: { type: 'ban', action: 'ban', origin: 'crowdsec', duration: '4h' },
  }];
  const m = await mockUi({ decisions });
  const pulled = await m.source.fetchEvents();
  const mapped = pulled.items.find((e) => e.kind === 'decision' && e.id === 7);
  assert.ok(mapped, 'the decision maps through');
  assert.equal(mapped.duration, '4h');
  m.close();
});

test('SourceFetchDecisions_PartialIncrementalStopsAtWatermark', async () => {
  // 500 decisions ids 1..500 served newest-first (page 1 = newest), the real Web UI's order. Watermark 50 holds ids
  // 1..50, so ids 51..500 are new: three pages, stopping once a page dips to/below 50.
  const decisions = Array.from({ length: 500 }, (_, i) => decision(500 - i, '2026-12-01T00:00:00.000Z'));
  const m = await mockUi({ decisions });
  const pulled = await m.source.fetchEvents({ decisions: 50 });
  const fresh = pulled.items.filter((e) => e.kind === 'decision');
  assert.equal(fresh.length, 450);
  assert.ok(fresh.every((e) => e.id > 50 && e.id <= 500));
  assert.equal(pulled.watermarks.decisions, 500);
  assert.equal(m.hits.filter((h) => h.startsWith('/api/decisions')).length, 3);
  m.close();
});

test('SourceFetchDecisions_NothingNewHoldsTheWatermark', async () => {
  const decisions = Array.from({ length: 500 }, (_, i) => decision(500 - i, '2026-12-01T00:00:00.000Z'));
  const m = await mockUi({ decisions });
  const pulled = await m.source.fetchEvents({ decisions: 500 });
  assert.equal(pulled.items.filter((e) => e.kind === 'decision').length, 0);
  assert.equal(pulled.watermarks.decisions, 500, 'the held max ID is kept, not reset');
  assert.equal(m.hits.filter((h) => h.startsWith('/api/decisions')).length, 1, 'a single page is enough to prove nothing is new');
  m.close();
});

test('SourceFetchDecisions_FullPullWithoutWatermark', async () => {
  const decisions = Array.from({ length: 500 }, (_, i) => decision(500 - i, '2026-12-01T00:00:00.000Z'));
  const m = await mockUi({ decisions });
  const pulled = await m.source.fetchEvents(undefined);
  assert.equal(pulled.items.filter((e) => e.kind === 'decision').length, 500);
  assert.equal(pulled.watermarks.decisions, 500);
  assert.equal(m.hits.filter((h) => h.startsWith('/api/decisions')).length, 3);
  m.close();
});

test('SourceFetchDecisions_GarbageWatermarkFallsBackToFullPull', async () => {
  const decisions = Array.from({ length: 500 }, (_, i) => decision(500 - i, '2026-12-01T00:00:00.000Z'));
  const m = await mockUi({ decisions });
  const pulled = await m.source.fetchEvents({ decisions: 'not-a-number' });
  assert.equal(pulled.items.filter((e) => e.kind === 'decision').length, 500);
  assert.equal(pulled.watermarks.decisions, 500);
  m.close();
});
