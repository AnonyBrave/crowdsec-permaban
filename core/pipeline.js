// The poll engine, mirroring src/PermaBan.App/Services/PipelineService.cs:
// fetch → upsert → retention → liveness sync → score → rules → auto-ban → notify → reconcile → snapshot.
import { scoreProfiles } from './scoring.js';
import { evaluate, describeCandidate, Action } from './rules.js';
import { SourceAuthException, SourceException } from './source.js';
import { fetchBlocklist, parseBlocklist } from './blocklist.js';
import { cleanBlockList } from './settings.js';
import { NOTIFY_CHUNK_LINES } from './notify.js';
import { banEmoji, formatDuration } from './format.js';

const DASHBOARD_DAYS = 14;
const DASHBOARD_TOP = 5;
// Row cap for the Banned grid inside one cycle snapshot (see `runCycle`): newest-first, so the visible page of a
// deployment with hundreds of thousands of bans costs the same as a small one.
const SNAPSHOT_BANNED_ROWS = 2000;

const FULL_SYNC_HOURS = 24;

// Blocklist bans go out in chunks of this many IPs per POST: the prod probe (2026-02) measured ~20 ms/decision
// inside a batch of 30 vs ~50-75 ms per single-IP POST, so batching keeps a cap-sized drain at a few seconds;
// 100 also keeps a failed chunk's retry small.
const LIST_BAN_BATCH = 100;

/// The incremental decision pull is cheap, but the Web UI's expiry/unban bookkeeping can drift between full reads, so
/// the whole listing is re-paged on a cadence: `resyncDue` is true when there is no stamp yet (first run, or a store
/// that predates this schedule) or the last full sync is at least `intervalMs` old. Pure and exported so the cadence
/// is testable without a clock.
export function resyncDue(lastFullIso, now, intervalMs = FULL_SYNC_HOURS * 3600000) {
  if (!lastFullIso) return true;
  const t = Date.parse(lastFullIso);
  if (!Number.isFinite(t)) return true;
  return now - t >= intervalMs;
}

export class Pipeline {
  /// getSettings: () => settings (live), store, source (ISource+IBanExecutor), log; `blockFetcher(url)` is the list-download seam
  /// (`fetchBlocklist` in production, a fixture in tests) so every blocklist flow stays offline. `geo` is the optional
  /// country-enrichment seam (GeoCountry from core/geo.js): when present, empty-country candidates are resolved from
  /// the local dataset before the rules run.
  constructor({ getSettings, store, source, log, blockFetcher = fetchBlocklist, geo = null }) {
    this.getSettings = getSettings;
    this.store = store;
    this.source = source;
    this.log = log ?? (() => {});
    this.blockFetcher = blockFetcher;
    this.geo = geo;
    this.notifier = () => {};
    this.running = false;
    this.timer = null;
    this.busy = null;   // one cycle at a time, like the C# SemaphoreSlim(1,1)
    // Deferred blocklist IPs (url → Set): what a fetched snapshot could not ban within capPerCycle. Drained at cap
    // every cycle — not only on refresh — so a big list absorbs in hours instead of weeks. Memory-only by design:
    // a restart re-populates it at the next refresh (≤ refreshMinutes), and persisting 100k IPs into state.json
    // every cycle would cost more than the wait.
    this.pendingListBans = new Map();
    // History watermark per stream: `alerts` only ever needs rows created after the newest alert we already hold
    // (older alerts are final — their events_count cannot grow outside the lookback window), while `decisions` is always
    // re-read in full because a ban row changes when it expires. Restored from `state.json` on load, so a restart resumes
    // incrementally. A source that still returns a plain array (test fixtures, an older ISource) simply ignores the argument
    // and keeps working.
    this.since = { alerts: null, decisions: null };
    if (store?.since) Object.assign(this.since, store.since);
    // Progress seam: the first cycle of a fresh deployment pages through ~130 API requests before any number exists, so
    // `runCycle` reports page counts while fetching and per-IP work while banning. `onProgress` is optional (tests stay silent);
    // the server forwards each call to its activity log *and* pushes it as an SSE `progress` frame, which is what lets a
    // browser watch the first cycle instead of staring at "starting…" for minutes.
    this.onProgress = null;
  }

  setSource(source) { this.source = source; }

  progress(line) {
    this.log(line);
    if (this.onProgress) this.onProgress(line);
  }

  /// Multiple imported lists — run right after the liveness sync (so `activeDecisions()` is current). Each enabled row
  /// downloads on its own schedule (`refreshMinutes`; a URL never fetched is due immediately), permanent-bans every IP it
  /// claims with the app's duration/prefix/scenario, and counts in the lifetime counter. A ban already on the server that no
  /// list issued stays untouched: this step owns only what it issued, so leaving the lists never unbans a foreign decision.
  /// Union rule for removals — an entry loses its source with each refreshing list that misses it; a global absence window opens
  /// **only** when every refreshing list has stopped claiming the IP (`sources` empty), and once open, the longest configured
  /// `unbanMinutes` among the lists currently downloading wins: a conservative list never lets a fast one unban an IP it still owns.
  /// A failed fetch only logs — tracked state, bans, counters and every URL's schedule stamp survive untouched, because nothing
  /// here may unban anything on a bad HTTP day. `capPerCycle` bounds each URL's own cycle load (bans + unbans), so a big list lands
  /// over several cycles instead of flooding the Web UI with thousands of POSTs at once. Presence bookkeeping is free: an IP that a
  /// refreshed listing owns always joins its source set; cap only gates network bans/unbans.
  async syncBlocklist(s, result) {
    const configs = [];
    for (const raw of s.blocklists ?? []) {
      const cfg = cleanBlockList(raw);   // floors + trim: exactly the canonical row the Settings tab saves
      if (cfg.url && cfg.enabled) configs.push(cfg);
    }

    result.blocklistAdded = 0;
    result.blocklistUnbanned = 0;
    result.blocklistTracked = this.store.blocklistSnapshot().tracked;
    result.blocklists = [];              // per-list detail for the Blocklists tab: schedule stamp, fetch status, added/unbanned counts

    if (configs.length === 0) { result.blocklistSkip = 'disabled'; return { added: [], unbanned: [] }; }

    const fetched = [];
    let successCount = 0;
    let anyFetchFailed = false;

    // 1) Fetch pass: each URL's schedule lives per row in `state.json`; a restart resumes every stamp, a URL never recorded is due.
    for (const cfg of configs) {
      const url = cfg.url;
      const refreshMs = Math.max(1, cfg.refreshMinutes) * 60_000;
      const lastAt = this.store.listSyncAt(url);
      const detail = { url, enabled: true, syncAt: lastAt ?? null, added: 0, unbanned: 0, skip: null,
        snapshotSize: this.store.listSizeAt(url) ?? null };   // the last successful fetch's parsed count — not-due and fetch-failed rows keep it
      result.blocklists.push(detail);

      const last = Number.isFinite(Date.parse(lastAt ?? '')) ? Date.parse(lastAt) : null;
      if (last !== null && Date.now() - last < refreshMs) { detail.skip = 'not due'; continue; }

      let text;
      try { text = await this.blockFetcher(url); }
      catch (e) { anyFetchFailed = true; detail.skip = 'fetch failed'; this.log(`Blocklist fetch failed (${url}): ${e.message} — tracked state and bans kept.`); continue; }

      successCount++;
      const nowIso = new Date().toISOString();
      const ips = parseBlocklist(text);
      this.store.setListSync(url, nowIso);   // schedule stamp only for a real fetch
      this.store.setListSize(url, ips.size);   // stamp the parsed size alongside the schedule stamp (parseBlocklist returns a Set)
      detail.snapshotSize = ips.size;
      detail.syncAt = nowIso;
      fetched.push({ cfg, url, ips, remaining: Math.max(1, cfg.capPerCycle), detail });
    }

    const addedAll = [];
    const unbannedAll = [];

    // Work list = the lists fetched this cycle PLUS drain entries for the still-pending IPs of earlier snapshots.
    // A "not due" list still owes its deferred remainder: the snapshot is authoritative until the next fetch, so the
    // remainder drains at capPerCycle every cycle instead of waiting for the next download (the prod pain: a 100k
    // list at 500 bans/60 min took weeks; this takes hours). Pending is memory-only by design — a restart
    // re-populates it at the next refresh.
    const work = [...fetched];
    const fetchedUrls = new Set(fetched.map((f) => f.url));
    for (const [url, pending] of this.pendingListBans) {
      if (fetchedUrls.has(url) || pending.size === 0) continue;   // fetched this cycle (the new snapshot replaces it), or nothing owed
      const cfg = configs.find((c) => c.url === url);
      if (!cfg) { this.pendingListBans.delete(url); continue; }   // row removed/disabled — orphaned snapshot
      work.push({ cfg, url, ips: pending, remaining: Math.max(1, cfg.capPerCycle), detail: result.blocklists.find((d) => d.url === url), deferred: new Set() });
    }

    // Live ban decisions grouped per IP, newest first. One activeDecisions() pass feeds both consumers: the work loop
    // only asks `has` (an IP's OWN live ban skips a re-ban), while the removal pass reads the array to scenario-match
    // its unban — a plain ip→decision map is order-dependent and cannot identify ownership (Behavior 5).
    const byIp = (work.length > 0 || successCount > 0) ? new Map() : null;
    if (byIp) for (const d of this.store.activeDecisions()) {
      const list = byIp.get(d.ip);
      if (list) list.push(d); else byIp.set(d.ip, [d]);
    }

    for (const f of work) {
      // Classify every IP of the snapshot against the current state, then ban the eligible ones in chunks. The cap is
      // enforced at classification time (eligible never exceeds what is left of `remaining`); a failed chunk goes back
      // to the pending set and retries next cycle — nothing is recorded for a ban that is not on the server.
      const eligible = [];
      const deferred = new Set();
      for (const ip of f.ips) {
        const orig = this.store.blockEntry(ip);
        if (!orig) {
          if (eligible.length >= f.remaining) { deferred.add(ip); continue; }   // cap spent this cycle: source bookkeeping stays free on re-appearance
          if (this.store.isAutoBanned(ip)) { this.store.recordBlockBan(ip, f.url); continue; }   // app-banned (rules): adopt into the list's ownership, no POST — above the decision check so a live decision never hides it
          eligible.push({ ip, rebanned: false });                              // impose the list's permanent ban — a foreign decision is no reason to skip
        } else {
          const wasAbsent = !!orig.removedAt;                // a global window closed by this refreshed listing
          this.store.recordBlockBan(ip, f.url);              // presence bookkeeping: join the source set / close the window (free)
          if (!wasAbsent || (byIp.has(ip) && this.store.isAutoBanned(ip))) continue;   // normal present entry, or its own ban is already live — a foreign decision never skips the re-ban
          if (eligible.length >= f.remaining) { deferred.add(ip); continue; }
          eligible.push({ ip, rebanned: true });
        }
      }
      if (eligible.length === 0) { f.deferred = deferred; continue; }
      const reason = `${s.banReasonPrefix}: imported blocklist`;
      const scenario = f.cfg.banScenario ?? s.banScenario;
      for (let i = 0; i < eligible.length; i += LIST_BAN_BATCH) {
        const chunk = eligible.slice(i, i + LIST_BAN_BATCH);
        const r = await this.source.banBatch(chunk.map((e) => e.ip), s.permanentDuration, reason, scenario);
        if (!r.success) {
          this.log(`BLOCKLIST BAN FAILED (${chunk.length} ip): ${r.message} — the chunk stays pending and retries next cycle.`);
          for (const e of chunk) deferred.add(e.ip);
          continue;
        }
        for (const e of chunk) {
          this.store.recordAutoBan(e.ip, null, '', 0, reason);   // lifetime counter + "by app" flag, same as every app ban
          this.store.recordBlockBan(e.ip, f.url);
          addedAll.push(e.ip); f.remaining--; f.detail.added++;
          this.log(`BLOCKLIST-BANNED ${e.ip} — ${e.rebanned ? 'back on the imported list' : 'imported list'} (${f.url})`);
        }
      }
      f.deferred = deferred;
    }

    // A fresh snapshot replaces the pending set (authoritative); the deferred remainder becomes the next cycle's debt.
    for (const f of work) {
      if (f.deferred.size > 0) this.pendingListBans.set(f.url, f.deferred);
      else this.pendingListBans.delete(f.url);
    }

    if (successCount > 0) {
      // 2) Removal pass over every tracked entry, after bans so re-adds have closed their windows. For each refreshing list that misses the IP, its source ends; a global window opens only when no refreshing list claims it any more (`sources` empty), and the unban fires once the **longest** configured grace among this cycle's downloads has run out. A source with an open window from earlier cycles stays eligible: every refreshing list confirms the absence in its real listing, so the unban runs under whichever of those URLs still has cap left.
      const tracked = [...this.store.blockTracked()];
      const unbanMsMax = Math.max(0, ...fetched.map((f) => f.cfg.unbanMinutes)) * 60_000;   // union rule: longest wins
      let unbansSkipped = 0;   // cap exhausted this cycle: those IPs stay tracked and the next cycle finishes them
      // Scenario-matched unban (Behavior 5): the lifecycle may lift only a decision this app issued under a configured
      // blocklist scenario. Foreign or rule-scenario decisions are never touched (2026-12-21 coexistence promise).
      const ownScenarios = new Set(configs.map((c) => c.banScenario ?? s.banScenario));

      for (const e of tracked) {
        const relevant = fetched.filter((f) => !f.ips.has(e.ip));   // refreshing lists that all confirm this IP is missing
        for (const f of relevant) this.store.removeBlockSource(e.ip, f.url);   // bookkeeping: take back the URL's source; free, no cap consumed

        const entry = this.store.blockEntry(e.ip);
        if (!entry || !entry.removedAt) continue;             // a refreshing list owns it → window closed / never stamped
        if (Date.parse(entry.removedAt) + unbanMsMax > Date.now()) continue;   // the longest grace among the downloading lists is open

        // The newest decision under one of the app's own blocklist scenarios — the only id this pass may lift.
        const own = (byIp.get(e.ip) ?? []).find((d) => ownScenarios.has(d.scenario));
        if (!own) {                                           // nothing of ours is live (foreign-only or no decision): the lifecycle is done —
          this.store.completeBlockUnban(e.ip);               // pure bookkeeping, no POST, no cap spent
          continue;
        }
        const f = relevant.find((x) => x.remaining > 0);      // one of these URLs' cap pays for this unban, counted against that list
        if (!f) { unbansSkipped++; continue; }                // no URL has room left: ownership stays with its (closed/kept) sources
        const r = await this.source.unban(own.id);
        if (r.success) {
          this.store.completeBlockUnban(e.ip);
          unbannedAll.push(e.ip); f.remaining--; f.detail.unbanned++;
          this.log(`BLOCKLIST-UNBANNED ${e.ip} — missing from every refreshing list (${f.url})`);
        } else this.log(`BLOCKLIST UNBAN FAILED ${e.ip}: ${r.message}`);
      }

      if (unbansSkipped > 0)
        this.progress(`Blocklist unbans: ${unbansSkipped} IP(s) still due but over this cycle's cap — they stay tracked and continue next cycle.`);
    }

    // Ownership count for the progress UI: one pass over the tracked entries (a 140k list must stay cheap),
    // counting how many each URL still claims. An entry whose sources no longer include the URL is gone
    // from its count by construction — absence bookkeeping strips the source.
    const ownedBy = new Map();
    for (const e of this.store.blockTracked())
      for (const u of e.sources) ownedBy.set(u, (ownedBy.get(u) ?? 0) + 1);
    for (const d of result.blocklists) d.owned = ownedBy.get(d.url) ?? 0;

    // Per-list ETA for the progress UI — additive fields old builds ignore: `pending` = snapshot IPs this app does not
    // own yet, `etaSeconds` = pending / capPerCycle rounded up, in poll seconds. Both null while the size is unknown
    // (never fetched successfully); 0 when nothing is pending — the client formats, never computes, so no
    // NaN/negative/infinite can render (owned > size clamps to 0; a missing/zero cap floors at 1).
    const pollMs = Math.max(5, s.pollIntervalSeconds ?? 60) * 1000;
    for (const d of result.blocklists) {
      const cfg = configs.find((c) => c.url === d.url);   // every detail is built from a config row
      d.pending = d.snapshotSize === null ? null : Math.max(0, d.snapshotSize - (d.owned ?? 0));
      d.etaSeconds = d.pending === null ? null : d.pending === 0 ? 0 : Math.ceil(d.pending / Math.max(1, cfg.capPerCycle)) * (pollMs / 1000);
    }

    result.blocklistAdded = addedAll.length;
    result.blocklistUnbanned = unbannedAll.length;
    result.blocklistTracked = this.store.blocklistSnapshot().tracked;   // after bans/removals, what the lists own now
    result.blocklistSkip = successCount > 0 ? null : (anyFetchFailed ? 'fetch failed' : 'not due');
    return { added: addedAll, unbanned: unbannedAll };
  }

  start() {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      let connected = true;
      try {
        await this.pollOnce();
      } catch (e) {
        connected = false;
        this.emit({ at: new Date().toISOString(), error: e.message });
        // The SSE frame only reaches browsers open right now; the activity line is what docker logs and the UI
        // timeline keep, so a cycle that keeps failing is visible instead of silently retrying forever.
        this.log(`CYCLE FAILED: ${e.message}`);
      }
      if (!this.running) return;
      const s = this.getSettings();
      const backoff = Math.max(5, s.pollIntervalSeconds ?? 60);   // error → retry sooner (same idea as the C# loop)
      this.timer = setTimeout(tick, connected ? backoff * 1000 : 30_000);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /// Notification seam: the injectable `notifier(title, body)` (webhook POST in the server, a plain function
  /// in tests). Gated by `notificationsEnabled`, and a failing webhook is reported as an activity line
  /// (`NOTIFY FAILED …`) instead of breaking the cycle.
  async notify(title, body) {
    const s = this.getSettings();
    if (s.notificationsEnabled === false) return;   // balloons never existed here: off means no notification at all
    try {
      await this.notifier(title, body);
    } catch (e) {
      this.log(`NOTIFY FAILED ${title}: ${e.message}`);
    }
  }

  /// Multi-line alerts go out in provider-sized chunks instead of one unbounded body: Discord answers HTTP 400 over
  /// 2000 characters, ntfy caps bodies too, and a big list import used to swallow all of its bans in one message.
  /// The chunk header carries `(part/total)` only when the alert really is split.
  async notifyChunked(title, lines, size = NOTIFY_CHUNK_LINES) {
    const rows = Array.from(lines ?? []);
    if (rows.length === 0) return;
    if (rows.length <= size) { await this.notify(title, rows.join('\n')); return; }
    const total = Math.ceil(rows.length / size);
    for (let i = 0, part = 1; i < rows.length; i += size, part++) {
      await this.notify(`${title} (${part}/${total})`, rows.slice(i, i + size).join('\n'));
    }
  }

  /// Storm summary threshold (`notifyStormThreshold`, default 20, floor 1 — 0 would summarize even one line):
  /// a stream with MORE than this many lines in one cycle collapses into a single alert instead of fanning out.
  stormThreshold() {
    const raw = Number(this.getSettings().notifyStormThreshold);
    return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 20;
  }

  /// The storm alert: count + first IPs + pointer to the app. The full list stays in the activity log and the
  /// tabs — a 177-ban cycle used to fan out into chunks of 30 back-to-back and trip Discord's rate limit.
  async notifyStorm(title, count, ips) {
    const top = ips.slice(0, 3);
    const rest = count - top.length;
    await this.notify(title, `🌩 storm: ${count} bans this cycle — top: ${top.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''} — full details in the PermaBan tab`);
  }

  /// Webhook dedup gate: one alert per (kind, ip) per cooldown window (`notifyDedupHours`, default 6, 0 = off).
  /// The memo lives in the store, so a restart resumes it. `send` says whether the line may go out now;
  /// `suppressed` counts the repeats the memo swallowed since the last alert that went out (summarized on this
  /// one); `at` is the memo's stamp, kept when a repeat is counted. An off window (0) never reads nor stamps.
  notifyGate(kind, ip) {
    const raw = Number(this.getSettings().notifyDedupHours);
    const hours = Number.isFinite(raw) ? Math.max(0, raw) : 6;
    if (hours <= 0) return { send: true, suppressed: 0, hours: 0, at: null };
    const entry = this.store.notifyMemoGet(kind, ip);
    const suppressed = entry?.suppressed ?? 0;
    const fresh = entry != null && Date.now() - Date.parse(entry.at) < hours * 3600000;
    return { send: !fresh, suppressed, hours, at: entry?.at ?? null };
  }

  async pollOnce() {
    if (this.busy) return this.busy;         // manual refresh while a cycle runs → join it, never two at once
    this.busy = this.runCycle();
    try { return await this.busy; } finally { this.busy = null; }
  }

  async runCycle() {
    const s = this.getSettings();
    const startedAt = Date.now();   // reported in the cycle's closing activity line (see the end of this method)
    const result = { at: new Date().toISOString(), eventsFetched: 0, newEvents: 0, totalEvents: 0, autoBansIssued: 0 };

    // 1) Fetch + persist. The source is told what we already hold: alerts resume after the newest one, and decisions
    // ride an incremental pull that stops at the max decision ID held, re-reading the whole listing only on a cadence
    // (first run, or once the last full sync is older than FULL_SYNC_HOURS). A failed pull leaves `since` untouched, so
    // history is never advanced past data we lost. `progress` feeds the seam declared in the constructor: page counts
    // while downloading, per-IP work while banning, so a long first cycle stays visibly alive instead of silent for minutes.
    const full = !Number.isFinite(this.since.decisions) || resyncDue(this.store?.decisionSyncAt?.(), Date.now());
    const progress = (line) => this.progress(line);
    let events = [];
    // Scenarios this app issues bans under — its own recidivist scenario plus every configured list's. Two uses:
    // the alert-ingest filter below drops the app's own manual alerts re-served by the window, and the pre-POST
    // check tells "the server already holds OUR ban" (adopt) from "someone else's ban" (post on top, coexist).
    const ownScenarios = new Set([s.banScenario, ...(s.blocklists ?? []).map((b) => b?.banScenario)].filter(Boolean));
    try {
      // Withhold the decisions watermark on a full/resync cycle: the source must re-read the whole listing, or the
      // liveness sweep below would see only the new rows and falsely expire every other recent decision.
      const pulled = await this.source.fetchEvents({ alerts: this.since.alerts, decisions: full ? null : this.since.decisions }, progress);
      if (!Array.isArray(pulled) && pulled?.watermarks) {   // incremental-capable source: remember what it covered
        const wa = pulled.watermarks.alerts;
        if (typeof wa === 'string' && Number.isFinite(Date.parse(wa))) this.since.alerts = wa;
        const wd = pulled.watermarks.decisions;
        if (Number.isFinite(wd)) this.since.decisions = wd;   // the decisions watermark is a numeric max ID now
      }
      if (this.store?.since) Object.assign(this.store.since, this.since);   // persisted with the cycle's state.json write
      events = Array.isArray(pulled) ? pulled : (pulled?.items ?? []);
      result.eventsFetched = events.length;
      // PermaBan's own manual alerts are pure noise coming back in: every ban this app issues (recidivist or
      // imported-list) lands in LAPI as an alert, and the window re-serves it — prod measured 364 k of 606 k stored
      // rows as blocklist re-ingestions of bans the app itself created (2026-12-23). The ban state lives in the
      // decisions and the store's own records, never in these alerts, so they are dropped before the upsert.
      // DECISIONS are deliberately NOT filtered: the recidivist count, the Banned view and reconcile read them.
      const ownAlertCount = events.filter((e) => e.kind === 'alert' && ownScenarios.has(e.scenario ?? '')).length;
      result.droppedOwnAlerts = ownAlertCount;
      if (ownAlertCount > 0) events = events.filter((e) => !(e.kind === 'alert' && ownScenarios.has(e.scenario ?? '')));
      result.newEvents = this.store.upsertEvents(events);
    } catch (e) {
      if (e instanceof SourceException || e instanceof SourceAuthException) {   // source-side failure → report, retry sooner
        result.error = e.message;
        result.connected = false;
        this.emit(result);
        return result;
      }
      throw e;
    }

    if (full && this.store?.setDecisionSync) this.store.setDecisionSync(new Date().toISOString());
    this.store.purgeOlderThan(new Date(Date.now() - Math.max(1, s.historyRetentionDays) * 86400000));
    result.totalEvents = this.store.totalEvents();

    // 1.5) Liveness sync: decisions deleted on the server vanish from the live listing, so mark them expired locally.
    // The id set is built from every decision row this cycle fetched — the decision stream is always re-read in full (see
    // core/source.js), so nothing that could have gone missing is skipped — and `lookbackStart` restricts the comparison
    // to the same window the Web UI reports. Keeps the Banned view accurate after an unban.
    let marked = 0;
    if (full) {
      const liveDecisionIds = events.filter((e) => e.kind === 'decision').map((e) => Number(e.id));
      const lookbackStart = new Date(Date.now() - Math.max(1, s.webUiLookbackHours ?? 168) * 3600000);
      marked = this.store.markInvisibleDecisionsExpired(liveDecisionIds, lookbackStart);
      if (marked > 0) this.log(`Marked ${marked} decision(s) expired (no longer listed by the Web UI).`);
    }

    // 1.6) Imported blocklist — after the liveness sync so `activeDecisions()` is current for unban-by-id lookups,
    // before scoring so list-banned IPs leave the candidate pool as PermaBan's own (`permaBanOwns` below).
    const bl = await this.syncBlocklist(s, result);

    // List bans are deliberately **not** part of the webhook alert: an imported list re-bans up to `capPerCycle` IPs
    // every cycle, so those POSTs would bury the rule auto-bans a human actually reads. They stay in the activity log
    // (one line per ban) and in the Blocklists tab counters. Only candidates the rules banned on their own are announced.
    const autoBannedNow = new Set();
    for (const ip of bl.added) autoBannedNow.add(ip);   // protect from reconcile in the same cycle, like rule bans

    // 2) Score. A ban PermaBan issued itself — a recidivist ban or an imported-list ban — keeps the IP out of the
    // candidate pool while it is live: PermaBan already owns it, and a second POST would only duplicate the
    // decision. An EXTERNAL ban (CrowdSec itself, cscli, a third-party list) no longer does: the rules ban the IP
    // on top and the two decisions coexist (product decision, 2026-12-21).
    const profiles = scoreProfiles(this.store.aggregates(), s.scoring);
    const byIp = new Map(profiles.map((p) => [p.ip, p]));
    const autoBannedByStore = this.store.autoBannedIps();
    const permaBanOwns = new Set(autoBannedByStore);
    for (const b of this.store.blockTracked()) permaBanOwns.add(b.ip);

    const candidates = profiles
      .filter((p) => p.isCandidate && !(permaBanOwns.has(p.ip) && p.currentlyBanned))
      .sort((a, b) => b.score - a.score
        || (String(b.lastSeen ?? b.firstSeen ?? '')).localeCompare(String(a.lastSeen ?? a.firstSeen ?? '')));

    // 2.5) Geo enrichment: fill the empty country of every candidate from the local DB-IP dataset before the rules
    // run, so the rules see a resolved country instead of "unknown". Only gaps are filled — a country already known
    // from an alert is never overwritten. A dataset that cannot be loaded only logs one line: the candidates keep
    // their country and the unknown-country policy still applies.
    if (this.geo && candidates.some((c) => !c.country)) {
      try {
        await this.geo.ensure();
        for (const c of candidates) {
          if (!c.country) {
            const cc = this.geo.lookup(c.ip);
            if (cc) c.country = cc;
          }
        }
      } catch (e) {
        this.log(`Geo dataset unavailable: ${e.message} — candidates keep their country.`);
      }
    }

    const firstRun = !s.initialized;
    const notified = new Set(this.store.notifiedIps());
    const newlyNotified = [];
    const failureMessages = [];
    const autoBanMessages = [];   // rule auto-bans only — imported-list bans never join the webhook alert
    const autoBanIps = [];        // same order as the messages — the storm summary headlines the first few
    let issuedCount = 0;          // rule bans issued this cycle, webhook suppression or not

    // 3) Apply rules.
    for (const c of candidates) {
      const decision = evaluate(c, s);

      if (decision.action === Action.AutoBan && !autoBannedByStore.has(c.ip)) {
        // The store's decision view is incomplete (the listing is capped), so ask the server before posting — but
        // only its OWN scenarios adopt: a repeat of this app's ban is deduped server-side, and re-announcing it
        // would flood the channel. A ban someone ELSE created (CrowdSec, cscli, a third-party list) is not
        // PermaBan's to honour: the app posts its own decision on top and the two coexist. A source without the
        // check (test fixtures, older builds) answers "unknown" (null) and keeps the old flow.
        const serverRows = typeof this.source.findActiveBans === 'function'
          ? await this.source.findActiveBans(c.ip)
          : null;
        const holdsOwnBan = Array.isArray(serverRows)
          && serverRows.some((d) => ownScenarios.has(String(d?.scenario ?? '').trim()));
        if (holdsOwnBan) {
          this.store.recordAutoBan(c.ip, null, c.country, c.score, decision.reason);
          autoBannedNow.add(c.ip);
          this.log(`AUTO-BAN ADOPTED ${c.ip} — the server already holds this app's active decision (${decision.reason}); no POST issued, no alert sent.`);
        } else {
          const reason = `${s.banReasonPrefix}: ${decision.reason}`;
          progress(`Auto-banning candidate ${c.ip} — ${decision.reason}`);
          const ban = await this.source.ban(c.ip, s.permanentDuration, reason, s.banScenario);

          if (ban.success) {
            this.store.recordAutoBan(c.ip, null, c.country, c.score, decision.reason);
            autoBannedNow.add(c.ip);
            issuedCount++;
            // The webhook memo is the second net against the live flood: the adoption check above silences repeats
            // the server still holds, but a degraded LAPI can answer it with nothing and let the same IP
            // re-announce every cycle. Inside the cooldown window the issuance counts, the alert waits.
            // The baseline cycle never consults nor stamps the memo: its notifications are suppressed wholesale,
            // so stamping there would swallow the FIRST real alert of the next episode.
            const gate = firstRun ? { send: true, suppressed: 0, hours: 0, at: null } : this.notifyGate('issued', c.ip);
            if (gate.send) {
              // The Discord marker: 🔴 permanent ban (90 days+), 🟠 shorter CrowdSec ban.
              const note = gate.suppressed > 0 ? ` — ${gate.suppressed} repeats deduped in the last ${gate.hours}h` : '';
              autoBanMessages.push(`${banEmoji(s.permanentDuration)} ${c.ip} — ${decision.reason} (${formatDuration(s.permanentDuration)})${note}`);
              autoBanIps.push(c.ip);
              if (gate.hours > 0) this.store.notifyMemoSet('issued', c.ip, { at: new Date().toISOString(), suppressed: 0 });
            } else {
              this.store.notifyMemoSet('issued', c.ip, { at: gate.at, suppressed: gate.suppressed + 1 });
              this.log(`AUTO-BAN ALERT DEDUPED ${c.ip} — last alert less than ${gate.hours}h ago (${gate.suppressed + 1} repeat(s) swallowed).`);
            }
            this.log(`AUTO-BANNED ${c.ip} — ${decision.reason}`);
          } else {
            const gate = firstRun ? { send: true, suppressed: 0, hours: 0, at: null } : this.notifyGate('failed', c.ip);
            if (gate.send) {
              failureMessages.push(`${c.ip}: ${ban.message}`);
              if (gate.hours > 0) this.store.notifyMemoSet('failed', c.ip, { at: new Date().toISOString(), suppressed: 0 });
            } else {
              this.store.notifyMemoSet('failed', c.ip, { at: gate.at, suppressed: gate.suppressed + 1 });
              this.log(`AUTO-BAN ALERT DEDUPED ${c.ip} (failed) — last alert less than ${gate.hours}h ago (${gate.suppressed + 1} repeat(s) swallowed).`);
            }
            this.log(`AUTO-BAN FAILED ${c.ip}: ${ban.message}`);
          }
        }
      }

      if (!firstRun && decision.action !== Action.None && !notified.has(c.ip)) {
        newlyNotified.push(c);
        notified.add(c.ip);
      }
    }

    // 4) Notifications.
    if (firstRun) {
      this.store.markNotified(candidates.map((c) => c.ip));
      s.initialized = true;
      this.log(`Baseline established: ${candidates.length} existing candidate(s) recorded (no notifications).`);
    } else {
      if (newlyNotified.length > 0) this.store.markNotified(newlyNotified.map((c) => c.ip));

      if (autoBanMessages.length > 0) {
        if (autoBanMessages.length > this.stormThreshold())
          await this.notifyStorm('PermaBan — auto-ban issued', autoBanMessages.length, autoBanIps);
        else
          await this.notifyChunked('PermaBan — auto-ban issued', autoBanMessages);
      }

      if (failureMessages.length > 0)
        await this.notifyChunked('PermaBan — auto-ban failed', failureMessages);

      const suggestionsOnly = newlyNotified.filter((c) => !autoBannedNow.has(c.ip));
      if (suggestionsOnly.length > 0) {
        const top = suggestionsOnly.slice(0, 3).map((c) => c.ip).join(', ');
        const text = suggestionsOnly.length === 1
          ? `${top} — ${describeCandidate(suggestionsOnly[0])} — open PermaBan to review`
          : `${suggestionsOnly.length} new candidate(s): ${top}` +
            (suggestionsOnly.length > 3 ? ` (+${suggestionsOnly.length - 3} more)` : '') +
            ' — open PermaBan to review';
        await this.notify('PermaBan — new candidate(s)', text);
      }

      // External bans: decisions CrowdSec (or a human) created that PermaBan did not issue — the app's own
      // scenarios are excluded. Announced on incremental cycles only: a full resync re-reads everything, and
      // announcing every stored ban would bury the channel. Expired rows never announce — a delta pull delivers
      // bans that lapsed since the last one, and a lapse is not a new ban. One message per ban up to the storm
      // threshold, one summary alert past it. The notify seam already logs a failing webhook, so a dead
      // notifier never stalls a cycle.
      if (!full) {
        const external = events.filter((e) => e.kind === 'decision' && e.decisionType === 'ban'
          && (e.decisionAction ?? '') !== 'unban' && !e.expired && !ownScenarios.has(e.scenario ?? ''));
        if (external.length > 0) {
          const lines = external.map((d) => `${banEmoji(d.duration)} ${d.ip} — ${d.scenario || '(no scenario)'} — ${formatDuration(d.duration) || '?'}${d.country ? ` — ${d.country}` : ''}`);
          for (const d of external) this.log(`EXTERNAL BAN ${d.ip} — ${d.scenario || '(no scenario)'} (${formatDuration(d.duration) || '?'})`);
          const title = 'PermaBan — CrowdSec ban';
          if (lines.length === 1) await this.notify(title, lines[0]);
          else if (lines.length > this.stormThreshold())
            await this.notifyStorm(title, lines.length, external.map((d) => d.ip));
          else
            for (const l of lines) await this.notify(title, l);
        }
      }
    }

    // 5) Reconcile: an app-banned IP whose decision no longer exists was unbanned externally. The active-decision set
    // is built once here and reused by the Banned view below — with hundreds of thousands of stored events, one scan
    // per cycle instead of three matters more than it looks.
    const activeDecisions = this.store.activeDecisions();
    const activeIps = new Set(activeDecisions.map((d) => d.ip));
    for (const ip of [...this.store.autoBannedIps()]) {
      if (!activeIps.has(ip) && !autoBannedNow.has(ip)) {
        this.store.removeAutoBan(ip);
        this.log(`Auto-ban state cleared for ${ip} (no active decision — unbanned externally).`);
      }
    }

    // 6) Build the UI snapshot. Candidates carry their rule verdict, same reason string as the C# app.
    result.candidates = candidates.map((c) => {
      const d = evaluate(c, s);
      return {
        ip: c.ip, country: c.country, score: c.score, eventCount: c.eventCount, scenarioCount: c.scenarioCount,
        banCount: c.banCount, firstSeen: c.firstSeen, lastSeen: c.lastSeen,
        action: d.action, reason: d.reason, isRecidivist: c.isRecidivist, isAggressive: c.isAggressive,
        autoBannedByApp: autoBannedByStore.has(c.ip) || autoBannedNow.has(c.ip),
      };
    });

    // The Banned view joins each active decision with the IP's profile (events, bans, score). Country is best-known:
    // the profile country (from alerts) wins, the decision country is the fallback. Reuses the reconcile scan above.
    const bannedAll = activeDecisions.map((d) => {
      const p = byIp.get(d.ip);
      return {
        id: d.id, ip: d.ip, scenario: d.scenario, country: (p?.country ? p.country : d.country),
        createdAt: d.createdAt, expiresAt: d.expiresAt, origin: d.origin, autoBannedByApp: d.autoBannedByApp,
        events: p?.eventCount ?? 0, bans: p?.banCount ?? 0, score: p?.score ?? 0,
      };
    });

    // Snapshot size is a real cost now that the deployment holds hundreds of thousands of bans: one cycle's JSON is
    // rebuilt, pushed to every SSE client and parsed by the browser each poll. The grid needs only the freshest rows
    // (`app.js` renders `c.banned`, never a server-side window), so the newest page is enough — the exact total stays
    // available in `bannedTotal`. Newest-first is already the order `activeDecisions()` returns, so this is a plain
    // truncation. A deployment that wants the whole list downloadable keeps it: `/export/banned.csv` answers from
    // `store.activeDecisions()`, not from this array.
    result.bannedTotal = bannedAll.length;
    // Unique IPs of the *whole* ban set, not of the delivered page — the banner quotes it next to `bannedTotal`, and
    // counting only `result.banned` would quietly understate a deployment with thousands of bans.
    const bannedIps = new Set(bannedAll.map((b) => b.ip));
    result.uniqueBannedIps = bannedIps.size;
    result.banned = bannedAll.slice(0, SNAPSHOT_BANNED_ROWS);

    // Dashboard: recidivism over the currently-banned IPs, plus the top series.
    result.dashboard = {
      bannedIps: bannedIps.size,
      recidivistBannedIps: [...bannedIps].filter((ip) => (byIp.get(ip)?.banCount ?? 0) >= 2).length,
      dailyEvents: this.store.dailyEventCounts(DASHBOARD_DAYS, new Date(result.at)),
      topScenarios: this.store.topScenarios(DASHBOARD_TOP),
      topCountries: this.store.topCountries(DASHBOARD_TOP),
    };

    // Rule auto-bans only: the list bans this cycle issued are counted separately and stay out of the webhook alert.
    result.autoBansIssued = issuedCount;   // the dedup memo never hides an issuance: the counter counts bans, not webhook lines
    // The dashboard card needs both: what this cycle issued, and the lifetime count persisted in `state.json` — a page
    // opened after an idle stretch must show the bans it has been issuing for weeks, not 0.
    result.autoBansTotal = this.store.autoBansTotal();
    result.connected = true;

    if (result.newEvents > 0 || result.droppedOwnAlerts > 0)
      this.log(`Sync: ${result.eventsFetched} fetched (${result.newEvents} new${result.droppedOwnAlerts > 0 ? `, ${result.droppedOwnAlerts} own-alerts dropped` : ''}), ${result.totalEvents} stored.`);

    // The cycle's own timing belongs in the activity log too: it tells a watching user whether the next poll is seconds
    // or minutes away, and makes a slow first import obvious instead of silent.
    progress(`Cycle finished in ${((Date.now() - startedAt) / 1000).toFixed(1)} s.`);

    const persisted = this.store.persist();   // one write pass per cycle, never in the middle of scoring
    result.storeWarning = this.store.warning ?? null;

    this.emit(result);
    return result;
  }

  emit(result) {
    if (this.onCycle) this.onCycle(result);
  }
}
