// core/geo.js tests: CSV parsing + binary-search lookup for the DB-IP country dataset,
// plus the GeoCountry download/cache wrapper (every fetch offline through an injected fetcher).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { GeoCountry, ipToNumber, parseGeoCsv } from '../core/geo.js';

const CSV = [
  '1.0.0.0,1.0.0.255,US',
  '8.8.8.0,8.8.8.255,us',                 // lowercase code normalises to US
  '2001:db8::,2001:db8::ffff,FR',
  'not,an,ip',                            // malformed: skipped
  '9.9.9.9,8.8.8.8,DE',                   // start > end: skipped
  '172.16.0.0,172.31.255.255,ZZZ',        // 3-letter code: skipped
].join('\n');

test('Geo_ParseGeoCsv_CountsAcceptedRows', () => {
  assert.equal(parseGeoCsv(CSV).count, 3);
});

test('Geo_Lookup_V4BoundaryHitsAndMisses', () => {
  const { lookup } = parseGeoCsv(CSV);
  assert.equal(lookup('1.0.0.0'), 'US');    // first bound, inclusive
  assert.equal(lookup('1.0.0.255'), 'US');  // last bound, inclusive
  assert.equal(lookup('8.8.8.100'), 'US');  // middle of a range, lowercase code normalised
  assert.equal(lookup('1.0.1.0'), '');      // between ranges
});

test('Geo_Lookup_IPv6CompressionAndBounds', () => {
  const { lookup } = parseGeoCsv(CSV);
  assert.equal(lookup('2001:db8::'), 'FR');       // compressed start bound
  assert.equal(lookup('2001:db8::1'), 'FR');
  assert.equal(lookup('2001:db8::ffff'), 'FR');   // compressed end bound
  assert.equal(lookup('2001:db9::1'), '');         // adjacent but outside the range
});

test('Geo_Lookup_InvalidInputReturnsEmpty', () => {
  const { lookup } = parseGeoCsv(CSV);
  for (const bad of ['', 'abc', null, undefined, '1.2.3.4.5']) assert.equal(lookup(bad), '');
});

test('Geo_ParseGeoCsv_EmptyText', () => {
  const geo = parseGeoCsv('');
  assert.equal(geo.count, 0);
  assert.equal(geo.lookup('1.0.0.0'), '');
});

test('Geo_ParseGeoCsv_SkipsMalformedIPv6Row (exactly one :: allowed)', () => {
  const geo = parseGeoCsv('2001:db8::::1,2001:db9::,DE\n1.0.0.0,1.0.0.255,US');
  assert.equal(geo.count, 1);
});

test('Geo_IpToNumber_Types', () => {
  const v4 = ipToNumber('8.8.8.8');
  assert.equal(typeof v4, 'number');
  assert.ok(Number.isFinite(v4));
  assert.equal(v4, (8 << 24) + (8 << 16) + (8 << 8) + 8);
  const v6 = ipToNumber('2001:db8::1');
  assert.equal(typeof v6, 'bigint');
  assert.equal(ipToNumber('nope'), null);
  assert.equal(ipToNumber(''), null);
  assert.equal(ipToNumber(null), null);
});

// --- GeoCountry: download, cache, staleness — every test stays offline through an injected fetcher.

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'perma-geo-'));
const monthOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const NOW = new Date();
const CUR = monthOf(NOW);
const PREV = monthOf(new Date(NOW.getFullYear(), NOW.getMonth() - 1, 1));
const cacheFile = (dir, ym) => path.join(dir, 'geo', `dbip-country-lite-${ym}.csv.gz`);
const downloadUrl = (ym) => `https://download.db-ip.com/free/dbip-country-lite-${ym}.csv.gz`;

/// Fake fetcher recording every URL it is called with; `respond(url, callNo)` decides the outcome.
/// A successful answer mimics the fetch Response shape the real `fetch` gives (ok + arrayBuffer).
function recordingFetcher(respond) {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    return respond(url, calls.length);
  };
  return { calls, fetcher };
}
const gzipResponse = () => {
  const gz = zlib.gzipSync(CSV);
  return { ok: true, arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) };
};
const noNetwork = () => Promise.reject(new Error('no network in tests'));

test('Geo_Ensure_DownloadsCurrentMonthIntoCache', async () => {
  const dir = tempDir();
  const { calls, fetcher } = recordingFetcher(() => gzipResponse());
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();
  assert.equal(geo.lookup('8.8.8.8'), 'US');
  assert.ok(fs.existsSync(cacheFile(dir, CUR)), 'current-month cache file written under <dir>/geo/');
  assert.deepEqual(calls, [downloadUrl(CUR)], 'exactly one fetch, for the current month');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_CurrentMonthCacheSkipsFetch', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'geo'), { recursive: true });
  fs.writeFileSync(cacheFile(dir, CUR), zlib.gzipSync(CSV));
  const { calls, fetcher } = recordingFetcher(noNetwork);   // any fetch would fail the test
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();
  assert.equal(calls.length, 0, 'a fresh cache is never re-downloaded');
  assert.equal(geo.lookup('8.8.8.100'), 'US');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_StaleCacheTriggersCurrentMonthDownload', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'geo'), { recursive: true });
  fs.writeFileSync(cacheFile(dir, PREV), zlib.gzipSync(CSV));
  const { calls, fetcher } = recordingFetcher(() => gzipResponse());
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();
  assert.deepEqual(calls, [downloadUrl(CUR)], 'stale month → fetch the current one');
  assert.equal(geo.lookup('1.0.0.1'), 'US');
  assert.ok(fs.existsSync(cacheFile(dir, CUR)), 'the fresh month is cached');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_CurrentMonthFetchFailureFallsBackToPreviousMonth', async () => {
  const dir = tempDir();
  const { calls, fetcher } = recordingFetcher((url, n) => (n === 1 ? noNetwork() : gzipResponse()));
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();
  assert.deepEqual(calls, [downloadUrl(CUR), downloadUrl(PREV)], 'current month first, then the fallback');
  assert.equal(geo.lookup('8.8.8.8'), 'US');
  assert.ok(fs.existsSync(cacheFile(dir, PREV)), 'the fallback month is cached too');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_AllFetchesFailWithoutCache_ResolvesWithEmptyLookup', async () => {
  const dir = tempDir();
  const { calls, fetcher } = recordingFetcher(noNetwork);
  const geo = new GeoCountry(dir, fetcher);
  assert.equal(geo.lookup('8.8.8.8'), '', 'before ensure() there is no index — lookup degrades to ""');
  await geo.ensure();                                        // must resolve, never reject
  assert.equal(calls.length, 2, 'both the current and the previous month were tried');
  assert.equal(geo.lookup('8.8.8.8'), '');
  assert.equal(geo.lookup('2001:db8::1'), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_CorruptCurrentMonthCacheIsNotTrusted', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'geo'), { recursive: true });
  fs.writeFileSync(cacheFile(dir, CUR), Buffer.from('this is garbage, not gzip'));
  const { fetcher } = recordingFetcher(noNetwork);
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();                                        // corrupt file + no network: must still resolve
  assert.equal(geo.lookup('8.8.8.8'), '', 'a corrupt cache file is never parsed as country data');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_MemoisesConcurrentCalls', async () => {
  const dir = tempDir();
  const { calls, fetcher } = recordingFetcher(() => gzipResponse());
  const geo = new GeoCountry(dir, fetcher);
  await Promise.all([geo.ensure(), geo.ensure(), geo.ensure()]);
  assert.equal(calls.length, 1, 'concurrent ensure() calls share one download');
  assert.equal(geo.lookup('8.8.8.8'), 'US');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_FailedLoadIsRetriedNextCall_SuccessStaysMemoised', async () => {
  const dir = tempDir();
  let online = false;
  const calls = [];
  const geo = new GeoCountry(dir, async (url) => {
    calls.push(url);
    return online ? gzipResponse() : noNetwork();
  });
  await geo.ensure();                                        // offline: both months fail
  assert.equal(calls.length, 2, 'current + previous month were tried');
  assert.equal(geo.lookup('8.8.8.8'), '');
  online = true;
  await geo.ensure();                                        // a failed load must not be memoised
  assert.equal(calls.length, 3, 'the next ensure() retries the download');
  assert.equal(geo.lookup('8.8.8.8'), 'US');
  await geo.ensure();
  assert.equal(calls.length, 3, 'a successful load stays memoised for the process lifetime');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Geo_Ensure_ValidGzipOfGarbageIsNotTrustedNorCachedNorMemoised', async () => {
  const dir = tempDir();
  // HTTP 200 with a valid gzip body that is NOT the dataset (e.g. an error page):
  // parseGeoCsv accepts it but yields count 0 — that must never count as a success.
  const garbage = zlib.gzipSync(Buffer.from('<html>error page</html>'));
  const { calls, fetcher } = recordingFetcher(() => ({
    ok: true,
    arrayBuffer: async () => garbage.buffer.slice(garbage.byteOffset, garbage.byteOffset + garbage.byteLength),
  }));
  const geo = new GeoCountry(dir, fetcher);
  await geo.ensure();                                        // resolves — garbage never throws into the pipeline
  assert.equal(geo.lookup('8.8.8.8'), '', 'a count-0 parse is "no dataset", not a trusted success');
  assert.ok(!fs.existsSync(cacheFile(dir, CUR)), 'the garbage download is NOT written to the cache file');
  await geo.ensure();                                        // a count-0 load must not be memoised
  assert.ok(calls.length >= 3, 'the next ensure() retries the download (same semantics as a failed load)');
  fs.rmSync(dir, { recursive: true, force: true });
});
