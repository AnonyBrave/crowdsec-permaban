// Geo country lookup for the DB-IP IP-to-Country-Lite CSV (ip_start,ip_end,country).
// Parses the CSV into two sorted bounds arrays — IPv4 bounds as Number (uint32, exact in a
// double), IPv6 bounds as BigInt — and looks an IP up by binary search. Malformed rows are
// skipped so a dirty dataset degrades to "no country" instead of poisoning the pipeline.

const V4_OCTET = /^\d{1,3}$/;
const V6_GROUP = /^[0-9a-fA-F]{1,4}$/;
const COUNTRY_CODE = /^[A-Za-z]{2}$/;

/// Dotted-quad v4 → uint32 Number; colon v6 (with `::` compression) → BigInt; anything
/// else (empty, malformed, non-string) → null. Input is trimmed; v6 is lower-cased.
export function ipToNumber(ip) {
  if (typeof ip !== 'string') return null;
  const s = ip.trim().toLowerCase();
  if (s === '') return null;
  return s.includes(':') ? ipToBigInt(s) : ipToUint32(s);
}

function ipToUint32(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!V4_OCTET.test(p)) return null;
    const octet = Number(p);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n;
}

function ipToBigInt(s) {
  const segs = s.split('::');
  if (segs.length > 2) return null;                       // more than one `::` is invalid
  const compressed = segs.length === 2;
  const left = segs[0] === '' ? [] : segs[0].split(':');
  const right = !compressed ? [] : (segs[1] === '' ? [] : segs[1].split(':'));
  const total = left.length + right.length;
  if (total > 8 || (!compressed && total !== 8)) return null;
  for (const g of left.concat(right)) if (!V6_GROUP.test(g)) return null;
  let n = 0n;
  for (const g of left) n = (n << 16n) | BigInt(`0x${g}`);
  for (let i = total; i < 8; i++) n <<= 16n;              // zero-fill the middle for `::`
  for (const g of right) n = (n << 16n) | BigInt(`0x${g}`);
  return n;
}

function byStart(a, b) {
  return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
}

/// Parses DB-IP IP-to-Country-Lite CSV text: no header, exactly 3 comma-separated columns.
/// Rows that fail to parse (bad bounds, start > end, non-2-letter country) are skipped.
/// Returns { lookup(ip) → 'XX' | '', count } — count is the number of accepted rows.
export function parseGeoCsv(text) {
  const v4 = [];
  const v6 = [];
  if (typeof text === 'string') {
    for (const line of text.split('\n')) {
      const row = line.trim();
      if (row === '') continue;
      const parts = row.split(',');
      if (parts.length < 3) continue;
      const isV6 = parts[0].includes(':');
      if (parts[1].includes(':') !== isV6) continue;     // both bounds must be the same family
      const start = ipToNumber(parts[0]);
      const end = ipToNumber(parts[1]);
      if (start === null || end === null || start > end) continue;
      const cc = parts[2].trim();
      if (!COUNTRY_CODE.test(cc)) continue;
      (isV6 ? v6 : v4).push({ start, end, cc: cc.toUpperCase() });
    }
  }
  v4.sort(byStart);
  v6.sort(byStart);

  return {
    count: v4.length + v6.length,
    lookup(ip) {
      if (typeof ip !== 'string') return '';
      const isV6 = ip.includes(':');
      const n = ipToNumber(ip);
      if (n === null) return '';
      const arr = isV6 ? v6 : v4;
      let lo = 0;                                        // greatest start ≤ n …
      let hi = arr.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].start <= n) { found = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (found === -1) return '';
      return n <= arr[found].end ? arr[found].cc : '';   // … accepted when n ≤ end
    },
  };
}