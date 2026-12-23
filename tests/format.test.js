// Duration parsing for the Discord ban alert: the emoji must reflect the ban's actual length, so the Go-style
// duration strings the settings accept ("876000h", "2160h", "48h", …) are parsed to hours and compared against
// the 90-day line that separates a permaban (🔴) from a short CrowdSec ban (🟠).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDurationHours, banEmoji, formatDuration, PERMANENT_BAN_HOURS } from '../core/format.js';

test('ParseDurationHours_GoStyleStrings', () => {
  assert.equal(parseDurationHours('876000h'), 876000);
  assert.equal(parseDurationHours('2160h'), 2160);
  assert.equal(parseDurationHours('48h'), 48);
  assert.equal(parseDurationHours('1h30m'), 1.5);
  assert.equal(parseDurationHours('90m'), 1.5);
  assert.equal(parseDurationHours('3600s'), 1);
  assert.equal(parseDurationHours('-5h'), -5);
  assert.equal(parseDurationHours('0'), null);       // bare number, no unit
  assert.equal(parseDurationHours('90d'), null);     // d/y are not accepted (same rule as permanentDuration)
  assert.equal(parseDurationHours('garbage'), null);
  assert.equal(parseDurationHours(''), null);
  assert.equal(parseDurationHours(null), null);
});

test('BanEmoji_RedFor90DaysOrMore_OrangeForShorter', () => {
  assert.equal(PERMANENT_BAN_HOURS, 2160);
  assert.equal(banEmoji('876000h'), '🔴');           // the shipped default: 100 years
  assert.equal(banEmoji('2160h'), '🔴');             // exactly 90 days — "90 jours ou plus"
  assert.equal(banEmoji('2161h'), '🔴');
  assert.equal(banEmoji('2159h'), '🟠');
  assert.equal(banEmoji('48h'), '🟠');
  assert.equal(banEmoji('30m'), '🟠');
  assert.equal(banEmoji('-1'), '🔴');                // CrowdSec spells "forever" with negative numbers
  assert.equal(banEmoji('weird'), '🔴');             // unparseable → the app's permanent flow, err on red
});

test('FormatDuration_TwoUnitsAtTheMagnitudeThatMatters', () => {
  // A day or more → days + hours; a zero hour unit is dropped.
  assert.equal(formatDuration('876000h'), '36500d');      // 100 years
  assert.equal(formatDuration('2160h'), '90d');            // 90 days
  assert.equal(formatDuration('48h'), '2d');
  assert.equal(formatDuration('25h'), '1d 1h');
  // Under a day → hours + minutes; a zero minute unit is dropped, seconds never show.
  assert.equal(formatDuration('4h'), '4h');
  assert.equal(formatDuration('3h59m24s'), '3h 59m');
  assert.equal(formatDuration('1h30m'), '1h 30m');
  // Under an hour → minutes + seconds.
  assert.equal(formatDuration('58m52s'), '58m 52s');
  assert.equal(formatDuration('30m'), '30m');
  assert.equal(formatDuration('45s'), '45s');
  // Edges: zero, negative (an expired ban keeps its sign), unparseable passes through untouched.
  assert.equal(formatDuration('0s'), '0s');
  assert.equal(formatDuration('-4h30m'), '-4h 30m');
  assert.equal(formatDuration('weird'), 'weird');
  assert.equal(formatDuration(''), '');
  assert.equal(formatDuration(null), '');
});
