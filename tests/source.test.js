// The LAPI client: machine login (POST /v1/watchers/login) with the one-slash User-Agent rule, the bouncer key on
// the decisions routes, the server-cursored stream (startup=true full resync vs plain delta pull), the Go-duration
// `since` on alerts, and the manual-alert ban / idempotent unban round-trips — against the shared mock LAPI
// (tests/lapi-mock.js) that answers like the real one (verified live against CrowdSec 6.x and its source).
import test from 'node:test';
import assert from 'node:assert/strict';
import { CrowdSecSource, SourceAuthException, SourceException } from '../core/source.js';
import { parseDurationHours } from '../core/format.js';
import { mockLapi, isoHoursFromNow, alert, decision, MACHINE, PASSWORD, BOUNCER } from './lapi-mock.js';

test('SourceConstructor_RequiresAUrl', () => {
  assert.throws(() => new CrowdSecSource('', 'm', 'p', 'k'), SourceException);
  assert.throws(() => new CrowdSecSource(undefined, 'm', 'p', 'k'), SourceException);
});

test('SourceTestConnection_LogsIn_AndChecksBothSides', async () => {
  const m = await mockLapi();
  try {
    await m.source.testConnection();
    const login = m.hits.find((h) => h.url === '/v1/watchers/login');
    assert.ok(login, 'the client logged in');
    assert.deepEqual(login.body, { machine_id: MACHINE, password: PASSWORD, scenarios: [] });
    assert.match(login.headers['user-agent'], /^[^/]+\/[^/]+$/, 'the User-Agent carries exactly one slash');
    assert.ok(m.hits.some((h) => h.url === '/v1/heartbeat' && h.headers.authorization.startsWith('Bearer ')), 'heartbeat with the machine token');
    const bouncerHit = m.hits.find((h) => h.url.startsWith('/v1/decisions?limit=1'));
    assert.ok(bouncerHit, 'the bouncer side was checked');
    assert.equal(bouncerHit.headers['x-api-key'], BOUNCER);
  } finally { m.close(); }

  // Wrong machine password → the login rejects with SourceAuthException.
  const bad = await mockLapi();
  try {
    const src = new CrowdSecSource(`http://127.0.0.1:${bad.port}`, MACHINE, 'wrong', BOUNCER);
    await assert.rejects(() => src.testConnection(), SourceAuthException);
  } finally { bad.close(); }

  // Wrong bouncer key → the decisions check rejects with SourceAuthException (the login itself is fine).
  const wrongKey = await mockLapi({ bouncerKey: 'the-real-key' });
  try {
    const src = new CrowdSecSource(`http://127.0.0.1:${wrongKey.port}`, MACHINE, PASSWORD, 'stale-key');
    await assert.rejects(() => src.testConnection(), SourceAuthException);
  } finally { wrongKey.close(); }

  // No bouncer key configured at all → same honest failure, before any request goes out.
  const none = await mockLapi();
  try {
    const src = new CrowdSecSource(`http://127.0.0.1:${none.port}`, MACHINE, PASSWORD, '');
    await assert.rejects(() => src.testConnection(), SourceAuthException);
  } finally { none.close(); }
});

test('SourceFetchEvents_FirstRunFullResync_MapsBothStreamsAndWatermarks', async () => {
  const alerts = [
    alert(11, '2026-12-20T10:00:00.000Z'),
    alert(12, '2026-12-20T11:00:00.000Z', { scenario: 'manual/web-ui', source: { scope: 'ip', value: '10.0.0.2' } }),
  ];
  const active = [decision(500, '10.0.0.1', '875543h59m0s'), decision(501, '10.0.0.3', '4h0m0s', { origin: 'crowdsec' })];
  const expired = [decision(499, '10.0.0.4', '-152h55m30s')];
  const m = await mockLapi({ alerts, active, expired });
  try {
    const lines = [];
    const pulled = await m.source.fetchEvents(undefined, (l) => lines.push(l));

    // First run: no watermark at all → the alerts window is the 7-day parity default and the stream resyncs fully.
    const alertsHit = m.hits.find((h) => h.url.startsWith('/v1/alerts?'));
    assert.equal(alertsHit.query.get('since'), '168h');
    assert.equal(alertsHit.query.get('limit'), '0');
    assert.equal(alertsHit.query.get('simulated'), 'false');
    assert.equal(alertsHit.query.get('include_capi'), 'false');
    assert.equal(alertsHit.query.get('until'), null, 'the first run does not slice — the 7-day default stands');
    const streamHit = m.hits.find((h) => h.url.startsWith('/v1/decisions/stream'));
    assert.equal(streamHit.query.get('startup'), 'true');

    // 2 alerts + 2 active + 1 expired row, every one mapped.
    assert.equal(pulled.items.length, 5);
    const byId = new Map(pulled.items.map((e) => [`${e.kind}:${e.id}`, e]));
    assert.equal(byId.get('alert:11').ip, '10.0.0.11');
    assert.equal(byId.get('alert:11').country, 'US');
    assert.equal(byId.get('alert:12').ip, '10.0.0.2', 'a manual alert carries its IP in source.value');
    const long = byId.get('decision:500');
    assert.equal(long.expired, false);
    assert.equal(long.duration, '875543h59m0s', 'the remaining-time string passes through for display');
    assert.equal(long.decisionType, 'ban');
    assert.equal(long.decisionAction, 'ban');
    // `duration` is the REMAINING time: expiresAt = now + remaining, to the minute.
    const expectedExpiry = Date.now() + parseDurationHours('875543h59m0s') * 3600000;
    assert.ok(Math.abs(Date.parse(long.expiresAt) - expectedExpiry) < 60000, `expiresAt ${long.expiresAt} vs ~${new Date(expectedExpiry).toISOString()}`);
    const gone = byId.get('decision:499');
    assert.equal(gone.expired, true, 'a negative remaining time is expired');
    // A deleted row WAS a ban: it keeps its type/action so the recidivist count still sees it — the expiry is what
    // marks it dead, never a rewritten action.
    assert.equal(gone.decisionAction, 'ban');
    assert.ok(Date.parse(gone.expiresAt) < Date.now(), 'an expired row carries a past expiry');

    // Watermarks: the newest alert stamp; the max decision id (the pipeline turns a held id into "delta next time").
    assert.equal(pulled.watermarks.alerts, '2026-12-20T11:00:00.000Z');
    assert.equal(pulled.watermarks.decisions, 501);
    assert.equal(lines.length, 2, 'one progress line per stream');
    assert.match(lines[0], /^Alerts: 2 row\(s\) since 168h\.$/);
    assert.match(lines[1], /^Decisions: full resync — 2 active, 1 expired\.$/);
  } finally { m.close(); }
});

// A live deployment's full resync carries every decision the server holds — blocklist bans are permanent, so the
// count grows without bound. The NAS instance died past 100k ids: `Math.max(...ids)` spreads one stack slot per
// argument and overflows the call stack ("Maximum call stack size exceeded") — the watermark needs a loop.
test('SourceFetchEvents_MassiveResync_ComputesTheWatermarkWithoutOverflowing', async () => {
  const N = 200_000;
  const active = Array.from({ length: N }, (_, i) => decision(i + 1, '10.9.0.1', '24h'));
  const m = await mockLapi({ active, expired: [] });
  try {
    const pulled = await m.source.fetchEvents(undefined);
    assert.equal(pulled.items.length, N, 'every row maps');
    assert.equal(pulled.watermarks.decisions, N, 'the max id survives a 200k-row resync');
  } finally { m.close(); }
});

test('SourceFetchEvents_DeltaPull_UsesServerCursor_AndHandlesGarbage', async () => {
  const m = await mockLapi({ active: [decision(500, '10.0.0.1', '875543h59m0s')], expired: [] });
  try {
    const first = await m.source.fetchEvents(undefined);
    assert.equal(first.watermarks.decisions, 500);

    // The server grew one decision and one expired between the pulls: a plain pull (held watermark) is the delta.
    m.state.active = m.state.active.filter((d) => Number(d.id) !== 500);
    m.state.active.push(decision(502, '10.0.0.5', '24h0m0s'));
    m.state.pendingDeleted.push(decision(500, '10.0.0.1', '-1h'));
    const second = await m.source.fetchEvents({ alerts: first.watermarks.alerts, decisions: first.watermarks.decisions });
    const streamHit = m.hits.filter((h) => h.url.startsWith('/v1/decisions/stream')).at(-1);
    assert.equal(streamHit.query.get('startup'), null, 'a held watermark means the plain delta pull');
    const fresh = second.items.find((e) => e.kind === 'decision' && e.id === 502);
    assert.ok(fresh && !fresh.expired, 'the new decision arrives active');
    const expiredRow = second.items.find((e) => e.kind === 'decision' && e.id === 500);
    assert.ok(expiredRow && expiredRow.expired && expiredRow.decisionAction === 'ban');
    assert.equal(second.watermarks.decisions, 502);

    // A corrupt watermark (first run after a bad state write) falls back to the full resync, never a wrong delta.
    m.hits.length = 0;
    await m.source.fetchEvents({ decisions: 'not-a-number' });
    assert.equal(m.hits.find((h) => h.url.startsWith('/v1/decisions/stream')).query.get('startup'), 'true');

    // An empty full resync still yields a finite watermark (0), so the next poll is a delta instead of another resync.
    const empty = await mockLapi();
    try {
      const p = await empty.source.fetchEvents(undefined);
      assert.equal(p.watermarks.decisions, 0);
      assert.equal(p.items.length, 0);
      assert.equal(p.watermarks.alerts, undefined, 'no alerts → the held watermark stays untouched');
    } finally { empty.close(); }
  } finally { m.close(); }
});

test('SourceFetchEvents_StaleWatermark_SlicesTheBacklogWithUntil', async () => {
  const wm = isoHoursFromNow(-26);                                   // watermark 26 h old → a backlog wider than one capped window
  const inChunk = alert(21, isoHoursFromNow(-24));                   // wm + 2 h → inside [wm − 2 h, wm + 4 h]
  const older = alert(22, isoHoursFromNow(-80));                     // before the chunk start → a later cycle tiles it
  const fresher = alert(23, isoHoursFromNow(-1));                    // past the chunk end → the next cycle, once the watermark advances
  const far = alert(24, isoHoursFromNow(-240));                      // 10 days old → outside every window here
  const m = await mockLapi({ alerts: [inChunk, older, fresher, far] });
  try {
    const lines = [];
    const pulled = await m.source.fetchEvents({ alerts: wm, decisions: 5 }, (l) => lines.push(l));
    const hit = m.hits.find((h) => h.url.startsWith('/v1/alerts?'));
    const since = hit.query.get('since');
    assert.match(since, /^\d+h\d+m\d+s$/, 'Go duration spelling, never an ISO stamp');
    // D = now − (wm − 2 h overlap) = 26 h + 2 h = 28 h (± the seconds the test took to run).
    const hours = parseDurationHours(since);
    assert.ok(hours > 27.9 && hours < 28.1, `since ≈ 28h, got ${since}`);
    // The slice is capped at 6 h: until = D − 6 h ≈ 22 h, so the query covers [wm − 2 h, wm + 4 h] — the first
    // tile of the backlog. The next cycle's watermark starts 4 h later; the 2 h overlap re-covers every seam.
    const until = hit.query.get('until');
    const untilHours = parseDurationHours(until);
    assert.ok(untilHours !== null && untilHours > 21.9 && untilHours < 22.1, `until ≈ 22h, got ${until}`);
    assert.deepEqual(pulled.items.filter((e) => e.kind === 'alert').map((e) => e.id), [21], 'only the chunk slice arrives');
    // The tile answered in full (limit=0), so its end is known-empty past the newest row: the watermark jumps to the
    // tile end — a sparse tail (a burst ending mid-tile) would otherwise stall max(created_at) below the end and
    // every next cycle would re-fetch the same rows forever. The 2 h overlap re-covers the seam.
    assert.equal(pulled.watermarks.alerts, new Date(Date.parse(wm) + 4 * 3600 * 1000).toISOString(),
      'a capped tile advances to its end, not the sparse newest row');
    assert.ok(lines.some((l) => /^Catch-up chunk .*: ~22h of backlog remaining\.$/.test(l)),
      `the slice announces itself in the progress log, got ${JSON.stringify(lines)}`);

    // Garbage stamp → the 7-day parity default, not a crash, not an ISO query, and no slicing.
    m.hits.length = 0;
    const garbage = await m.source.fetchEvents({ alerts: 'not-a-date', decisions: 5 });
    const gHit = m.hits.find((h) => h.url.startsWith('/v1/alerts?'));
    assert.equal(gHit.query.get('since'), '168h');
    assert.equal(gHit.query.get('until'), null);
    assert.equal(garbage.watermarks.alerts, fresher.created_at, 'the 7-day window covers every fixture alert');
  } finally { m.close(); }
});

test('SourceFetchEvents_EmptyTileTail_AdvancesToTheTileEnd', async () => {
  const wm = isoHoursFromNow(-26);                                        // backlog wider than one capped window
  const m = await mockLapi({ alerts: [alert(41, isoHoursFromNow(-80))] }); // only a row before the tile start
  try {
    const lines = [];
    const pulled = await m.source.fetchEvents({ alerts: wm, decisions: 5 }, (l) => lines.push(l));
    const hit = m.hits.find((h) => h.url.startsWith('/v1/alerts?'));
    assert.ok(hit.query.get('until') !== null, 'the backlog is still sliced');
    assert.deepEqual(pulled.items.filter((e) => e.kind === 'alert').map((e) => e.id), [], 'the tile holds nothing');
    assert.equal(pulled.watermarks.alerts, new Date(Date.parse(wm) + 4 * 3600 * 1000).toISOString(),
      'an empty tile still advances the watermark to its end — a held stamp would re-fetch the same rows forever');
    assert.ok(lines.some((l) => /^Alerts: 0 row\(s\) since /.test(l)), 'the empty tile is visible in the progress log');
  } finally { m.close(); }
});

test('SourceFetchEvents_FreshWatermark_UsesTheSmallOverlapWithoutUntil', async () => {
  const wm = isoHoursFromNow(-0.5);                                  // 30 min old → desired = 30 m + 2 h overlap = 2.5 h ≤ 6 h cap
  const m = await mockLapi({ alerts: [alert(31, isoHoursFromNow(-0.2))] });
  try {
    const lines = [];
    const pulled = await m.source.fetchEvents({ alerts: wm, decisions: 5 }, (l) => lines.push(l));
    const hit = m.hits.find((h) => h.url.startsWith('/v1/alerts?'));
    const hours = parseDurationHours(hit.query.get('since'));
    assert.ok(hours !== null && hours > 2.4 && hours < 2.6, `since ≈ 2.5h (2h overlap + the 30m-old watermark), got ${hit.query.get('since')}`);
    assert.equal(hit.query.get('until'), null, 'no backlog → no slice');
    assert.ok(!lines.some((l) => /Catch-up/.test(l)), 'no catch-up line in normal mode');
    assert.deepEqual(pulled.items.filter((e) => e.kind === 'alert').map((e) => e.id), [31]);
  } finally { m.close(); }
});

test('SourceFindActiveBans_ValueFilter_OrAnHonestUnknown', async () => {
  const rows = [
    decision(600, '10.0.0.9', '720h0m0s', { scenario: 'blocklist/permaban' }),
    decision(601, '10.0.0.9', '-1h0m0s'),                            // already expired → not a ban
    decision(602, '10.0.0.8', '24h0m0s'),                            // another IP entirely
  ];
  const answer = async (opts, ip) => {
    const m = await mockLapi(opts);
    try { return await m.source.findActiveBans(ip); } finally { m.close(); }
  };

  const active = await answer({ active: rows }, '10.0.0.9');
  assert.ok(Array.isArray(active) && active.length === 1);           // the filter worked, one live ban
  assert.equal(active[0].scenario, 'blocklist/permaban');
  assert.equal(active[0].expired, false);
  assert.deepEqual(await answer({ active: [] }, '10.0.0.9'), [], 'the filter worked and this IP holds nothing');
  assert.equal(await answer({ listFails: true, active: rows }, '10.0.0.9'), null, 'an HTTP failure is "unknown", never a wrong "no"');
  assert.equal(await answer({ manyRows: true }, '10.0.0.9'), null, 'an absurd row count is "unknown" too');
});

test('SourceBan_PostsOneManualAlertPerIp_CidrUsesRangeScope', async () => {
  const m = await mockLapi();
  try {
    const ban = await m.source.ban('8.8.8.8', '876000h', 'permaban: recidivist (3 bans)', 'manual/web-ui');
    assert.equal(ban.success, true);
    const post = m.hits.find((h) => h.url === '/v1/alerts' && h.method === 'POST');
    assert.ok(post, 'the ban went out as a manual alert');
    assert.equal(Array.isArray(post.body), true, 'one alert per IP, in a batch');
    assert.equal(post.body.length, 1);
    const a = post.body[0];
    assert.equal(a.scenario, 'manual/web-ui');
    assert.equal(a.simulated, false);
    assert.deepEqual(a.events, []);
    assert.deepEqual(a.source, { scope: 'ip', value: '8.8.8.8' });
    assert.deepEqual(a.decisions, [{ type: 'ban', duration: '876000h', value: '8.8.8.8', origin: 'cscli', scenario: 'manual/web-ui', scope: 'ip' }]);

    // A CIDR travels with the range scope, exactly like `cscli decisions add --range`.
    const range = await m.source.ban('203.0.113.0/24', '2160h', 'permaban: list', 'blocklist/permaban');
    assert.equal(range.success, true);
    const post2 = m.hits.filter((h) => h.url === '/v1/alerts' && h.method === 'POST').at(-1);
    assert.deepEqual(post2.body[0].source, { scope: 'range', value: '203.0.113.0/24', range: '203.0.113.0/24' });
    assert.equal(post2.body[0].decisions[0].scope, 'range');

    // Round-trip: the decisions the mock just created land in the next delta pull.
    const pull = await m.source.fetchEvents({ decisions: 0 });
    assert.ok(pull.items.some((e) => e.kind === 'decision' && e.ip === '8.8.8.8' && !e.expired));

    // Missing arguments never reach the server.
    assert.equal((await m.source.ban('', '1h', 'r', 's')).success, false);
    assert.equal((await m.source.ban('1.2.3.4', '', 'r', 's')).success, false);
  } finally { m.close(); }
});

test('SourceBanBatch_OnePostCarriesEveryIp_AndAnswersTheCreatedIds', async () => {
  const m = await mockLapi();
  try {
    const r = await m.source.banBatch(['8.8.8.8', '8.8.4.4', '1.1.1.1'], '876000h', 'permaban: imported blocklist', 'blocklist/permaban');
    assert.equal(r.success, true);
    assert.equal(r.sent, 3);
    assert.equal(r.created, 3);
    assert.equal(r.ids.length, 3, 'the real LAPI answers the array of created decision ids');
    const post = m.hits.find((h) => h.url === '/v1/alerts' && h.method === 'POST');
    assert.ok(post, 'the batch went out as manual alerts');
    assert.equal(post.body.length, 3, 'one alert per IP in a single POST');
    assert.deepEqual(post.body[0].decisions[0], { type: 'ban', duration: '876000h', value: '8.8.8.8', origin: 'cscli', scenario: 'blocklist/permaban', scope: 'ip' });
    // Round-trip: every decision is live server-side.
    assert.equal(m.state.active.length, 3);

    // An empty batch is an honest no-op — nothing goes out.
    const before = m.hits.length;
    const empty = await m.source.banBatch([], '1h', 'r', 's');
    assert.equal(empty.success, true);
    assert.equal(empty.sent, 0);
    assert.equal(m.hits.length, before, 'no HTTP for an empty batch');
    // A missing duration never reaches the server.
    assert.equal((await m.source.banBatch(['1.2.3.4'], '', 'r', 's')).success, false);
  } finally { m.close(); }
});

test('SourceBanBatch_PartialLanding_CleansUpTheCreatedIds_AndReportsFailure', async () => {
  const m = await mockLapi();
  try {
    // The real LAPI silently drops values it cannot parse (verified live): 2 valid + 1 garbage answer 201 with
    // only 2 ids and no error. banBatch must not claim success — the created decisions are deleted again and the
    // caller retries the whole chunk next cycle with nothing half-banned and nothing recorded.
    const r = await m.source.banBatch(['8.8.8.8', 'not-an-ip', '8.8.4.4'], '876000h', 'permaban: imported blocklist', 'blocklist/permaban');
    assert.equal(r.success, false);
    assert.equal(r.sent, 3);
    assert.equal(r.created, 2, 'only the two valid alerts were created');
    assert.match(r.message, /2 of 3/);
    assert.equal(m.state.active.length, 0, 'the created decisions were deleted again — nothing half-banned');
    const dels = m.hits.filter((h) => h.method === 'DELETE');
    assert.equal(dels.length, 2, 'one DELETE per created id');
  } finally { m.close(); }
});

test('SourceBanBatch_ServerError_FailsWithoutClaims', async () => {
  const m = await mockLapi({ alertsFail: true });
  try {
    const r = await m.source.banBatch(['8.8.8.8', '8.8.4.4'], '876000h', 'r', 's');
    assert.equal(r.success, false);
    assert.match(r.message, /HTTP 500/);
    assert.equal(r.created, 0);
    assert.equal(m.state.active.length, 0);
  } finally { m.close(); }
});

test('SourceUnban_DeletesServerSide_AndMissingIsIdempotent', async () => {
  const m = await mockLapi();
  try {
    await m.source.ban('8.8.8.8', '876000h', 'permaban: recidivist', 'manual/web-ui');
    const id = m.state.active[0].id;
    assert.equal(m.hits.some((h) => h.method === 'DELETE'), false, 'the ban itself deletes nothing');

    const un = await m.source.unban(id);
    assert.equal(un.success, true);
    assert.equal(un.deleted, 1);
    const delHit = m.hits.find((h) => h.url === `/v1/decisions/${id}` && h.method === 'DELETE');
    assert.ok(delHit, 'DELETE /v1/decisions/{id} with the machine token');
    assert.equal(delHit.headers.authorization.startsWith('Bearer '), true);
    assert.equal(m.state.active.length, 0, 'the decision is gone server-side');

    // A gone id answers 500 "doesn't exist" on the real LAPI — the end state is reached either way: success.
    const again = await m.source.unban(id);
    assert.equal(again.success, true);
    assert.equal(again.deleted, 0);
    assert.equal((await m.source.unban('not-a-number')).success, false);
  } finally { m.close(); }
});

test('SourceMachineRequest_OnTokenExpiry_ReloginsOnceAndRetries', async () => {
  const m = await mockLapi();
  try {
    await m.source.testConnection();                       // login #1, token cached
    assert.equal(m.state.logins, 1);
    m.state.validTokens.clear();                           // the token dies server-side (1 h TTL, clock skew, ...)
    const hb = await m.source.machineRequest('GET', '/v1/heartbeat');
    assert.equal(hb.status, 200, 'the 401 triggered one re-login and one retry');
    assert.equal(m.state.logins, 2);
  } finally { m.close(); }
});
