// Pipeline tests against a mock source, mirroring PipelineService semantics: baseline on the first run,
// auto-ban issued for foreign recidivists via the executor, banned IPs leaving the candidate list, the store
// guard against double bans, and the reconcile pass clearing app-ban state after an external unban.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventStore } from '../core/store.js';
import { Pipeline, resyncDue } from '../core/pipeline.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'perma-pipe-'));
const settings = (over = {}) => ({
  lapiUrl: 'http://mock', lapiMachine: 'u', lapiPassword: 'p', lapiBouncerKey: 'bk', pollIntervalSeconds: 60, webUiLookbackHours: 168,
  safeCountries: ['FR'], autoBanEnabled: true, permanentDuration: '876000h', banScenario: 'manual/web-ui',
  banReasonPrefix: 'permaban', historyRetentionDays: 90, notificationsEnabled: true, initialized: false,
  blocklists: [],   // dedicated-tab rows are the canonical schema; fixture helpers set arrays below, harness fetcher injects list text offline
  scoring: { recidivistBanThreshold: 3, aggressiveEventThreshold: 1000, aggressiveScenarioThreshold: 2,
    eventWeight: 1, scenarioWeight: 100, banWeight: 500, safeCountryBanEnabled: true, safeCountryBanScore: 2500 },
  ...over,
});

const alert = (id, ip, eventsCount, scenario, ts, country) =>
  ({ source: 'crowdsec', kind: 'alert', id, ip, ts, country, scenario, eventsCount });
// `scenario` defaults to '' — the foreign-looking empty scenario a seeded decision carries when the test does not
// name one. The removal path's scenario-matched unban only lifts decisions under a configured blocklist scenario,
// so tests that expect an unban seed the banning row's own scenario (the helper keeps every existing call site working).
const banDecision = (id, ip, ts, { expired = false, country = '', scenario = '' } = {}) =>
  ({ source: 'crowdsec', kind: 'decision', id, ip, ts, decisionType: 'ban', decisionAction: 'ban', expired, country, scenario });

// `serverBans` is the server-side ground truth for the pre-POST check (`findActiveBans` in core/source.js): a map
// ip → scenarios of the active bans LAPI currently holds for that IP. The pipeline adopts only when one of
// those scenarios is its own; a foreign ban no longer holds the rule ban back. Tests seed it to reproduce a
// deployment where the polled listing never shows a decision the server actually has (capped listing).
function mockSource(events, serverBans = new Map()) {
  const calls = [];
  const batchCalls = [];
  const source = {
    calls, batchCalls,
    // `batchFail = true` simulates the real LAPI's partial batch answer (silent drop → fewer ids than sent): the
    // pipeline must keep the chunk pending instead of recording bans that are not on the server.
    batchFail: false,
    setEvents: (e) => { events = e; },
    async fetchEvents() { return events.map((e) => ({ ...e })); },
    async ban(ip, duration, reason, scenario) { calls.push({ ip, duration, reason, scenario }); return { success: true, message: 'Decision added', ids: '1' }; },
    async banBatch(ips, duration, reason, scenario) {
      const list = [...ips];
      batchCalls.push({ ips: list, duration, reason, scenario });
      for (const ip of list) calls.push({ ip, duration, reason, scenario });   // per-IP view, exactly like ban()
      if (source.batchFail) return { success: false, message: `mock: LAPI created 0 of ${list.length} decisions`, ids: [], sent: list.length, created: 0 };
      return { success: true, message: 'Decision added', ids: list.map((_, i) => String(i + 1)), sent: list.length, created: list.length };
    },
    async unban(id) { calls.push({ unban: id }); return { success: true, message: 'Decision removed', deleted: 1 }; },
    async findActiveBans(ip) { return (serverBans.get(ip) ?? []).map((scenario) => ({ scenario })); },
  };
  return source;
}

// `fetcher` is the imported-list seam (async url → list text); when it throws, the pipeline logs and keeps its state.
// `progress` collects the pipeline's mid-cycle progress lines (the SSE `progress` frames in production) so a test can
// watch a long cycle's phases instead of only its end result.
function harness(initialEvents, over = {}, fetcher = async () => '', serverBans = new Map()) {
  const dir = tempDir();
  const store = EventStore.open(dir);
  const s = settings(over);
  const logs = [], notices = [], progress = [];
  const source = mockSource(initialEvents, serverBans);
  const p = new Pipeline({ getSettings: () => s, store, source, log: (l) => logs.push(l), blockFetcher: fetcher });
  p.notifier = (title, body) => notices.push(`${title}: ${body}`);
  p.onProgress = (line) => progress.push(line);
  return { dir, store, settings: s, pipeline: p, source, logs, notices, progress };
}

// A foreign recidivist with no active ban: three expired bans + 50 events → candidate, score 1650.
const seeds = (ip = '1.2.3.4', country = 'US') => [
  alert(1, ip, 50, 'ssh-bf', '2026-11-05T09:00:00.000Z', country),
  banDecision(11, ip, '2026-11-03T09:00:00.000Z', { expired: true }),
  banDecision(12, ip, '2026-11-02T09:00:00.000Z', { expired: true }),
  banDecision(13, ip, '2026-11-01T09:00:00.000Z', { expired: true }),
];

// The tick loop's catch is the last resort for anything runCycle rethrows (a fetch timeout, a bug): it must leave a
// visible activity line, not just an SSE frame a closed browser never sees — a prod incident once ran for hours on
// silent 3-minute timeouts while healthz still read "ok".
test('Tick_LogsUnexpectedCycleErrors_InsteadOfFailingSilently', async () => {
  const h = harness([]);
  h.source.fetchEvents = async () => { throw new Error('the operation was aborted'); };
  h.pipeline.start();
  await new Promise((r) => setTimeout(r, 50));
  h.pipeline.stop();
  assert.ok(h.logs.some((l) => /CYCLE FAILED/.test(l)), `expected a CYCLE FAILED activity line, got ${JSON.stringify(h.logs)}`);
});

// PermaBan's own manual alerts come back through the alerts window: every ban the app itself issues (recidivist or
// imported-list) lands in LAPI as an alert, and the 2 h window re-serves it — prod measured 364 k of 606 k stored
// rows as blocklist re-ingestions of bans the app itself created (2026-12-23). They are dropped before the upsert:
// the ban state lives in the decisions and the store's own records, never in these alerts. Decisions under own
// scenarios are NOT filtered — the recidivist count, the Banned view and reconcile all read them.
test('OwnScenarioAlerts_AreDroppedBeforeIngest', async () => {
  const h = harness([
    alert(1, '1.2.3.4', 50, 'ssh-bf', '2026-11-05T09:00:00.000Z', 'US'),
    { source: 'crowdsec', kind: 'alert', id: 2, ip: '9.9.9.9', ts: '2026-11-05T09:00:00.000Z', country: '', scenario: 'manual/web-ui', eventsCount: 1 },
    { source: 'crowdsec', kind: 'alert', id: 3, ip: '8.8.8.8', ts: '2026-11-05T09:00:00.000Z', country: '', scenario: 'blocklist/permaban', eventsCount: 1 },
    { source: 'crowdsec', kind: 'decision', id: 4, ip: '9.9.9.9', ts: '2026-11-05T09:00:00.000Z', decisionType: 'ban', decisionAction: 'ban', expired: false, scenario: 'manual/web-ui' },
  ], listSettings());
  h.settings.initialized = true;

  const r = await h.pipeline.runCycle();

  assert.equal(r.eventsFetched, 4);                 // LAPI really returned all four rows
  assert.equal(r.droppedOwnAlerts, 2);              // the recidivist-scenario and the list-scenario alerts are dropped
  assert.equal(r.newEvents, 2);                     // foreign alert + own decision stored
  assert.equal(h.store.totalEvents(), 2);
  assert.ok(h.logs.some((l) => /own-alerts dropped/.test(l)), `expected the Sync line to report the drop, got ${JSON.stringify(h.logs)}`);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('FirstRun_BaselineNoNotify_AndAutoBansForeignRecidivist', async () => {
  const h = harness(seeds());

  const r = await h.pipeline.runCycle();

  // Score 50×1 + 1×100 + 3×500 = 1650, recidivist; foreign → auto-ban issued with the settings' duration/prefix.
  assert.equal(r.autoBansIssued, 1);
  assert.deepEqual(h.source.calls[0], { ip: '1.2.3.4', duration: '876000h',
    reason: 'permaban: recidivist (3 bans)', scenario: 'manual/web-ui' });
  assert.ok(h.store.isAutoBanned('1.2.3.4'));
  // The card reads the lifetime counter, not this cycle's number: a page opened after idle cycles shows what has been
  // issued all along (`state.json`), so an indicator can never read 0 on reload.
  assert.equal(r.autoBansIssued, 1);
  assert.equal(r.autoBansTotal, 1);
  assert.equal(r.candidates[0].action, 'auto-ban');

  // First run records the baseline silently (no notification storm).
  assert.equal(h.settings.initialized, true);
  assert.deepEqual(h.notices.filter((n) => n.startsWith('PermaBan — new candidate(s)')), []);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('SecondRun_NoDoubleBan_AndBannedIpLeavesTheCandidateList', async () => {
  const h = harness(seeds());

  await h.pipeline.runCycle();                       // cycle 1 issues the permanent ban
  assert.equal(h.source.calls.length, 1);

  // Cycle 2: the LAPI lists the new active decision → the IP is in the Banned view, not a candidate, and the
  // store guard means no second POST.
  h.source.setEvents([...seeds(), banDecision(100, '1.2.3.4', new Date().toISOString(), { country: 'US' })]);
  const r2 = await h.pipeline.runCycle();
  assert.ok(!r2.candidates.some((c) => c.ip === '1.2.3.4'));
  assert.ok(r2.banned.some((b) => b.ip === '1.2.3.4' && b.autoBannedByApp));
  assert.equal(h.source.calls.length, 1);

  // The ban expires server-side: the liveness sync marks it expired, so the recidivist re-enters the candidate
  // list (already app-banned → no POST this cycle), and the reconcile pass clears the app state.
  h.source.setEvents([...seeds(), banDecision(100, '1.2.3.4', new Date().toISOString(), { expired: true })]);
  const r3 = await h.pipeline.runCycle();
  assert.ok(r3.candidates.some((c) => c.ip === '1.2.3.4'));          // candidate again once the ban is gone
  assert.equal(h.source.calls.length, 1);                            // store guard: still one POST total
  assert.ok(h.logs.some((l) => l.includes('unbanned externally')));

  const r4 = await h.pipeline.runCycle();                            // state cleared → permanent ban issued again
  assert.equal(r4.autoBansIssued, 1);
  assert.equal(h.source.calls.length, 2);

  // The lifetime count is the number the card shows: idle cycles keep it steady, a re-issued ban counts as a fresh
  // issuance, and reopening the store (the next launch) reads exactly the same value from `state.json`.
  assert.equal(r2.autoBansTotal, 1);
  assert.equal(r3.autoBansTotal, 1);
  assert.equal(r4.autoBansTotal, 2);
  const reopened = EventStore.open(h.dir);
  assert.equal(reopened.autoBansTotal(), 2);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ExternalUnban_ClearsTheAppBanState', async () => {
  const h = harness(seeds('5.6.7.8', 'DE'));

  await h.pipeline.runCycle();                       // app-bans the recidivist and records it
  assert.ok(h.store.isAutoBanned('5.6.7.8'));
  assert.equal(h.source.calls.length, 1);

  // The LAPI lists no decision for that IP any more (unbanned on the server) → reconcile must drop the state.
  h.source.setEvents([alert(1, '5.6.7.8', 10, 's', '2026-11-04T09:00:00.000Z', 'DE')]);
  await h.pipeline.runCycle();
  assert.ok(!h.store.isAutoBanned('5.6.7.8'));
  assert.ok(h.logs.some((l) => l.includes('unbanned externally')));

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('SafeCountryBelowGate_IsSuggestedNotBanned', async () => {
  const h = harness([
    alert(1, '9.9.9.9', 300, 's/one', '2026-11-04T09:00:00.000Z', 'FR'),
    alert(2, '9.9.9.9', 200, 's/two', '2026-11-05T09:00:00.000Z', 'FR'),
    banDecision(30, '9.9.9.9', '2026-11-01T09:00:00.000Z', { expired: true }),
    banDecision(31, '9.9.9.9', '2026-11-02T09:00:00.000Z', { expired: true }),
    banDecision(32, '9.9.9.9', '2026-11-03T09:00:00.000Z', { expired: true }),
  ]);

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '9.9.9.9');
  assert.ok(c);                                       // recidivist, score 500 + 200 + 1500 = 2200 < gate 2500
  assert.equal(c.action, 'suggest');
  assert.match(c.reason, /safe country \(FR\), score 2,200 < 2,500/);
  assert.equal(h.source.calls.length, 0);             // nothing banned on the server

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('SafeCountryAtGate_IsBannedLikeAnyForeigner', async () => {
  const h = harness([
    alert(1, '6.6.6.6', 2000, 's/a', '2026-11-04T09:00:00.000Z', 'FR'),
    alert(2, '6.6.6.6', 2000, 's/b', '2026-11-05T09:00:00.000Z', 'FR'),   // 4000 events + 2 scenarios
    banDecision(40, '6.6.6.6', '2026-11-03T09:00:00.000Z', { expired: true }),
    banDecision(41, '6.6.6.6', '2026-11-04T09:00:00.000Z', { expired: true }),   // score 4000 + 200 + 1500 = 5700 ≥ gate
    banDecision(42, '6.6.6.6', '2026-11-05T09:00:00.000Z', { expired: true }),
  ]);

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '6.6.6.6');
  assert.equal(c.action, 'auto-ban');
  assert.match(c.reason, /safe-country threshold 2,500/);
  assert.equal(h.source.calls.length, 1);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('MasterSwitchOff_NoBanIsIssuedEvenAboveTheGate', async () => {
  const h = harness([
    alert(1, '8.7.6.5', 2000, 's/a', '2026-11-04T09:00:00.000Z', 'FR'),
    alert(2, '8.7.6.5', 2000, 's/b', '2026-11-05T09:00:00.000Z', 'FR'),   // clears the safe-country gate with room to spare
    banDecision(40, '8.7.6.5', '2026-11-03T09:00:00.000Z', { expired: true }),
    banDecision(41, '8.7.6.5', '2026-11-04T09:00:00.000Z', { expired: true }),
    banDecision(42, '8.7.6.5', '2026-11-05T09:00:00.000Z', { expired: true }),
  ], { autoBanEnabled: false });

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '8.7.6.5');
  assert.equal(c.action, 'suggest');
  assert.match(c.reason, /auto-ban disabled/);
  assert.equal(h.source.calls.length, 0);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ── imported lists (dedicated tab rows): ban on arrival, per-URL schedules/ownership, union removal windows, unban by the live decision id ───────

// Canonical row helper: `listRow` builds a dedicated-tab row, `listSettings` wraps it as the settings array.
const listRow = (rowOver = {}) => ({ url: 'https://example.test/list', enabled: true, banScenario: 'blocklist/permaban', refreshMinutes: 60, unbanMinutes: 1440, capPerCycle: 200, ...rowOver });
// Canonical rows. Tests drive immediate refetches through `state.json` stamps (same URL) — a restart-resumed schedule key is the URL, not the row object.
const listSettings = (rowOver = {}) => settings({ blocklists: [listRow(rowOver)] });

test('BlocklistFirstRun_BansEveryListedIp_AndCountsTheLifetimeTotal', async () => {
  const fetchCalls = [];
  const h = harness([], listSettings(), async (url) => {
    fetchCalls.push(url);
    return `# header comment\n198.51.100.4   # CN AS1234 owner\n5.6.7.8\nbogus line\n172.20.1.5   # private → dropped`;
  });

  const r = await h.pipeline.runCycle();

  // Every public IP in the list gets a permanent ban with the app's duration/prefix/scenario; the comment tail, header
  // lines, and the private address are ignored. Bans share the lifetime counter with rule auto-bans: total 2.
  assert.equal(r.blocklistAdded, 2);
  assert.equal(r.blocklistTracked, 2);
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['198.51.100.4', '5.6.7.8']);
  // The ban uses this row's own scenario, not the global auto-ban `manual/web-ui`.
  assert.equal(h.source.calls[0].scenario, 'blocklist/permaban');
  assert.equal(r.autoBansIssued, 0);   // list bans never count as rule auto-bans: no webhook alert for an imported list
  assert.equal(r.autoBansTotal, 2);
  assert.match(h.source.calls[0].reason, /^permaban: imported blocklist$/);

  // The dedicated Blocklists tab gets its own per-URL detail for this cycle (schedule stamp + added/unbanned), not just the global totals.
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.ok(d && typeof d.syncAt === 'string' && d.syncAt, `per-URL detail has no schedule stamp: ${JSON.stringify(r.blocklists)}`);
  assert.equal(d.skip, null);
  assert.deepEqual([d.added, d.unbanned], [2, 0]);

  // The first cycle is baseline: bans are logged and counted, notifications stay quiet (same rule as every candidate).
  assert.ok(h.logs.some((l) => l.includes('BLOCKLIST-BANNED 198.51.100.4')));
  assert.equal(fetchCalls.length, 1);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistBans_NeverReachTheWebhook_RuleAutoBansStillDo', async () => {
  // The deployment issue this guards: a list row re-bans up to `capPerCycle` IPs every cycle, so those POSTs used to
  // bury the rule auto-bans a human reads (and flood Discord with `(1/4)…(4/4)` chunks of list noise).
  const h = harness(seeds(), listSettings({ capPerCycle: 200 }), async () => '203.0.113.7\n203.0.113.8');

  // Cycle 1 is the baseline: it issues every ban (list + rule) yet stays silent, and the list bans really were posted.
  const r1 = await h.pipeline.runCycle();
  assert.equal(h.notices.length, 0);
  assert.equal(r1.blocklistAdded, 2);
  assert.ok(h.logs.some((l) => l.includes('BLOCKLIST-BANNED 203.0.113.7')));

  // Cycle 2: the schedule is not due yet, so no new ban is issued and there is nothing to announce — list bans never
  // create webhook traffic of their own.
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistSkip, 'not due');
  assert.equal(r2.autoBansIssued, 0);
  assert.equal(h.notices.length, 0);

  // Cycle 3 forces a refetch (same trick as the schedule test: rewind this URL's stamp in `state.json`). The list still
  // claims both IPs, so nothing is added or unbanned — yet the cycle re-bans them on the server (`recordAutoBan` refreshes
  // their records), which is exactly what used to send every tracked IP back to the webhook. Only one message may appear:
  // the candidate alert for the recidivist the rules flagged on cycle 1, and it must carry no "imported list ban" line.
  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');
  const r3 = await h.pipeline.runCycle();
  assert.equal(r3.blocklistSkip, null);                    // the list really was downloaded this cycle
  assert.ok(h.source.calls.length >= 2);                   // …and both IPs are still tracked
  for (const n of h.notices) assert.ok(!n.includes('imported list ban'), `list ban leaked into the webhook: ${n}`);
  for (const n of h.notices) assert.ok(!n.includes('imported list ban'), `list ban leaked into the webhook: ${n}`);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// A synthetic list of n public IPs (198.18/16 is benchmark space — never routed, never real).
const listIps = (n) => Array.from({ length: n }, (_, i) => `198.18.0.${i + 1}`).join('\n');

test('BlocklistBans_GoOutInBatches_NotOnePostPerIp', async () => {
  const h = harness([], listSettings({ capPerCycle: 250 }), async () => listIps(250));
  const r = await h.pipeline.runCycle();
  assert.equal(r.blocklistAdded, 250);
  assert.deepEqual(h.source.batchCalls.map((b) => b.ips.length), [100, 100, 50], 'chunks of 100 — the size the prod probe measured');
  assert.equal(h.source.calls.filter((c) => c.ip).length, 250, 'every IP is still recorded per-IP');
  assert.equal(h.source.batchCalls[0].scenario, 'blocklist/permaban');
  assert.match(h.source.batchCalls[0].reason, /^permaban: imported blocklist$/);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistRemainder_DrainsEveryCycle_NotOnlyRefreshCycles', async () => {
  // The prod pain this fixes: a 250-IP list with capPerCycle 100 used to wait for the next refresh (60 min) for the
  // remaining 150 — a 100k list took weeks. The deferred remainder now drains at capPerCycle every cycle.
  const fetchCalls = [];
  const h = harness([], listSettings({ capPerCycle: 100 }), async (url) => { fetchCalls.push(url); return listIps(250); });

  const r1 = await h.pipeline.runCycle();
  assert.equal(r1.blocklistAdded, 100, 'cycle 1: fetch + the first 100');
  assert.equal(h.source.batchCalls.length, 1);

  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistSkip, 'not due', 'the list is not re-fetched…');
  assert.equal(r2.blocklistAdded, 100, '…but the remainder still drains at cap');
  assert.equal(fetchCalls.length, 1, 'no second download');

  const r3 = await h.pipeline.runCycle();
  assert.equal(r3.blocklistAdded, 50, 'cycle 3: the last 50');
  assert.equal(h.pipeline.pendingListBans.has('https://example.test/list'), false, 'the pending set is empty afterwards');

  const r4 = await h.pipeline.runCycle();
  assert.equal(r4.blocklistAdded, 0, 'nothing left to drain');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistBatchFailure_StaysPending_AndRetriesNextCycle', async () => {
  const h = harness([], listSettings({ capPerCycle: 100 }), async () => listIps(120));
  h.source.batchFail = true;
  const r1 = await h.pipeline.runCycle();
  assert.equal(r1.blocklistAdded, 0, 'a failed batch records nothing');
  assert.ok(h.logs.some((l) => /BLOCKLIST BAN FAILED/.test(l)), `the failure is visible in the activity log: ${JSON.stringify(h.logs)}`);
  assert.equal(h.pipeline.pendingListBans.get('https://example.test/list').size, 120, 'the failed chunk stays pending — plus the 20 that were over cap');

  h.source.batchFail = false;
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistAdded, 100, 'next cycle retries the pending chunk');
  const r3 = await h.pipeline.runCycle();
  assert.equal(r3.blocklistAdded, 20, 'and the over-cap remainder follows');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ReadOnlyCycle_ScoresTheFrozenHistory_AndRecordsNothing', async () => {
  const h = harness(seeds());

  const first = await h.pipeline.runCycle();          // read-write cycle: history + auto-ban recorded
  assert.equal(first.newEvents, 4);
  const total = h.store.totalEvents();

  h.store.readOnly = true;                            // simulate the blocked data folder for this launch
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.newEvents, 0);                      // every store write is a silent no-op
  assert.equal(r2.totalEvents, total);                // the frozen history still scores everything
  assert.ok(r2.connected);                            // read-only mode keeps polling normally

  const c = r2.candidates.find((x) => x.ip === '1.2.3.4');
  assert.ok(c && c.autoBannedByApp);                  // the app-ban state loaded from disk blocks a second POST
  assert.equal(r2.autoBansIssued, 0);
  assert.equal(h.source.calls.length, 1);             // cycle 1 issued exactly one ban

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistSchedule_RefreshesOnlyWhenDue_AndUnbansAfterTheConfiguredWindow', async () => {
  const fetchCalls = [];
  const URL_A = 'https://example.test/list';
  const L1 = '# list\n198.51.100.4\n5.6.7.8';
  const h = harness([], listSettings(), async (url) => {
    fetchCalls.push(url);
    return fetchCalls.length === 1 ? L1 : '198.51.100.4';   // cycle 3: the URL is refreshed again and no longer lists 5.6.7.8
  });

  await h.pipeline.runCycle();                                  // cycle 1: both IPs banned, schedule stamped under URL_A
  assert.equal(fetchCalls.length, 1);

  // The live LAPI now lists the two decisions — this is what an unban-by-id lookup reads. Both carry the banning
  // row's scenario: the scenario-matched removal pass lifts only decisions under a configured blocklist scenario.
  h.source.setEvents([
    banDecision(100, '198.51.100.4', new Date().toISOString(), { scenario: 'blocklist/permaban' }),
    banDecision(101, '5.6.7.8', new Date().toISOString(), { scenario: 'blocklist/permaban' }),
  ]);

  const r2 = await h.pipeline.runCycle();                       // same URL, window not elapsed → no download
  assert.equal(r2.blocklistSkip, 'not due');
  assert.equal(r2.blocklistAdded, 0);
  assert.equal(r2.blocklistUnbanned, 0);
  assert.equal(fetchCalls.length, 1);

  // Force the URL's own stamp in `state.json` into the past and open its grace window to 0 minutes: a real refreshed listing missing an IP
  // starts (and completes) the global absence pass in the same cycle. Union rule: this is the only refreshing row, so its 0-minute delay applies.
  h.settings.blocklists[0].unbanMinutes = 0;
  h.store.setListSync(URL_A, '2020-01-01T00:00:00.000Z');
  const r3 = await h.pipeline.runCycle();
  assert.equal(fetchCalls.length, 2);
  assert.equal(r3.blocklistAdded, 0);                             // 198.51.100.4 is already banned and tracked → nothing to do
  assert.equal(r3.blocklistUnbanned, 1);                          // window is 0 minutes: immediate unban
  assert.ok(h.source.calls.some((c) => c.unban === 101));         // deleted by the decision id live in the store
  assert.equal(h.store.blockEntry('5.6.7.8'), undefined);         // every refreshing URL's ownership dropped
  assert.ok(!h.store.isAutoBanned('5.6.7.8'));                    // the app-ban flag drops with it
  assert.equal(r3.blocklistTracked, 1);

  const r4 = await h.pipeline.runCycle();                         // same URL again → schedule-gated: no third fetch
  assert.equal(r4.blocklistSkip, 'not due');
  assert.equal(fetchCalls.length, 2);
  assert.ok(h.logs.some((l) => l.includes('BLOCKLIST-UNBANNED 5.6.7.8')));

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistDetail_CarriesSnapshotSizeAndOwned', async () => {
  const h = harness([], listSettings(), async () => '198.51.100.4\n5.6.7.8\nbogus line\n172.20.1.5');
  const r = await h.pipeline.runCycle();
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.snapshotSize, 2, 'the parsed count of public IPs only');
  assert.equal(d.owned, 2, 'both banned IPs are owned by the URL');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistDetail_NotDueAndFetchFailed_KeepTheLastKnownSize', async () => {
  let calls = 0;
  const h = harness([], listSettings(), async () => {
    calls++;
    if (calls === 1) return '198.51.100.4\n5.6.7.8';
    throw new Error('bad HTTP day');
  });
  const r1 = await h.pipeline.runCycle();
  assert.equal(r1.blocklists[0].snapshotSize, 2);

  // Cycle 2: not due — the stored size and the ownership stand, no fetch.
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklists[0].skip, 'not due');
  assert.equal(r2.blocklists[0].snapshotSize, 2);
  assert.equal(r2.blocklists[0].owned, 2);

  // Cycle 3: the schedule is due again but the fetch fails — last known size survives (spec: size known → bar stays).
  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');
  const r3 = await h.pipeline.runCycle();
  assert.equal(r3.blocklists[0].skip, 'fetch failed');
  assert.equal(r3.blocklists[0].snapshotSize, 2);
  assert.equal(r3.blocklists[0].owned, 2);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BlocklistDetail_OwnedDropsWhenTheUnbanCompletes', async () => {
  const calls = [];
  const h = harness([], listSettings({ unbanMinutes: 0 }), async () => {
    calls.push(1);
    return calls.length === 1 ? '198.51.100.4\n5.6.7.8' : '198.51.100.4';   // cycle 2: the list dropped 5.6.7.8
  });
  const r1 = await h.pipeline.runCycle();
  assert.deepEqual([r1.blocklists[0].snapshotSize, r1.blocklists[0].owned], [2, 2]);

  // The live LAPI now lists the two decisions — this is what an unban-by-id lookup reads, under the banning row's
  // scenario: the scenario-matched removal pass lifts only decisions under a configured blocklist scenario. Without
  // a matching decision the absence pass takes the no-decision path (completeBlockUnban without a server call) and
  // counts no unban.
  h.source.setEvents([
    banDecision(100, '198.51.100.4', new Date().toISOString(), { scenario: 'blocklist/permaban' }),
    banDecision(101, '5.6.7.8', new Date().toISOString(), { scenario: 'blocklist/permaban' }),
  ]);

  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');   // due again
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistUnbanned, 1, 'the absence window is 0 → the unban runs this cycle');
  assert.equal(r2.blocklists[0].snapshotSize, 1);
  assert.equal(r2.blocklists[0].owned, 1, 'the unbanned IP left the ownership count');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// Per-list ETA (additive detail fields the progress UI only formats): `pending` = snapshot IPs the app does not own
// yet, `etaSeconds` = pending / capPerCycle rounded up, in poll seconds. Hand-computed: cap 2, 10 IPs → cycle 1 bans
// 2, pending 8, eta ceil(8/2) × 60 s = 240; cycle 2 drains 2 more, pending 6, eta 180.
test('BlocklistEta_PendingAndSecondsPerCycle', async () => {
  const h = harness([], listSettings({ capPerCycle: 2 }), async () => listIps(10));

  const r1 = await h.pipeline.runCycle();
  const d1 = r1.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d1.pending, 8, '10 listed, 2 banned within cap → 8 still pending');
  assert.equal(d1.etaSeconds, 240, 'ceil(8/2) cycles × 60 s poll');

  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');   // due again: the remainder drains at cap
  const r2 = await h.pipeline.runCycle();
  const d2 = r2.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d2.pending, 6);
  assert.equal(d2.etaSeconds, 180);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// The two ends of the ETA scale: nothing pending renders 0 (not null, not NaN), and a list never fetched successfully
// has no size to count from → both fields null (the UI renders nothing rather than a bogus number).
test('BlocklistEta_ZeroPendingAndNullSize', async () => {
  const h = harness([], listSettings({ capPerCycle: 200 }), async () => listIps(10));
  const r = await h.pipeline.runCycle();
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.pending, 0, 'every listed IP banned within cap → nothing pending');
  assert.equal(d.etaSeconds, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });

  const h2 = harness([], listSettings(), async () => { throw new Error('x'); });
  const r2 = await h2.pipeline.runCycle();
  const d2 = r2.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d2.snapshotSize, null, 'a failed fetch leaves no size');
  assert.equal(d2.pending, null);
  assert.equal(d2.etaSeconds, null);
  fs.rmSync(h2.dir, { recursive: true, force: true });
});

// The cap keeps one cycle's API load bounded on a big list; the remainder lands on the next real fetch. Each URL owns its own cap, and entries
// already tracked (and present) are skipped — presence bookkeeping is free, cap gates network bans/unbans. Tests force the immediate refetch by
// moving that URL's schedule stamp in `state.json` into the past, the same mechanism a restart/next-cycle uses for a row whose interval elapsed.
test('BlocklistCap_AppliesTheListOverSeveralCycles', async () => {
  const CONTENT = '1.1.1.1\n2.2.2.2\n3.3.3.3\n4.4.4.4';
  const URL_A = 'https://example.test/list';
  const h = harness([], listSettings({ capPerCycle: 2, unbanMinutes: 0 }), async () => CONTENT);

  const r = await h.pipeline.runCycle();
  assert.equal(r.blocklistAdded, 2);                              // exactly the row's cap: first two in list order
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['1.1.1.1', '2.2.2.2']);

  h.store.setListSync(URL_A, '2020-01-01T00:00:00.000Z');         // same URL, schedule due again: immediate refetch of the same content
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistAdded, 2);                             // the rest of the list on this cycle (the first two are tracked + present)
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4']);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// A decision the list did not issue no longer holds the list back: PermaBan imposes its own permanent ban under the
// row's scenario on top (the 2026-12-21 coexistence promise). The other half — leaving the lists must never lift
// someone else's ban — is implemented by the removal path's scenario-matched unban (Task 2).
test('Blocklist_ImposesPermanentBanOnForeignDecisions', async () => {
  const h = harness([banDecision(200, '7.7.7.7', new Date().toISOString())],   // active ban created outside the app
    listSettings(), async () => '7.7.7.7');

  const r = await h.pipeline.runCycle();
  assert.equal(r.blocklistAdded, 1);
  const call = h.source.calls.find((c) => c.ip === '7.7.7.7');
  assert.ok(call, 'the foreign-decision IP receives PermaBan\'s own ban');
  assert.equal(call.scenario, 'blocklist/permaban');                 // the row's scenario, never the foreign one
  assert.ok(h.store.blockEntry('7.7.7.7'));                         // tracked → its removal can only unban the app's own decision
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.owned, 1);

  // Review focus 1: the just-imposed IP is not re-POSTed on the next cycle — the second sighting is bookkeeping only.
  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistAdded, 0);
  assert.equal(h.source.calls.filter((c) => c.ip).length, 1);       // still exactly the one ban call from cycle 1

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// An IP the app already banned (by rules) is adopted into the list's ownership without a second POST; the adoption
// sits above the active-decision check, so a live decision never hides the IP from the list's bookkeeping.
test('Blocklist_AdoptsAppBannedIps_WithoutRePosting', async () => {
  const h = harness([], listSettings(), async () => '1.2.3.4\n5.6.7.8');
  h.store.recordAutoBan('1.2.3.4', null, '', 0, 'permaban: test');   // app-banned by rules before the list saw it

  const r = await h.pipeline.runCycle();
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['5.6.7.8']);    // no POST for the app-banned IP
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.owned, 2);                                          // the adopted IP counts as owned by the URL
  assert.equal(d.added, 1);                                          // only the freshly POSTed IP was added
  assert.ok(h.store.blockEntry('1.2.3.4'));                          // adopted into the list's ownership

  // Cycle 2 (rewound stamp, same content): both IPs are tracked + present → bookkeeping only, no new ban call.
  h.store.setListSync('https://example.test/list', '2020-01-01T00:00:00.000Z');
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistAdded, 0);
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['5.6.7.8']);    // no new ban call at all

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// Imposition obeys the same per-cycle cap as fresh imports: a foreign-decision IP beyond the cap defers, never POSTs over it.
test('Blocklist_ImpositionStillObeysCapPerCycle', async () => {
  const h = harness([banDecision(200, '2.2.2.2', new Date().toISOString())],
    listSettings({ capPerCycle: 1 }), async () => '1.1.1.1\n2.2.2.2');

  const r = await h.pipeline.runCycle();
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['1.1.1.1']);    // exactly one ban call — the cap held
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.added, 1);
  assert.equal(h.store.blockEntry('2.2.2.2'), undefined);            // deferred, never tracked → its owned stays 0

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// The adoption reorder pinned: an app-banned IP whose decision is ALSO live (own or foreign) is still adopted —
// the old loop skipped it behind the active-decision check, so the list never owned it.
test('Blocklist_AdoptsAppBannedIp_EvenWhenItsDecisionIsLive', async () => {
  const h = harness([banDecision(201, '1.2.3.4', new Date().toISOString())],
    listSettings(), async () => '1.2.3.4\n5.6.7.8');
  h.store.recordAutoBan('1.2.3.4', null, '', 0, 'permaban: test');

  const r = await h.pipeline.runCycle();
  assert.deepEqual(h.source.calls.map((c) => c.ip), ['5.6.7.8']);    // adopted, not re-POSTed
  assert.ok(h.store.blockEntry('1.2.3.4'), 'the live decision no longer hides the app-banned IP from adoption');
  const d = r.blocklists.find((x) => x.url === 'https://example.test/list');
  assert.equal(d.owned, 2);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// Union rule + the longest configured grace among the lists downloading in this cycle (the user's chosen semantics):
// refreshed presence in ANY row closes/protects the global window; sources are taken back per URL; a *global* absence window opens only
// when every refreshing listing misses an IP, and that long-window is measured from the longest `unbanMinutes` across successful fetches.
test('BlocklistsUnion_PresenceProtects_AndLongestGraceWinsTheGlobalWindow', async () => {
  const A = 'https://example.test/listA';
  const B = 'https://example.test/listB';
  const IP = '203.0.110.178';
  const OLD = '2020-01-01T00:00:00.000Z';
  const contents = new Map([[A, IP], [B, IP]]);   // fetched row texts by URL (offline fixture — no network)

  const h = harness([], settings({ blocklists: [
    { url: A, enabled: true, banScenario: 'blocklist/abuseA', refreshMinutes: 60, unbanMinutes: 0, capPerCycle: 5 },
    { url: B, enabled: true, banScenario: 'blocklist/permaban', refreshMinutes: 60, unbanMinutes: 60, capPerCycle: 5 },
  ] }), async (url) => contents.get(url) ?? '');

  const r1 = await h.pipeline.runCycle();                          // A bans the fresh IP once; B's refreshed listing joins its source set free
  assert.equal(r1.blocklistAdded, 1);
  assert.deepEqual(h.source.calls.map((c) => c.ip), [IP]);          // exactly one permanent ban for two lists claiming it
  assert.equal(h.source.calls[0].scenario, 'blocklist/abuseA');     // row A (the URL that banned the fresh IP) used its own configured scenario
  // The live LAPI now shows a decision: unban lookups read this. Row A issued the ban, so it carries row A's scenario —
  // the scenario-matched removal pass lifts only decisions under a configured blocklist scenario.
  h.source.setEvents([banDecision(10, IP, new Date().toISOString(), { scenario: 'blocklist/abuseA' })]);

  contents.set(A, '');                                             // cycle 2: row A refreshes WITHOUT the IP; row B presence keeps the entry protected
  h.store.setListSync(A, OLD); h.store.setListSync(B, OLD);        // force both URLs' own schedule stamps into the past (same rows)
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistUnbanned, 0);
  let entry = h.store.blockEntry(IP);
  assert.ok(entry && !entry.removedAt);                            // a refreshing list owns it → no global window at all
  assert.deepEqual([entry.sources.includes(A), entry.sources.includes(B)], [false, true]);   // A's claim taken back by its real listing; B still owns it

  contents.set(A, ''); contents.set(B, '');                        // cycle 3: every refreshing listing misses the IP → global absence opens
  h.store.setListSync(A, OLD); h.store.setListSync(B, OLD);
  const r3 = await h.pipeline.runCycle();
  entry = h.store.blockEntry(IP);
  assert.ok(entry && entry.removedAt);                             // first global absence stamped by B letting go
  assert.deepEqual([...entry.sources], []);                        // no refreshing list claims the IP any more
  assert.equal(r3.blocklistUnbanned, 0);                            // longest configured grace (B's 60 min) is measured from this stamp: far from over

  entry.removedAt = OLD;                                           // simulate that long global window as it has fully run out
  h.store.setListSync(A, OLD); h.store.setListSync(B, OLD);        // the same content (no row lists the IP) refreshed again under cap
  const r4 = await h.pipeline.runCycle();
  assert.equal(r4.blocklistUnbanned, 1);                            // eligible: unban fires once, counted against one of these URLs' remaining cap
  assert.ok(h.source.calls.some((c) => c.unban === 10));           // by the decision id live in the store — ownership pass, not a foreign ban
  assert.equal(h.store.blockEntry(IP), undefined);                 // completeBlockUnban drops the entry and the app-ban flag together

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// The removal half of the coexistence promise (Behavior 5): leaving the lists must never lift a ban the app did not
// issue. Cycle 1 imposes on the foreign decision (Task 1); when the IP leaves the list and the window runs out, the
// scenario-matched unban finds no own decision → the entry completes as bookkeeping: no unban POST of any id, the
// foreign decision stays live on the server.
test('BlocklistUnban_NeverLiftsForeignBansOnRemoval', async () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  let content = '7.7.7.7';
  const h = harness([banDecision(200, '7.7.7.7', new Date().toISOString())],   // active ban created outside the app
    listSettings(), async () => content);

  await h.pipeline.runCycle();                                   // cycle 1: imposition — the foreign decision stays live, the app's own ban is POSTed and the IP tracked
  assert.ok(h.store.blockEntry('7.7.7.7'));

  content = '';                                                  // cycle 2: the refreshed list no longer claims the IP → the global absence window opens
  h.store.setListSync('https://example.test/list', OLD);
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistUnbanned, 0, 'the 1440-minute window is nowhere near over');
  assert.ok(h.store.blockEntry('7.7.7.7')?.removedAt);

  h.store.blockEntry('7.7.7.7').removedAt = OLD;                 // simulate that long window as fully run out
  h.store.setListSync('https://example.test/list', OLD);
  const r3 = await h.pipeline.runCycle();                        // final cycle: absence confirmed, window elapsed → the removal pass decides
  assert.ok(!h.source.calls.some((c) => c.unban !== undefined),
    `no unban call of any id — the foreign ban must survive: ${JSON.stringify(h.source.calls)}`);
  assert.equal(h.store.blockEntry('7.7.7.7'), undefined, 'completeBlockUnban drops the entry without a POST');
  assert.ok(h.source.calls.every((c) => c.scenario === undefined || c.scenario !== ''),
    `the foreign scenario never appears in any call: ${JSON.stringify(h.source.calls)}`);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('BannedSnapshot_CapsDeliveredRows_ButReportsExactTotals', async () => {
  // Ids must be unique: the store keys events by source:kind:id, so reusing one id collapses the listing into a single
  // row. Timestamps are recent and distinct — `purgeOlderThan` drops rows outside the 90-day retention window (86400000
  // ms per day), and the newest-first order also proves the truncation keeps the freshest rows. The callback takes
  // `(_, i)`: this Node build hands Array.from's *first* argument as undefined, only the index arrives in second place.
  const DAY = 86_400_000;
  const stamp = (daysBack) => new Date(Date.now() - daysBack * DAY).toISOString();
  const many = Array.from({ length: 2001 }, (_, i) => banDecision(1000 + i, `10.0.0.${i % 256}`, stamp(i % 90)));

  const h = harness(many);
  const r = await h.pipeline.runCycle();

  assert.equal(r.bannedTotal, 2001);                 // exact count of active decisions, not the delivered page
  assert.equal(r.uniqueBannedIps, 256);              // and the exact unique-IP count of that same full set
  assert.equal(r.banned.length, 2000);               // one row short: the cap held
  assert.equal(r.dashboard.bannedIps, 256);          // dashboard series measured over the full set too
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ProgressLines_ReportEachFetchedPage_AndTheCycleDuration', async () => {
  // A fresh deployment's first cycle pages through ~130 API requests before any number exists. The pipeline used to be
  // silent for all of it; now every page and the closing duration go through `progress`, which the server forwards as an
  // SSE `progress` frame (see server.js) and this harness collects. Rule auto-bans also announce themselves live.
  // A source that ignores the second argument (an older ISource, or any fixture below) still works: it just contributes
  // no page lines, so this fixture injects one that reports like core/source.js does.
  const h = harness(seeds());
  h.source.fetchEvents = async (_, progress) => {
    for (let page = 1; page <= 3; page++) progress?.(`Fetching /api/alerts: page ${page}/3, ${page * 200} row(s) so far.`);
    return seeds().map((e) => ({ ...e }));
  };
  const r = await h.pipeline.runCycle();

  assert.ok(h.progress.some((l) => /^Fetching \/api\/alerts: page \d+\/\d+, \d+ row\(s\) so far\.$/.test(l)), 'page lines come from the source seam');
  assert.ok(h.progress.some((l) => l.startsWith('Auto-banning candidate 1.2.3.4')), 'the rule ban is announced while it runs');
  const last = h.progress[h.progress.length - 1];
  assert.match(last, /^Cycle finished in \d+(\.\d)? s\.$/);   // duration line closes the cycle

  // Progress lines are also ordinary activity lines: `progress()` logs them, so an SSE-less user still sees them.
  assert.ok(h.logs.some((l) => l === last), 'the same line lands in the activity log');
  assert.equal(r.autoBansIssued, 1);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ── server-side ground truth for auto-bans (the live Discord flood): the deployment's decision listing is capped, so
// an old active decision lives on the server forever without entering the store, and the LAPI silently dedups a
// repeat POST — the store says "not banned" cycle after cycle while the server holds the ban. The old code re-POSTed
// and re-announced "auto-ban issued" on alternate cycles, forever; the fix asks the server before posting and adopts
// — but only when the decision carries one of the app's own scenarios (the coexistence tests below).
test('ServerAlreadyHoldsTheBan_AdoptsIt_WithoutRePostingOrAlerting', async () => {
  const serverBans = new Map([['45.148.10.80', ['manual/web-ui']]]);   // the app's own scenario
  const h = harness(seeds('45.148.10.80'), {}, async () => '', serverBans);

  const r1 = await h.pipeline.runCycle();                 // baseline cycle: the server already holds the ban
  assert.equal(h.source.calls.length, 0);                 // adopted, never posted
  assert.ok(h.store.isAutoBanned('45.148.10.80'));        // the "by app" flag is adopted so the guard keeps working
  assert.equal(r1.autoBansIssued, 0);
  assert.ok(h.logs.some((l) => l.includes('AUTO-BAN ADOPTED 45.148.10.80')));

  // Cycle after cycle the store still holds no decision row for the IP, so it re-enters the candidate list —
  // but nothing is posted and nothing reaches the webhook any more.
  h.source.setEvents([
    alert(1, '45.148.10.80', 50, 'ssh-bf', '2026-11-05T09:00:00.000Z', 'US'),
    alert(2, '45.148.10.80', 1, 'http-bf', new Date().toISOString(), 'US'),
    banDecision(11, '45.148.10.80', '2026-11-03T09:00:00.000Z', { expired: true }),
    banDecision(12, '45.148.10.80', '2026-11-02T09:00:00.000Z', { expired: true }),
    banDecision(13, '45.148.10.80', '2026-11-01T09:00:00.000Z', { expired: true }),
  ]);
  await h.pipeline.runCycle();
  await h.pipeline.runCycle();
  assert.equal(h.source.calls.length, 0);
  assert.deepEqual(h.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued')), []);
  assert.deepEqual(h.notices.filter((n) => n.startsWith('PermaBan — new candidate(s)')), []);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('GenuineNewBan_StillPostsAndAlerts_WhenServerHasNoActiveDecision', async () => {
  // The adoption check only silences bans the server already holds: with nothing live on the server, a new ban
  // episode (flag cleared, no active decision anywhere) must still be posted and announced.
  const h = harness(seeds(), {}, async () => '', new Map());

  await h.pipeline.runCycle();                            // baseline: posted, silent
  assert.equal(h.source.calls.length, 1);

  h.store.removeAutoBan('1.2.3.4');                      // the previous episode is over
  const r2 = await h.pipeline.runCycle();
  assert.equal(h.source.calls.length, 2);
  assert.equal(r2.autoBansIssued, 1);
  assert.ok(h.notices.some((n) => n.startsWith('PermaBan — auto-ban issued')));

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ── coexistence (product decision, 2026-12-21): an EXTERNAL ban — CrowdSec's own scenario, cscli, a third-party
// list — no longer holds a candidate back. PermaBan posts its own ban on top and the foreign decision stays
// listed. Only a ban PermaBan issued itself (recidivist or imported list) keeps an IP out of the candidate pool.
test('ExternalBan_ActiveInStore_StillCandidates_AndGetsItsOwnBan', async () => {
  const h = harness([
    ...seeds('9.9.9.9'),
    banDecision(200, '9.9.9.9', new Date().toISOString(), { country: 'US' }),   // foreign, active
  ]);

  const r = await h.pipeline.runCycle();

  assert.equal(r.autoBansIssued, 1);                       // the foreign ban no longer blocks the rule ban
  assert.deepEqual(h.source.calls[0], { ip: '9.9.9.9', duration: '876000h',
    reason: 'permaban: recidivist (4 bans)', scenario: 'manual/web-ui' });   // the active foreign ban counts as a 4th ban
  // Coexistence is visible both ways: the IP is a candidate, and its foreign decision sits in the Banned view.
  assert.ok(r.candidates.some((c) => c.ip === '9.9.9.9'));
  assert.ok(r.banned.some((b) => b.ip === '9.9.9.9' && b.id === 200));

  // Cycle 2: the app's own decision is listed → PermaBan owns the IP → out of the candidate pool, no second POST.
  h.source.setEvents([
    ...seeds('9.9.9.9'),
    banDecision(200, '9.9.9.9', new Date().toISOString(), { country: 'US' }),
    banDecision(201, '9.9.9.9', new Date().toISOString(), { country: 'US' }),
  ]);
  const r2 = await h.pipeline.runCycle();
  assert.equal(h.source.calls.length, 1);
  assert.ok(!r2.candidates.some((c) => c.ip === '9.9.9.9'));

  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ServerHoldsAForeignBan_PostsTheAppBan_InsteadOfAdopting', async () => {
  // The server-side check distinguishes scenarios: only the app's own scenarios adopt (the capped-listing safety
  // net). A ban someone else created is not PermaBan's to honour — it posts its own on top.
  const h = harness(seeds(), {}, async () => '', new Map([['1.2.3.4', ['crowdsecurity/http-cve-probing']]]));

  const r = await h.pipeline.runCycle();
  assert.equal(h.source.calls.length, 1);                  // posted — not adopted
  assert.equal(r.autoBansIssued, 1);
  assert.ok(h.logs.some((l) => l.includes('AUTO-BANNED 1.2.3.4')));
  assert.ok(!h.logs.some((l) => l.includes('AUTO-BAN ADOPTED')));

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// Discord emoji rule: a ban of 90 days or more is a permaban and carries 🔴; a shorter one — the few-hours/days
// bans that come directly from CrowdSec — carries 🟠. The marker travels with the line, and blocklist bans stay
// out of the webhook entirely (their own rule).
test('BanAlertLines_CarryEmoji_FromTheBanDuration_Red90DaysPlus_OrangeShorter', async () => {
  const short = harness(seeds(), { permanentDuration: '48h' }, async () => '', new Map());
  await short.pipeline.runCycle();                        // baseline: posted, silent
  short.store.removeAutoBan('1.2.3.4');
  await short.pipeline.runCycle();
  const shortIssued = short.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
  assert.equal(shortIssued.length, 1);
  assert.ok(shortIssued[0].includes('🟠 1.2.3.4'), `a 48h ban must carry 🟠: ${shortIssued[0]}`);
  fs.rmSync(short.dir, { recursive: true, force: true });

  const permanent = harness(seeds(), { permanentDuration: '2160h' }, async () => '', new Map());   // exactly 90 days
  await permanent.pipeline.runCycle();
  permanent.store.removeAutoBan('1.2.3.4');
  await permanent.pipeline.runCycle();
  const permIssued = permanent.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
  assert.ok(permIssued[0].includes('🔴 1.2.3.4'), `a 90-day ban is a permaban and must carry 🔴: ${permIssued[0]}`);
  fs.rmSync(permanent.dir, { recursive: true, force: true });
});

// The `progress is not defined` banner in the Web UI: the blocklist "unbans still due" line called a bare
// `progress` identifier inside `syncBlocklist`, where no such binding exists — every cycle that hit the cap
// during the removal pass threw a ReferenceError, killing the cycle and surfacing the raw message in the banner.
test('BlocklistUnbansOverCap_ReportsProgress_WithoutCrashingTheCycle', async () => {
  const URL_A = 'https://example.test/list';
  let fetches = 0;
  const h = harness([], listSettings({ capPerCycle: 1, unbanMinutes: 0 }), async () => {
    fetches++;
    return fetches === 1 ? '9.9.9.1' : '9.9.9.2';        // cycle 1 bans 9.9.9.1; cycle 2: a new IP arrives, 9.9.9.1 is gone
  });

  const r1 = await h.pipeline.runCycle();
  assert.equal(r1.blocklistAdded, 1);

  // The live LAPI now lists cycle 1's ban as a decision under the row's scenario: the scenario-matched removal pass
  // lifts only own-scenario decisions, and the cap-skipped unban needs one live to stay due.
  h.source.setEvents([banDecision(500, '9.9.9.1', new Date().toISOString(), { scenario: 'blocklist/permaban' })]);

  h.store.setListSync(URL_A, '2020-01-01T00:00:00.000Z');
  // Cycle 2: the cap pays for 9.9.9.2's ban; 9.9.9.1's unban is due but no URL has cap left — the "still due"
  // line must go through the pipeline's own seam instead of throwing.
  const r2 = await h.pipeline.runCycle();
  assert.equal(r2.blocklistUnbanned, 0);
  assert.ok(h.store.blockEntry('9.9.9.1'));              // stays tracked; the unban continues next cycle
  assert.ok(h.progress.some((l) => l.includes('still due but over this cycle')));
  assert.ok(h.logs.some((l) => l.includes('still due but over this cycle')));

  // Next cycle finishes it: a fresh cap pays for the unban by the decision id live in the store.
  h.store.setListSync(URL_A, '2020-01-01T00:00:00.000Z');
  const r3 = await h.pipeline.runCycle();
  assert.ok(h.source.calls.some((c) => c.unban === 500));
  assert.equal(h.store.blockEntry('9.9.9.1'), undefined);

  fs.rmSync(h.dir, { recursive: true, force: true });
});

// A source that answers like an incremental-capable one — `{ items, watermarks }` instead of a bare array — and records
// the `since` it was asked with, so a test can assert the pipeline passed the numeric decisions watermark through.
function incrementalSource(watermarks, items = []) {
  const sinceReceived = [];
  return {
    sinceReceived,
    async fetchEvents(since) { sinceReceived.push(since ? { ...since } : null); return { items: items.map((e) => ({ ...e })), watermarks }; },
    async ban() { return { success: true, message: 'Decision added', ids: '1' }; },
    async unban() { return { success: true, message: 'Decision removed', deleted: 1 }; },
    async findActiveBans() { return []; },
  };
}

test('ResyncDue_NoStampOrStaleIntervalIsDue', () => {
  const now = Date.now();
  assert.equal(resyncDue(null, now), true, 'no stamp yet → due (first full pull)');
  assert.equal(resyncDue(new Date(now - 25 * 3600_000).toISOString(), now, 24 * 3600_000), true, '25h old → past the 24h cadence');
  assert.equal(resyncDue(new Date(now - 1 * 3600_000).toISOString(), now, 24 * 3600_000), false, '1h old → within the cadence');
});

test('RunCycle_NoWatermarkFullPull_MarksInvisible_AndStampsSync', async () => {
  const dir = tempDir();
  const store = EventStore.open(dir);
  const s = settings();
  let markCalls = 0;
  const origMark = store.markInvisibleDecisionsExpired.bind(store);
  store.markInvisibleDecisionsExpired = (...a) => { markCalls++; return origMark(...a); };
  const source = incrementalSource({ alerts: null, decisions: 42 });
  const p = new Pipeline({ getSettings: () => s, store, source, log: () => {} });

  await p.runCycle();

  assert.equal(source.sinceReceived[0].decisions, null, 'no watermark held → the source is asked with decisions: null');
  assert.equal(markCalls, 1, 'a full pull runs the liveness sync');
  assert.equal(store.since.decisions, 42, 'the returned max decision id is adopted');
  assert.ok(store.decisionSyncAt(), 'the full-sync stamp is set');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('RunCycle_WatermarkHeldAndNotDue_IsIncremental_NoMark', async () => {
  const dir = tempDir();
  const store = EventStore.open(dir);
  store.since.decisions = 100;
  const s = settings();
  let markCalls = 0;
  const origMark = store.markInvisibleDecisionsExpired.bind(store);
  store.markInvisibleDecisionsExpired = (...a) => { markCalls++; return origMark(...a); };
  const source = incrementalSource({ alerts: null, decisions: 100 });
  const p = new Pipeline({ getSettings: () => s, store, source, log: () => {} });
  store.setDecisionSync(new Date(Date.now() - 3600_000).toISOString());

  await p.runCycle();

  assert.equal(source.sinceReceived[0].decisions, 100, 'the held numeric watermark is passed through');
  assert.equal(markCalls, 0, 'an incremental pull skips the liveness sync');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('RunCycle_FullPullAfterResync_AdvancesWatermarkToNewMaxId', async () => {
  const dir = tempDir();
  const store = EventStore.open(dir);
  store.since.decisions = 50;
  const s = settings();
  const source = incrementalSource({ alerts: null, decisions: 200 });
  const p = new Pipeline({ getSettings: () => s, store, source, log: () => {} });
  store.setDecisionSync(new Date(Date.now() - 48 * 3600_000).toISOString());

  await p.runCycle();

  assert.equal(store.since.decisions, 200, 'the full pull adopts the new max decision id');
  fs.rmSync(dir, { recursive: true, force: true });
});
// Task 5 — external-ban notifications: on incremental (non-full, non-firstRun) cycles each fetched ban decision whose
// scenario is not the app's own gets one Discord line (🟠 short / 🔴 permanent via banEmoji), grouped into a single
// alert past a flood threshold, and a failing webhook is logged but never stops the cycle.
const extBan = (id, ip, scenario, duration, country = '') =>
  ({ source: 'crowdsec', kind: 'decision', id, ip, ts: '2026-12-19T09:00:00.000Z',
     decisionType: 'ban', decisionAction: 'ban', scenario, duration, country });

// A pipeline mid-incremental-sync: watermark held + a fresh full-sync stamp, so `full` is false and the liveness sweep
// is skipped. `notifier` captures every Discord send as {title, body}; `logs` the activity lines.
function incrementalPipeline(items, watermarks, over = {}) {
  const dir = tempDir();
  const store = EventStore.open(dir);
  const s = settings({ initialized: true, autoBanEnabled: false, ...over });
  store.since.decisions = 100;
  const source = incrementalSource(watermarks, items);
  const logs = [], notices = [];
  const p = new Pipeline({ getSettings: () => s, store, source, log: (l) => logs.push(l), blockFetcher: async () => '' });
  store.setDecisionSync(new Date().toISOString());
  p.notifier = (title, body) => notices.push({ title, body });
  return { dir, store, settings: s, pipeline: p, source, logs, notices };
}

test('ExternalBans_IncrementalCycle_OneNotifyPerBan_OwnScenarioExcluded', async () => {
  const h = incrementalPipeline([
    extBan(201, '9.9.9.1', 'crowdsecurity/ssh-bf', '4h', 'FR'),
    extBan(202, '9.9.9.2', 'Permaban/recidivist', '876000h', 'US'),
    extBan(203, '9.9.9.3', 'manual/web-ui', '2160h', 'US'),
    extBan(204, '9.9.9.4', '', '48h', ''),
  ], { alerts: null, decisions: 999 },
  { banScenario: 'Permaban/recidivist', blocklists: [{ url: 'http://x/l.txt', enabled: false, banScenario: 'Permaban/blocklist30d' }] });

  await h.pipeline.runCycle();

  const bans = h.notices.filter((n) => n.title === 'PermaBan — CrowdSec ban');
  assert.equal(bans.length, 3, 'A, C and D are announced; B is the app\'s own scenario');
  assert.equal(bans[0].body, '🟠 9.9.9.1 — crowdsecurity/ssh-bf — 4h — FR');
  assert.equal(bans[1].body, '🔴 9.9.9.3 — manual/web-ui — 90d — US');
  assert.equal(bans[2].body, '🟠 9.9.9.4 — (no scenario) — 2d', 'empty country is omitted, empty scenario is labelled');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ExternalBans_Flood_CollapsesIntoOneStormSummary', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => extBan(300 + i, `9.9.8.${i}`, 'crowdsecurity/ssh-bf', '4h', 'FR'));
  const h = incrementalPipeline(rows, { alerts: null, decisions: 999 });

  await h.pipeline.runCycle();

  const bans = h.notices.filter((n) => n.title === 'PermaBan — CrowdSec ban');
  assert.equal(bans.length, 1, '>20 external bans collapse into one summary, not 25 messages or a chunked list');
  assert.ok(bans[0].body.startsWith('🌩 storm: 25 bans'), `the summary carries the count, got ${bans[0].body}`);
  assert.ok(bans[0].body.includes('9.9.8.0, 9.9.8.1, 9.9.8.2'), 'the first three IPs headline the summary');
  assert.ok(bans[0].body.includes('(+22 more)'), 'the rest is counted, not listed');
  assert.ok(!bans[0].body.includes('9.9.8.24'), 'the full list stays out of the channel');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// A storm of foreign recidivists: n distinct IPs, each three expired bans + 50 events → n candidates, all auto-banned
// in one cycle. Distinct ids per IP so the store does not dedupe the events into one.
const stormSeeds = (n) => Array.from({ length: n }, (_, i) => {
  const ip = `1.2.3.${i + 1}`;
  return [
    alert(1000 + i, ip, 50, 'ssh-bf', '2026-11-05T09:00:00.000Z', 'US'),
    banDecision(2000 + i * 3, ip, '2026-11-03T09:00:00.000Z', { expired: true }),
    banDecision(2001 + i * 3, ip, '2026-11-02T09:00:00.000Z', { expired: true }),
    banDecision(2002 + i * 3, ip, '2026-11-01T09:00:00.000Z', { expired: true }),
  ];
}).flat();

test('AutoBanStorm_CollapsesIntoOneStormSummary', async () => {
  const h = harness(stormSeeds(25), { initialized: true });

  await h.pipeline.runCycle();

  assert.equal(h.source.calls.length, 25, 'all 25 recidivists are banned');
  const issued = h.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
  assert.equal(issued.length, 1, '>20 auto-bans collapse into one summary, not a chunked list');
  assert.ok(issued[0].includes('🌩 storm: 25 bans'), `the summary carries the count, got ${issued[0]}`);
  assert.ok(issued[0].includes('1.2.3.1, 1.2.3.2, 1.2.3.3'), 'the first three IPs headline the summary');
  assert.ok(issued[0].includes('(+22 more)'), 'the rest is counted, not listed');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('AutoBanStorm_AtTheThreshold_KeepsTheNormalAlert', async () => {
  const h = harness(stormSeeds(20), { initialized: true });

  await h.pipeline.runCycle();

  const issued = h.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
  assert.equal(issued.length, 1, '20 bans fit one chunked message');
  assert.ok(!issued[0].includes('🌩'), 'exactly at the threshold is not a storm');
  assert.ok(issued[0].includes('1.2.3.20'), 'the full list of 20 goes out');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('StormThreshold_IsConfigurable', async () => {
  const h = harness(stormSeeds(6), { initialized: true, notifyStormThreshold: 5 });

  await h.pipeline.runCycle();

  const issued = h.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
  assert.equal(issued.length, 1);
  assert.ok(issued[0].includes('🌩 storm: 6 bans'), `a lowered threshold summarizes 6 bans, got ${issued[0]}`);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ExternalBans_WebhookFailure_LogsAndKeepsCycle_WatermarkAdvances', async () => {
  const h = incrementalPipeline([extBan(401, '9.9.7.1', 'crowdsecurity/ssh-bf', '4h', 'FR')], { alerts: null, decisions: 777 });
  h.pipeline.notifier = () => { throw new Error('webhook down'); };

  await h.pipeline.runCycle();

  assert.ok(h.logs.some((l) => l.includes('NOTIFY FAILED PermaBan — CrowdSec ban')), 'the failing webhook is logged');
  assert.equal(h.store.since.decisions, 777, 'the watermark still advances despite the failed notification');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('ExternalBans_FullCycle_SkipsNotifications', async () => {
  // No watermark held → a full pull: the listing is re-read whole, so announcing every stored ban would flood the channel.
  const dir = tempDir();
  const store = EventStore.open(dir);
  const s = settings({ initialized: true, autoBanEnabled: false });
  const source = incrementalSource({ alerts: null, decisions: 555 }, [extBan(501, '9.9.6.1', 'crowdsecurity/ssh-bf', '4h', 'FR')]);
  const p = new Pipeline({ getSettings: () => s, store, source, log: () => {}, blockFetcher: async () => '' });
  const notices = [];
  p.notifier = (title, body) => notices.push({ title, body });

  await p.runCycle();

  assert.equal(notices.filter((n) => n.title === 'PermaBan — CrowdSec ban').length, 0, 'a full pull announces no external bans');
  fs.rmSync(dir, { recursive: true, force: true });
});test('RunCycle_ResyncDue_PassesNullDecisionsWatermark_ForAFullReRead', async () => {
  const dir = tempDir();
  const store = EventStore.open(dir);
  store.since.decisions = 50;                       // a watermark held from an earlier run
  const s = settings();
  const source = incrementalSource({ alerts: null, decisions: 200 });
  const p = new Pipeline({ getSettings: () => s, store, source, log: () => {} });
  store.setDecisionSync(new Date(Date.now() - 48 * 3600_000).toISOString());   // 48h old -> resync due -> full

  await p.runCycle();

  // A resync cycle must re-read the whole decision listing: passing the held watermark would make the liveness
  // sweep below see only the NEW decisions and falsely expire every other recent one (the appendix-A bug).
  assert.equal(source.sinceReceived[0].decisions, null, 'a resync cycle re-reads the full decision listing');
  assert.equal(store.since.decisions, 200, 'the new max id is still adopted');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── webhook dedup (the live Discord flood, second net): the server-side adoption check above silences repeats the
// server still holds, but a degraded LAPI (saturated by another consumer, a capped listing) can answer the per-IP
// check with nothing and let the same IP re-announce every cycle anyway. The notify memo is the second net: one
// webhook alert per (kind, ip) per cooldown window (`notifyDedupHours`, default 6, 0 = off), repeats counted and
// summarized on the next alert that goes out. The memo lives in `state.json`, so a restart resumes it.
const dedupHarness = (over = {}) => harness(seeds(), over, async () => '', new Map());
const issuedNotices = (h) => h.notices.filter((n) => n.startsWith('PermaBan — auto-ban issued'));
const failedNotices = (h) => h.notices.filter((n) => n.startsWith('PermaBan — auto-ban failed'));

test('WebhookDedup_SameIpWithinCooldown_SendsOnce_ThenSummarizesTheRepeats', async () => {
  const h = dedupHarness();
  await h.pipeline.runCycle();                       // baseline: silent
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();                       // episode 1: the alert goes out, the memo is stamped
  assert.equal(issuedNotices(h).length, 1);

  h.store.removeAutoBan('1.2.3.4');
  const r3 = await h.pipeline.runCycle();            // episode 2 inside the window: ban issued, alert swallowed
  assert.equal(r3.autoBansIssued, 1);                // the issuance still counts…
  assert.equal(issuedNotices(h).length, 1, '…but the webhook stays quiet');
  assert.ok(h.logs.some((l) => l.includes('AUTO-BAN ALERT DEDUPED 1.2.3.4')));

  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();                       // episode 3: still inside the window
  assert.equal(issuedNotices(h).length, 1);
  assert.equal(h.store.notifyMemoGet('issued', '1.2.3.4').suppressed, 2);

  // The window expires: the next alert goes out again and summarizes what was swallowed in the meantime.
  h.store.notifyMemoSet('issued', '1.2.3.4', { at: new Date(Date.now() - 7 * 3600000).toISOString(), suppressed: 2 });
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();
  const sent = issuedNotices(h);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes('1.2.3.4'), 'the re-alert names the IP');
  assert.ok(sent[1].includes('2 repeats deduped in the last 6h'), `the re-alert summarizes the swallowed repeats: ${sent[1]}`);
  assert.equal(h.store.notifyMemoGet('issued', '1.2.3.4').suppressed, 0, 'the counter resets after the summary');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('WebhookDedup_HoursZero_DisablesTheMemo', async () => {
  const h = dedupHarness({ notifyDedupHours: 0 });
  await h.pipeline.runCycle();
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();
  assert.equal(issuedNotices(h).length, 2, 'a 0-hour window means every episode announces again');
  assert.equal(h.store.notifyMemoGet('issued', '1.2.3.4'), null, 'an off window never stamps the memo');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('WebhookDedup_MemoSurvivesARestart_AndStillSwallowsTheRepeat', async () => {
  const h = dedupHarness();
  await h.pipeline.runCycle();                       // baseline
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();                       // alert 1 + memo
  h.store.removeAutoBan('1.2.3.4');
  await h.pipeline.runCycle();                       // suppressed by the memo
  assert.equal(issuedNotices(h).length, 1);

  const reopened = EventStore.open(h.dir);           // next launch: the memo comes back from state.json
  const notices2 = [];
  const p2 = new Pipeline({ getSettings: () => h.settings, store: reopened, source: h.source, log: () => {} });
  p2.notifier = (title, body) => notices2.push(`${title}: ${body}`);
  reopened.removeAutoBan('1.2.3.4');                // the server-side view no longer holds it (degraded LAPI): the episode re-enters the pool
  await p2.runCycle();                               // the same episode repeating after the restart
  assert.equal(notices2.filter((n) => n.startsWith('PermaBan — auto-ban issued')).length, 0, 'the restarted launch keeps the memo');
  assert.equal(reopened.notifyMemoGet('issued', '1.2.3.4').suppressed, 2);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('WebhookDedup_FailedBans_AreDedupedPerIpToo', async () => {
  const h = dedupHarness();
  h.source.ban = async () => ({ success: false, message: 'LAPI down' });
  await h.pipeline.runCycle();                       // baseline: silent
  await h.pipeline.runCycle();                       // episode 1: the failure alert goes out
  assert.equal(failedNotices(h).length, 1);
  await h.pipeline.runCycle();                       // episode 2: swallowed
  assert.equal(failedNotices(h).length, 1);
  assert.equal(h.store.notifyMemoGet('failed', '1.2.3.4').suppressed, 1);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ── geo enrichment: candidates with an empty country are resolved from the local DB-IP dataset (core/geo.js)
// before the rules run. The dataset only fills gaps — a country known from an alert is never overwritten — and a
// dataset that cannot be loaded degrades to "no country", where the unknown-country policy (Task 1) still applies.

// Mirrors `harness` but passes the geo seam through (the shared harness stays untouched; this follows the
// direct-construction pattern the watermark tests use). `initialized: true` skips the baseline so verdicts are
// observable in a single cycle.
function geoHarness(initialEvents, geo) {
  const dir = tempDir();
  const store = EventStore.open(dir);
  const s = settings({ initialized: true });
  const logs = [], notices = [];
  const source = mockSource(initialEvents);
  const p = new Pipeline({ getSettings: () => s, store, source, log: (l) => logs.push(l), geo });
  p.notifier = (title, body) => notices.push(`${title}: ${body}`);
  return { dir, store, settings: s, pipeline: p, source, logs, notices };
}

test('GeoEnrichment_ForeignDatasetHit_AutoBansTheCandidate_AndEnsuresOnce', async () => {
  let ensureCalls = 0;
  const geo = { lookup: (ip) => (ip === '1.2.3.4' ? 'US' : ''), ensure: async () => { ensureCalls++; } };
  const h = geoHarness(seeds('1.2.3.4', ''), geo);   // recidivist, no country anywhere

  const r = await h.pipeline.runCycle();

  assert.equal(ensureCalls, 1, 'the dataset is ensured once per cycle');
  assert.equal(r.candidates[0].country, 'US', 'the enriched country flows into the candidate list');
  assert.equal(r.candidates[0].action, 'auto-ban');   // US is not safe-listed → foreign
  assert.equal(h.source.calls.length, 1);
  assert.equal(r.autoBansIssued, 1);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('GeoEnrichment_SafeDatasetHit_SuggestsBelowTheGate', async () => {
  const geo = { lookup: () => 'FR', ensure: async () => {} };   // FR is on the safe list
  const h = geoHarness(seeds('1.2.3.4', ''), geo);

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '1.2.3.4');
  assert.ok(c);
  assert.equal(c.country, 'FR');
  assert.equal(c.action, 'suggest');                       // score 1,650 < the 2,500 gate
  assert.match(c.reason, /safe country \(FR\), score 1,650 < 2,500/);
  assert.equal(h.source.calls.length, 0, 'nothing banned on the server');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('GeoEnrichment_NoGeoOption_UnknownCountryFallsThroughToTheRules', async () => {
  const h = geoHarness(seeds('1.2.3.4', ''));              // no geo seam at all

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '1.2.3.4');
  assert.equal(c.country, '');
  assert.equal(c.action, 'auto-ban', 'unknown country is foreign — the Task 1 default, no geo needed');
  assert.equal(h.source.calls.length, 1);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('GeoEnrichment_KnownCountryIsNeverOverwritten', async () => {
  // The alert carries FR (safe list); the dataset would answer 'US' for the same IP.
  const geo = { lookup: () => 'US', ensure: async () => {} };
  const h = geoHarness(seeds('1.2.3.4', 'FR'), geo);

  const r = await h.pipeline.runCycle();
  const c = r.candidates.find((x) => x.ip === '1.2.3.4');
  assert.equal(c.country, 'FR', 'the dataset only fills gaps — a known country stays');
  assert.equal(c.action, 'suggest');
  assert.match(c.reason, /safe country \(FR\)/);
  assert.equal(h.source.calls.length, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('GeoEnrichment_EnsureRejection_KeepsTheCycleAlive_AndTheUnknownPolicy', async () => {
  const geo = { lookup: () => 'US', ensure: async () => { throw new Error('download failed'); } };
  const h = geoHarness(seeds('1.2.3.4', ''), geo);

  const r = await h.pipeline.runCycle();   // a rejecting ensure must never crash the cycle

  assert.ok(r.connected);
  assert.equal(r.candidates[0].country, '', 'a dataset that could not load is never consulted');
  assert.equal(r.autoBansIssued, 1, 'unknown country → foreign → auto-banned per Task 1');
  assert.equal(h.source.calls.length, 1);
  assert.ok(h.logs.some((l) => l.includes('download failed')), `the rejection is one activity line: ${JSON.stringify(h.logs)}`);
  fs.rmSync(h.dir, { recursive: true, force: true });
});
