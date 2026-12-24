// Notification seam: the webhook POST (ntfy-style) that replaces the old tray balloons, and the pipeline gate
// around it — `notificationsEnabled` off means no notification at all, and a failing webhook becomes an activity
// line (`NOTIFY FAILED …`) instead of breaking the cycle.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postNotification, planMessages, detectProvider, maskWebhookUrl, NOTIFY_CHUNK_LINES } from '../core/notify.js';
import { EventStore } from '../core/store.js';
import { Pipeline } from '../core/pipeline.js';

/// A receiver answering 200 on /ok and 404 everywhere else, recording every POST it sees.
function mockWebhook() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, title: req.headers.title, 'content-type': req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(req.url === '/ok' ? 200 : req.url.startsWith('/api/webhooks/') ? 429 : 404, { 'content-type': 'application/json', connection: 'close' });   // /api/webhooks/* answers 429 so rate-limit masking can be tested
      res.end('{}');
    });
  });
  return new Promise((resolve) => srv.listen(0, () => resolve({ close: () => { srv.close(); srv.closeAllConnections?.(); }, hits, url: (p) => `http://127.0.0.1:${srv.address().port}${p}` })));
}

const settings = (over = {}) => ({ notificationsEnabled: true, notifyFormat: 'text', ...over });

function pipelineWith(s, log) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perma-notify-'));
  return new Pipeline({ getSettings: () => s, store: EventStore.open(dir), source: {}, log });
}

test('PostNotification_TextFormatSendsTitleHeaderAndPlainBody', async () => {
  const w = await mockWebhook();
  await postNotification(w.url('/ok'), 'PermaBan — auto-ban issued', '1.2.3.4 — recidivist (3 bans)', 'text');

  assert.equal(w.hits.length, 1);
  const hit = w.hits[0];
  assert.equal(hit.method, 'POST');
  assert.equal(hit.url, '/ok');
  assert.equal(hit.title, 'PermaBan - auto-ban issued');       // HTTP headers are latin-1: the em dash is transliterated
  assert.ok(hit.body.startsWith('PermaBan — auto-ban issued\n'));   // the full text (with the em dash) travels in the body
  assert.equal(hit['content-type'], 'text/plain;charset=UTF-8');   // plain text body, not JSON (node's fetch sets this itself)
  assert.equal(hit.body, 'PermaBan — auto-ban issued\n1.2.3.4 — recidivist (3 bans)');

  w.close();
});

test('PostNotification_JsonFormatSendsTitleAndMessage', async () => {
  const w = await mockWebhook();
  await postNotification(w.url('/ok'), 'PermaBan — new candidate(s)', '4.5.6.7 — recidivist (3 bans)', 'json');

  assert.equal(w.hits[0]['content-type'], 'application/json');
  // JSON carries UTF-8 freely, so the title keeps its em dash; only the header is transliterated.
  assert.deepEqual(JSON.parse(w.hits[0].body), { title: 'PermaBan — new candidate(s)', message: '4.5.6.7 — recidivist (3 bans)' });

  w.close();
});

test('PostNotification_Non2xxAnswersThrow', async () => {
  const w = await mockWebhook();
  await assert.rejects(() => postNotification(w.url('/missing'), 'T', 'B'), /HTTP 404/);
  w.close();
});

test('PostNotification_NoUrlIsANoOp', async () => {
  assert.equal(await postNotification('', 'T', 'B'), null);
  assert.equal(await postNotification('   ', 'T', 'B'), null);
});

test('Pipeline_NotificationsOffSkipsTheNotifier', async () => {
  const seen = [];
  const p = pipelineWith(settings({ notificationsEnabled: false }), (l) => seen.push(l));
  p.notifier = (title, body) => { seen.push(`NOTIFIED ${title}: ${body}`); };

  await p.notify('PermaBan — auto-ban issued', 'x');
  assert.equal(seen.length, 0);

  const q = pipelineWith(settings(), () => {});
  const got = [];
  q.notifier = (title, body) => got.push(`${title}: ${body}`);
  await q.notify('PermaBan — new candidate(s)', 'y');
  assert.deepEqual(got, ['PermaBan — new candidate(s): y']);   // gate on → the notifier runs
});

/// A receiver that answers like Discord: it rejects an unknown non-zero JSON key, a missing/empty `content`,
/// and any request body over its 2000-byte budget — the exact HTTP 400 PermaBan used to send on every auto-ban alert.
function mockDiscord() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      hits.push({ url: req.url, bytes: raw.length, json: (() => { try { return JSON.parse(raw.toString('utf8')); } catch { return null; } })() });
      let status = 204;                                   // Discord answers a successful webhook with 204 + empty body
      const j = hits.at(-1).json;
      if (j && (j.title || j.message)) status = 400;                       // unknown non-zero keys → rejected payload
      if (j && 'content' in j && String(j.content ?? '').length === 0) status = 400;
      if (j && typeof j.content === 'string' && JSON.stringify(j.content).length - 2 > 2000) status = 413;
      // Discord measures the JSON string it parses, so `content` is what has to fit its limit.
      if (j && typeof j.content === 'string' && JSON.stringify(j.content).length - 2 > 2000) status = 413;
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(status === 204 ? '' : '{"code":400}');
    });
  });
  return new Promise((resolve) => srv.listen(0, () => resolve({ close: () => { srv.close(); srv.closeAllConnections?.(); }, hits, url: (p) => `http://127.0.0.1:${srv.address().port}${p}` })));
}

test('PostNotification_DiscordFormatSendsContentPayload', async () => {
  const w = await mockDiscord();
  const sent = await postNotification(w.url('/ok'), 'PermaBan — auto-ban issued', '1.2.3.4 — recidivist (3 bans)', 'discord');

  assert.equal(w.hits.length, 1);
  assert.deepEqual(w.hits[0].json, {
    content: 'PermaBan — auto-ban issued\n1.2.3.4 — recidivist (3 bans)',
    allowed_mentions: { parse: [] },                       // a listed IP must never ping @everyone / @here
  });
  assert.equal(sent.provider, 'discord');
  assert.equal(sent.messages, 1);

  w.close();
});

test('PostNotification_DiscordRejectsTheLegacyTitleMessageBody', async () => {
  const w = await mockDiscord();
  // The old ntfy-shaped body is what Discord answered HTTP 400 for: proof the new format is the one that lands.
  await assert.rejects(() => postNotification(w.url('/ok'), 'PermaBan — auto-ban issued', '1.2.3.4 — recidivist (3 bans)', 'json'), /HTTP 400/);
  assert.deepEqual(w.hits[0].json, { title: 'PermaBan — auto-ban issued', message: '1.2.3.4 — recidivist (3 bans)' });

  w.close();
});

test('PostNotification_DiscordSplitsLongAlertsUnderTwoThousandCharacters', async () => {
  const w = await mockDiscord();
  const lines = Array.from({ length: 600 }, (_, i) => `${(i % 250).toString()}.${1 + (i % 9)}.example — imported list ban (876000h)`);
  const sent = await postNotification(w.url('/ok'), 'PermaBan — auto-ban issued', lines.join('\n'), 'discord');

  assert.ok(sent.messages > 1);
  for (const hit of w.hits) {
    const content = hit.json.content;
    assert.ok(typeof content === 'string' && content.length > 0);
    // Discord measures the JSON string it parses, so `content` is what has to fit its limit.
    assert.ok(JSON.stringify(content).length - 2 <= 2000, `content must fit the Discord limit (${JSON.stringify(content).length - 2})`);
  }
  const rejoined = w.hits.map((h) => h.json.content).join('\n').split('\n');
  assert.equal(rejoined[0], 'PermaBan — auto-ban issued');           // the header opens the first part
  assert.ok(rejoined.length >= lines.length);                     // every ban survives the split

  w.close();
});

test('PlanMessages_PacksLinesInsteadOfFloodingOneMessagePerLine', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `${i}.2.3.4 — recidivist (3 bans) (876000h)`);
  const parts = planMessages('PermaBan — auto-ban issued', lines, 2000);

  assert.ok(parts.length < lines.length);                       // packed, not 300 messages
  for (const p of parts) assert.ok(JSON.stringify(p).length - 2 <= 2000);
  assert.equal(parts[0].startsWith('PermaBan — auto-ban issued\n'), true);   // the title opens the first part only

  const over = planMessages('T', ['x'.repeat(5000)], 100);
  assert.equal(over.length, 2);                                 // the title keeps its own message…
  assert.ok(JSON.stringify(over[1]).length - 2 <= 100);         // …and the over-long line is cut to fit, never dropped
});

test('DetectProvider_SpotADiscordWebhookFromItsUrl', () => {
  assert.equal(detectProvider('https://discord.com/api/webhooks/123/abc'), 'discord');
  assert.equal(detectProvider('https://discordapp.com/api/webhooks/123/abc'), 'discord');
  assert.equal(detectProvider('https://discord.com/permaban'), 'discord?');   // Discord host, not a webhook path
  assert.equal(detectProvider('https://ntfy.sh/my-topic'), 'generic');
});

test('Pipeline_NotifyChunkedKeepsEveryBodyProviderSized', async () => {
  const got = [];
  const p = pipelineWith(settings(), () => {});
  p.notifier = (title, body) => got.push({ title, body });

  await p.notifyChunked('PermaBan — auto-ban issued', ['1.1.1.1 — a', '2.2.2.2 — b']);     // fits one alert
  assert.deepEqual(got.map((g) => g.title), ['PermaBan — auto-ban issued']);

  got.length = 0;
  const many = Array.from({ length: NOTIFY_CHUNK_LINES * 2 + 3 }, (_, i) => `${i}.2.2.2.2 — recidivist (3 bans)`);
  await p.notifyChunked('PermaBan — auto-ban issued', many);
  assert.deepEqual(got.map((g) => g.title), ['PermaBan — auto-ban issued (1/3)', 'PermaBan — auto-ban issued (2/3)', 'PermaBan — auto-ban issued (3/3)']);
  for (const g of got) assert.ok(g.body.split('\n').length <= NOTIFY_CHUNK_LINES);
  assert.equal(got.reduce((n, g) => n + g.body.split('\n').length, 0), many.length);   // nothing lost

  await p.notifyChunked('PermaBan — auto-ban failed', []);                          // empty alert → no notification
  assert.equal(got.length, 3);
});

test('Pipeline_FailingNotifierBecomesAnActivityLineNotACycleCrash', async () => {
  const logs = [];
  const p = pipelineWith(settings(), (l) => logs.push(l));
  p.notifier = () => { throw new Error('webhook http://127.0.0.1:9 answered HTTP 500'); };

  await p.notify('PermaBan — auto-ban issued', 'x');           // resolves, never throws
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^NOTIFY FAILED PermaBan — auto-ban issued: webhook .* HTTP 500$/);
});

test('MaskWebhookUrl_KeepsHostAndIdButMasksTheDiscordToken', () => {
  // The id is public-safe (maskWebhookUrl keeps it); the token is ALWAYS fake here — a real one committed to a
  // public repo is a live credential (the 2026-12-24 security scan caught exactly that in this line).
  const masked = maskWebhookUrl('https://discord.com/api/webhooks/1570559031003848838/FAKE0000000000000000000000000000000000000000000000000000000000000000');
  assert.equal(masked, 'discord.com/api/webhooks/1570559031003848838/…');
  assert.ok(!masked.includes('FAKE00000000'), 'the token must never appear');
});

test('MaskWebhookUrl_PassesThroughOtherUrlsAndHandlesGarbage', () => {
  assert.equal(maskWebhookUrl('https://ntfy.sh/mytopic'), 'ntfy.sh/mytopic');
  assert.equal(maskWebhookUrl('not a url'), '(unparseable webhook url)');
});

test('PostNotification_RateLimitedErrorMasksTheWebhookToken', async () => {
  const w = await mockWebhook();
  const secretUrl = w.url('/api/webhooks/1570559031003848838/SUPERSECRETtoken123');
  const err = await postNotification(secretUrl, 'T', 'B', 'discord').then(() => null, (e) => e);
  assert.ok(err instanceof Error, 'a 429 must throw');
  assert.match(err.message, /HTTP 429/);
  assert.ok(!err.message.includes('SUPERSECRETtoken123'), 'the token must not leak into the activity line');
  assert.ok(err.message.includes('1570559031003848838'), 'the webhook id stays for diagnosis');
  w.close();
});
