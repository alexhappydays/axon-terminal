// Earnings + econ calendar on Nasdaq and Forex Factory responses recorded 2026-12-03.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('../engine/net/http');
const C = require('../engine/intel/calendar');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const NQ = fx('nasdaq'), FF = fx('ff-week');
const NOW = NQ.capturedAt;
const TODAY = new Date(NOW).toISOString().slice(0, 10);

test('money() keeps the sign of parenthesised negatives (RND-14)', () => {
  assert.equal(C.money('($0.32)'), -0.32);
  assert.equal(C.money('$2.94'), 2.94);
  assert.equal(C.money('-$1.10'), -1.1);
  assert.equal(C.money('$260,831,789,000'), 260831789000);
  assert.equal(C.money('-11.11'), -11.11);
  assert.equal(C.money('N/A'), null);
  assert.equal(C.money(''), null);
  assert.equal(C.money(undefined), null);
});

test('parseEarnings on recorded days: negative EPS preserved, weekend is an empty (not failed) day', () => {
  const today = C.parseEarnings(NQ.days[TODAY]);
  assert.equal(today.length, NQ.days[TODAY].data.rows.length);
  for (const [i, r] of today.entries()) {
    const raw = NQ.days[TODAY].data.rows.find((x) => x.symbol === r.sym);
    if (/^\(/.test(raw.epsForecast)) assert.ok(r.epsF < 0, `${r.sym} ${raw.epsForecast}`);
    if (raw.marketCap && /\d/.test(raw.marketCap)) assert.ok(r.cap > 0);
    assert.ok(i >= 0);
  }
  const past = C.parseEarnings(NQ.days['2026-12-01']);
  const neg = past.filter((r) => r.eps != null && r.eps < 0);
  const rawNeg = NQ.days['2026-12-01'].data.rows.filter((x) => /^\(/.test(x.eps || ''));
  assert.equal(neg.length, rawNeg.length);
  assert.ok(past.some((r) => r.surprise != null));
  assert.deepEqual(C.parseEarnings(NQ.days['2026-12-05']), []); // Saturday: rows null
  assert.throws(() => C.parseEarnings({ status: {} }), /unexpected body/);
  assert.throws(() => C.parseEarnings({ data: null, status: { bCodeMessage: [{ errorMessage: 'x' }] } }), /no data/);
});

test('parseEcon: US high/medium only, real event times', () => {
  const e = C.parseEcon(FF.body);
  const rawUs = FF.body.filter((x) => x.country === 'USD' && (x.impact === 'High' || x.impact === 'Medium'));
  assert.equal(e.length, rawUs.length);
  for (let i = 1; i < e.length; i++) assert.ok(e[i - 1].t <= e[i].t);
  assert.ok(e.every((x) => Number.isFinite(x.t) && ['high', 'medium'].includes(x.impact)));
  assert.throws(() => C.parseEcon({}), /expected an array/);
});

test('dateWindow skips weekends', () => {
  const d = C.dateWindow(NOW, 3, 10);
  assert.equal(d.length, 13);
  assert.ok(d.every((x) => ![0, 6].includes(new Date(`${x}T12:00:00Z`).getUTCDay())));
});

test('Calendar: failures show as failed (not "No reports"), only successes are cached, retried next run', async (t) => {
  const saved = http.request;
  t.after(() => { http.request = saved; });
  const dates = C.dateWindow(NOW, 3, 10);
  const broken = new Set([dates[4], dates[5]]);
  let econFails = true;
  http.request = async ({ url }) => {
    if (url.includes('faireconomy')) { if (econFails) throw new http.HttpError('nfs.faireconomy.media: HTTP 429', { status: 429 }); return { data: FF.body }; }
    const date = url.split('date=')[1];
    if (broken.has(date)) throw new http.HttpError('api.nasdaq.com: timeout', {});
    return { data: NQ.days[date] || NQ.days['2026-12-01'] };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-cal-'));
  const logs = [];
  const cal = new C.Calendar({ dir, spacingMs: 0, log: (l, m) => logs.push(m) });
  await cal.runOnce(NOW);
  let s = cal.snapshot(NOW);
  const byDate = Object.fromEntries(s.days.map((d) => [d.date, d]));
  assert.equal(byDate[dates[4]].status, 'failed');
  assert.match(byDate[dates[4]].error, /timeout/);
  assert.equal(byDate[dates[0]].status, 'ok');
  assert.equal(s.econ.status, 'failed');
  assert.match(s.econ.error, /429/);
  assert.ok(logs.some((m) => /2 earnings day\(s\) failed, econ failed/.test(m)));
  assert.ok(cal.upcoming(48, NOW).includes('US economic calendar unavailable'));
  const cached = JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'calendar.json'), 'utf8'));
  assert.ok(!(dates[4] in cached.good)); // failure not cached
  assert.equal(cached.econGood, null);
  // Next run: only the failed pieces are fetched again.
  broken.clear(); econFails = false;
  const fetched = [];
  const inner = http.request;
  http.request = async (o) => { fetched.push(o.url); return inner(o); };
  await cal.runOnce(NOW + 15 * 60e3);
  assert.equal(fetched.filter((u) => u.includes('nasdaq')).length, 2);
  s = cal.snapshot(NOW);
  assert.ok(s.days.every((d) => d.status === 'ok' || d.status === 'none'));
  assert.equal(s.econ.status, 'ok');
  // A previously good day that later fails is shown as stale with the error, keeping the good copy.
  cal.errors[dates[0]] = { error: 'HTTP 503', at: NOW };
  const st = cal.snapshot(NOW).days.find((d) => d.date === dates[0]);
  assert.equal(st.status, 'stale');
  assert.ok(st.items.length > 0);
  cal.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('upcoming(): reported rows say "reported" with the actual EPS, unreported rows stay upcoming', () => {
  const cal = new C.Calendar({ watch: ['MRVL', 'RY'] });
  // Recorded rows: 2026-12-01 (already reported, has eps) placed on "today", and today's real unreported rows on "tomorrow".
  const tmr = new Date(NOW + 864e5).toISOString().slice(0, 10);
  cal.good[TODAY] = { rows: C.parseEarnings(NQ.days['2026-12-01']), total: 1, fetchedAt: NOW };
  cal.good[tmr] = { rows: C.parseEarnings(NQ.days[TODAY]), total: 1, fetchedAt: NOW };
  cal.econGood = { items: [], fetchedAt: NOW };
  const lines = cal.upcoming(48, NOW);
  const mrvl = lines.find((l) => / MRVL /.test(l));
  assert.match(mrvl, /reported EPS 0\.85/);
  const ry = lines.find((l) => / RY /.test(l));
  assert.match(ry, /RY earnings pre-market/);
  assert.doesNotMatch(ry, /reported/);
});

test('upcoming()/dateWindow use the New York trading date, so the evening ET (after 00:00 UTC) keeps that day', () => {
  const at = Date.parse('2026-12-04T02:00:00Z'); // 21:00 ET on Thursday 2026-12-03
  assert.equal(C.nyDate(at), '2026-12-03');
  assert.equal(C.dateWindow(at, 0, 1)[0], '2026-12-03');
  const cal = new C.Calendar({ watch: ['COIN', 'MSTR'] });
  const row = (sym, time) => ({ symbol: sym, name: sym, marketCap: '$50,000,000,000', time, fiscalQuarterEnding: 'Sep/2026', epsForecast: '($0.50)', eps: '', lastYearEPS: '', surprise: '', noOfEsts: '5' });
  // Rows shaped like the recorded Nasdaq response; symbols placed to reproduce the after-hours case.
  cal.good['2026-12-03'] = { rows: C.parseEarnings({ data: { rows: [row('COIN', 'time-after-hours')] } }), total: 1, fetchedAt: at };
  cal.good['2026-12-04'] = { rows: C.parseEarnings({ data: { rows: [row('MSTR', 'time-pre-market')] } }), total: 1, fetchedAt: at };
  cal.econGood = { items: [], fetchedAt: at };
  const lines = cal.upcoming(48, at);
  assert.ok(lines.some((l) => /^2026-12-03 COIN earnings post-market .*\(today; Nasdaq shows no reported EPS yet\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^2026-12-04 MSTR earnings pre-market/.test(l) && !/today/.test(l)), lines.join('\n'));
  // DST: in July New York is UTC-4.
  assert.equal(C.nyDate(Date.parse('2026-07-02T03:30:00Z')), '2026-07-01');
});

test('Calendar macro Intel: high-impact US releases within 24 h, flagged once, t = observation time', async (t) => {
  const saved = http.request;
  t.after(() => { http.request = saved; });
  http.request = async ({ url }) => (url.includes('faireconomy') ? { data: FF.body } : { data: NQ.days['2026-12-05'] });
  const cal = new C.Calendar({ spacingMs: 0, log: () => {} });
  const high = C.parseEcon(FF.body).filter((e) => e.impact === 'high');
  const nowAt = high.length ? high[0].t - 6 * 3600e3 : NOW;
  const got = [];
  cal.on('intel', (l) => got.push(...l));
  await cal.runOnce(nowAt);
  const inWindow = high.filter((e) => e.t > nowAt && e.t - nowAt <= 24 * 3600e3);
  assert.equal(got.length, inWindow.length);
  for (const i of got) { assert.equal(i.kind, 'macro'); assert.ok(i.t <= Date.now()); assert.ok(i.meta.eventAt > nowAt); }
  cal.econGood.fetchedAt = 0; // force refetch
  await cal.runOnce(nowAt);
  assert.equal(got.length, inWindow.length); // not re-flagged
});
