// Number formatting that matches C#'s "N0" (en-US grouping, no decimals), so reason strings read identically.
export const n0 = (x) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(x);

// ── Discord ban-alert emoji ─────────────────────────────────────────────────────────────────────────────────
// The rule: a ban of 90 days or more is a permaban (🔴); a shorter one — the few-hours/days bans that come
// directly from CrowdSec — is 🟠. Durations are the Go-style strings the settings accept ("876000h", "2160h",
// "48h", "1h30m"); no d/y units, by the same rule as `permanentDuration`.
const DURATION_UNITS_H = { ns: 1 / 3.6e12, us: 1 / 3.6e9, 'µs': 1 / 3.6e9, ms: 1 / 3.6e6, s: 1 / 3600, m: 1 / 60, h: 1 };
export const PERMANENT_BAN_HOURS = 90 * 24;   // 2160 h = 90 days

/// Go-style duration → total hours. Null when it cannot be parsed (bare numbers, d/y units, junk).
export function parseDurationHours(dur) {
  const text = String(dur ?? '').trim();
  const head = text.match(/^(-?)(\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/);
  if (!head) return null;
  let hours = 0;
  for (const t of text.slice(head[1] ? 1 : 0).matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g))
    hours += Number(t[1]) * DURATION_UNITS_H[t[2]];
  return head[1] ? -hours : hours;
}

/// Milliseconds → Go duration string ("25h3m12s", always all three units). CrowdSec's LAPI `since` filter accepts
/// Go durations only — an ISO stamp answers 500 — so every window the client sends is spelled this way.
export function goDurationFromMs(ms) {
  const total = Math.floor(Number(ms) / 1000);
  if (!Number.isFinite(total) || total <= 0) return '0h0m0s';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h${m}m${s}s`;
}

/// 🔴 for a permanent ban (90 days or more), 🟠 for a shorter one. An unparseable or negative duration counts as
/// permanent: every app auto-ban carries `permanentDuration`, and CrowdSec spells "forever" with negatives.
export function banEmoji(duration) {
  const hours = parseDurationHours(duration);
  return hours === null || hours < 0 || hours >= PERMANENT_BAN_HOURS ? '🔴' : '🟠';
}

// ── Human-readable duration ─────────────────────────────────────────────────────────────────────────────────
// Go's Duration.String() ("3h59m24s", "876000h") is exact but reads like a regex, and a 90-day ban spelled
// "2160h" makes the reader do the division. For display we collapse to two units at the magnitude that matters:
// days+hours for a day or more, hours+minutes under a day, minutes+seconds under an hour. A zero trailing unit
// is dropped ("90d", not "90d 0h"); an expired (negative) duration keeps its sign; unparseable input passes
// through untouched so a strange server string is never silently blanked.
const DURATION_UNITS_S = { ns: 1e-9, us: 1e-6, 'µs': 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };

/// Go-style duration → total seconds. Null when it cannot be parsed (same grammar as `parseDurationHours`).
export function parseDurationSeconds(dur) {
  const text = String(dur ?? '').trim();
  const head = text.match(/^(-?)(\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/);
  if (!head) return null;
  let seconds = 0;
  for (const t of text.slice(head[1] ? 1 : 0).matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g))
    seconds += Number(t[1]) * DURATION_UNITS_S[t[2]];
  return head[1] ? -seconds : seconds;
}

/// Go duration → the most readable two-unit spelling: "2160h" → "90d", "3h59m24s" → "3h 59m", "58m52s" → "58m 52s".
export function formatDuration(dur) {
  const total = parseDurationSeconds(dur);
  if (total === null) return String(dur ?? '');
  const sign = total < 0 ? '-' : '';
  let rest = Math.round(Math.abs(total));
  const d = Math.floor(rest / 86400); rest -= d * 86400;
  const h = Math.floor(rest / 3600); rest -= h * 3600;
  const m = Math.floor(rest / 60);
  const s = rest - m * 60;
  let out;
  if (d > 0) out = h > 0 ? `${d}d ${h}h` : `${d}d`;
  else if (h > 0) out = m > 0 ? `${h}h ${m}m` : `${h}h`;
  else if (m > 0) out = s > 0 ? `${m}m ${s}s` : `${m}m`;
  else out = `${s}s`;
  return sign + out;
}
