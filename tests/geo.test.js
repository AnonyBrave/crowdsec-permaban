// core/geo.js tests: CSV parsing + binary-search lookup for the DB-IP country dataset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ipToNumber, parseGeoCsv } from '../core/geo.js';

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