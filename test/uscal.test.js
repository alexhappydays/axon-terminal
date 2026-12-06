// US market calendar (engine/market/uscal.js) against the published NYSE schedules.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../engine/market/uscal');

test('NYSE 2025 and 2026 holidays match the published lists', () => {
  assert.deepEqual(Object.keys(C.holidays(2025)).sort(), ['2025-01-01', '2025-01-09', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25']);
  assert.deepEqual(Object.keys(C.holidays(2026)).sort(), ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25']);
  // 2022: New Year on Saturday is not observed; Christmas on Sunday -> Monday 26th.
  const h22 = C.holidays(2022);
  assert.equal(h22['2021-12-31'], undefined);
  assert.equal(h22['2022-12-26'], 'Christmas Day');
  assert.equal(h22['2022-06-20'], 'Juneteenth');
  assert.equal(Object.values(C.holidays(2021)).includes('Juneteenth'), false, 'Juneteenth starts in 2022');
});

test('early closes: Jul 3, the day after Thanksgiving, Christmas Eve (only on ordinary weekdays)', () => {
  assert.equal(C.session('2025-07-03').early, 'Day before Independence Day');
  assert.equal(C.session('2025-11-28').early, 'Day after Thanksgiving');
  assert.equal(C.session('2025-12-24').early, 'Christmas Eve');
  assert.equal(C.session('2026-07-02').early, null, '2026: Jul 4 is a Saturday, observed Fri Jul 3; no early close on Jul 2');
  assert.equal(C.session('2026-07-03').open, false);
  const s = C.session('2025-11-28');
  assert.equal(new Date(s.closeMs).toISOString(), '2025-11-28T18:00:00.000Z', '13:00 New York in winter');
});

test('session times follow daylight saving', () => {
  assert.equal(new Date(C.session('2026-07-14').openMs).toISOString(), '2026-07-14T13:30:00.000Z');
  assert.equal(new Date(C.session('2026-01-14').openMs).toISOString(), '2026-01-14T14:30:00.000Z');
  assert.equal(new Date(C.session('2026-03-09').openMs).toISOString(), '2026-03-09T13:30:00.000Z', 'Monday after the March switch');
  assert.equal(new Date(C.session('2026-11-02').openMs).toISOString(), '2026-11-02T14:30:00.000Z', 'Monday after the November switch');
});

test('status: open, pre, post, overnight, weekend and holiday, with the next open', () => {
  assert.equal(C.status(Date.parse('2026-12-07T15:00:00Z')).state, 'open');
  assert.equal(C.status(Date.parse('2026-12-07T13:00:00Z')).state, 'pre');
  assert.equal(C.status(Date.parse('2026-12-07T22:00:00Z')).state, 'post');
  const sat = C.status(Date.parse('2026-12-05T18:00:00Z'));
  assert.equal(sat.state, 'closed'); assert.equal(sat.reason, 'weekend');
  assert.equal(new Date(sat.nextOpenMs).toISOString(), '2026-12-07T14:30:00.000Z');
  const xmas = C.status(Date.parse('2026-12-25T15:00:00Z'));
  assert.equal(xmas.reason, 'Christmas Day');
  assert.equal(new Date(xmas.nextOpenMs).toISOString(), '2026-12-28T14:30:00.000Z');
  const night = C.status(Date.parse('2026-12-08T03:00:00Z'));   // Monday 22:00 New York
  assert.equal(night.state, 'closed'); assert.equal(new Date(night.nextOpenMs).toISOString(), '2026-12-08T14:30:00.000Z');
});

test('trading time between two instants skips nights, weekends and holidays', () => {
  const fri = Date.parse('2026-12-04T20:00:00Z');   // Friday 15:00 New York
  const mon = Date.parse('2026-12-07T15:30:00Z');   // Monday 10:30 New York
  assert.equal(C.openMsBetween(fri, mon), 2 * 3600e3);
  assert.equal(C.openMsBetween(Date.parse('2026-12-25T00:00:00Z'), Date.parse('2026-12-26T00:00:00Z')), 0);
});
