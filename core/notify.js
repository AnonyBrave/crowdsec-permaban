// Notifications as webhook POSTs — the web edition has no tray balloons, so auto-ban / candidate alerts go to
// `notifyWebhookUrl`. One entry point covers every provider shape:
//   • ntfy (default `text`/`json`)  → body = plain text or `{title,message}`, alert carried by the `Title:` header;
//   • Discord (`format: "discord"`) → body = `{"content": …}` per part, because Discord rejects `@everyone`/`@here`,
//     a non-zero unknown JSON key (that is why the old `{"title","message"}` body answered HTTP 400), an empty
//     `content`, and any payload over its size budget.
// Zero dependencies: global fetch. Failures are thrown to the caller, which logs them as an activity line.

const PROVIDERS = { text: 'text', json: 'json', discord: 'discord' };
export const PROVIDER_IDS = Object.keys(PROVIDERS);

/// Discord's payload budget: a webhook `content` of at most 2000 characters. A long notification is therefore split
/// into parts, each a separate `{content}` POST that fits on its own.
const DISCORD_LIMIT = 2000;

/// Line cap for one notification body. Callers hand over their messages as arrays (`autoBanMessages`,
/// `failureMessages`) precisely so this can be lowered per provider: a chunk of 30 lines stays well under
/// Discord's budget, and ntfy never receives an unbounded body either.
export const NOTIFY_CHUNK_LINES = 30;

const discordPayload = (content) => ({
  content: content.length > 0 ? content : ' ',   // Discord rejects an empty `content`
  allowed_mentions: { parse: [] },               // a listed IP or word must never ping @everyone / @here
});

/// Space left for `content` once the payload envelope is written. Measured with `'a'`, which JSON leaves untouched —
/// `'x'` would be the wrong yardstick because it escapes to `\u0078`, six characters per codepoint. Filling an
/// ASCII-only string costs the same in characters and bytes, so one search yields both numbers; what varies with
/// real content is measured by `fits` instead.
const DISCORD_BODY_BUDGET = (() => {
  let lo = 0, hi = DISCORD_LIMIT - JSON.stringify(discordPayload('')).length;   // the envelope is fixed cost
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (JSON.stringify(discordPayload('a'.repeat(mid))).length <= DISCORD_LIMIT) lo = mid; else hi = mid - 1;
  }
  return { chars: lo, bytes: lo };
})();

const wireChars = (s) => JSON.stringify(s).length - 2;   // characters as Discord sees them (`\n` counts twice)
const wireBytes = (s) => Buffer.byteLength(s, 'utf8');   // bytes actually crossing the socket

/// A part has to fit the budget on both measures: escaping (`\n` → `\\n`) grows the character count, and a multi-byte
/// character (the em dash in every title: 1 character, 3 bytes) grows the byte count. Checking only one of them is
/// what lets an em-dash body slip past the limit and back into an HTTP 400.
function fits(text, budget) {
  const room = typeof budget === 'number' ? { chars: budget, bytes: budget } : budget;   // callers may pass a plain cap
  return wireChars(text) <= room.chars && wireBytes(text) <= room.bytes;
}

/// Largest prefix of an over-long line that still fits, leaving room for the `…` marker (1 character, 3 bytes).
function cutToFit(line, budget) {
  const room = typeof budget === 'number' ? { chars: budget, bytes: budget } : budget;
  let lo = 0, hi = line.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fits(line.slice(0, mid) + '…', room)) lo = mid; else hi = mid - 1;
  }
  return line.slice(0, lo) + '…';
}

export function detectProvider(url) {
  const host = String(url ?? '').trim().toLowerCase();
  if (/discordapp\.com|discord\.com/.test(host)) {
    return /\/api\/webhooks\//.test(host) ? 'discord' : 'discord?';   // looks Discord-ish but is not a webhook path
  }
  return 'generic';
}

export function describeTarget(url, format = 'text') {
  const target = String(url ?? '').trim();
  if (!target) return 'no webhook configured (activity log only)';
  const host = new URL(target).hostname || target;
  const provider = PROVIDERS[format] ? format : 'text';
  if (provider === 'discord') return `${host} — Discord: {content} payloads, split to fit ${DISCORD_LIMIT} characters`;
  return `${host} — ${provider === 'json' ? 'JSON {title,message}' : 'plain text + Title header'}`;
}

/// One notification → the exact list of texts to deliver. Consecutive lines are packed into as few messages as
/// fit, instead of one message per line: a 600-line list import costs a handful of posts, not six hundred. The
/// title line opens the first part; later parts continue the same alert (the pipeline labels them `(part/total)`).
/// `budget` is either the Discord envelope's remaining space or a plain cap from a test/caller.
export function planMessages(title, lines, budget = DISCORD_BODY_BUDGET) {
  const text = Array.isArray(lines) ? lines.join('\n') : String(lines ?? '');
  return packLines(`${title}\n${text}`, budget);
}

function packLines(text, budget) {
  const chunks = [];
  let current = '';
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    let line = raw;
    if (!fits(line, budget)) line = cutToFit(line, budget);   // one over-long line is cut to fit, never dropped
    if (current.length === 0) { current = line; continue; }
    if (fits(`${current}\n${line}`, budget)) { current += `\n${line}`; continue; }
    chunks.push(current);
    current = line;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function postNotification(url, title, body, format = 'text', timeoutMs = 10_000) {
  const target = String(url ?? '').trim();
  if (!target) return null;                       // no webhook configured → nothing to do

  const provider = PROVIDERS[format] ?? 'text';
  if (provider === 'discord') return await deliverDiscord(target, title, body, timeoutMs);

  const json = provider === 'json';
  const payload = json ? JSON.stringify({ title, message: body }) : `${title}\n${body}`;   // the title line stays in the body
  return await postText(target, payload, json, asciiHeader(title), timeoutMs);
}

/// Discord-shaped delivery: each part is a separate `{content}` POST.
async function deliverDiscord(target, title, body, timeoutMs) {
  const parts = planMessages(title, body, DISCORD_BODY_BUDGET);
  let last = null;
  for (const content of parts) last = await postJson(target, discordPayload(content), timeoutMs);
  return { status: last?.status ?? 200, provider: 'discord', messages: parts.length };
}

async function postJson(target, payload, timeoutMs) {
  const resp = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Discord answers a successful webhook with 204 and an empty body; any other non-ok status is a real rejection.
  if (!resp.ok) throw new Error(`webhook ${maskWebhookUrl(target)} answered HTTP ${resp.status}`);
  return { status: resp.status };
}

async function postText(target, payload, json, headerTitle, timeoutMs) {
  const resp = await fetch(target, {
    method: 'POST',
    headers: { ...(json ? { 'content-type': 'application/json' } : {}), title: headerTitle },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`webhook ${maskWebhookUrl(target)} answered HTTP ${resp.status}`);
  return { status: resp.status };
}

/// HTTP header values are latin-1 only, so the em dash in `PermaBan — auto-ban issued` has to be transliterated;
/// the full text always travels in the body, which is what ntfy shows. Discord bodies need no such treatment.
const asciiHeader = (s) => String(s ?? '')
  .replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
  .replace(/[^\x20-\x7E]/g, '');

/// The webhook URL carries its token in the path — a bare `webhook <url> answered HTTP …` in the activity log hands
/// anyone on the LAN a working credential (the activity array is served unauthenticated by /api/state). Error messages
/// therefore quote the host and the webhook id, never the token: `discord.com/api/webhooks/<id>/…` keeps the line
/// diagnosable — which webhook, which failure — without the secret. The full URL stays in the Settings UI.
export function maskWebhookUrl(url) {
  try {
    const u = new URL(String(url ?? '').trim());
    const segments = u.pathname.split('/').filter(Boolean);
    // Discord-shaped: /api/webhooks/<id>/<token> — the id identifies the webhook, the token is the secret.
    if (segments.length >= 4 && segments[0] === 'api' && segments[1] === 'webhooks') {
      segments[3] = '…';
      return `${u.host}/${segments.join('/')}`;
    }
    return `${u.host}${u.pathname}`;
  } catch {
    return '(unparseable webhook url)';
  }
}
