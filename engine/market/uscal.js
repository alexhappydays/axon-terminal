'use strict';
// US equity market calendar (NYSE / Nasdaq): regular session 09:30–16:00 New York time, early closes at
// 13:00, full-day holidays, and the extended sessions (pre-market 04:00–09:30, after-hours 16:00–20:00).
// Pure arithmetic, no time-zone database: US daylight saving since 2007 is the second Sunday in March
// to the first Sunday in November, switching at 02:00 local.
//
// Holiday rules (NYSE Rule 7.2): New Year's Day (Sunday -> Monday; Saturday -> not observed), MLK Day,
// Washington's Birthday, Good Friday, Memorial Day, Juneteenth (from 2022), Independence Day,
// Labor Day, Thanksgiving, Christmas (Saturday -> Friday, Sunday -> Monday for the last four too).
// Early closes (13:00): the day before Independence Day when that is Mon–Thu, the day after
// Thanksgiving, and Christmas Eve when it is a weekday that is not itself a holiday.
// One-off closures are listed in SPECIAL_CLOSED.
const DAY = 86400e3;
const SPECIAL_CLOSED = {
  '2012-10-29': 'Hurricane Sandy', '2012-10-30': 'Hurricane Sandy',
  '2018-12-05': 'National Day of Mourning (George H. W. Bush)',
  '2025-01-09': 'National Day of Mourning (Jimmy Carter)',
};

const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const dow = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();   // 0 Sunday
/** n-th weekday (0=Sun) of a month; n = -1 for the last. */
function nth(y, m, wd, n) {
  if (n > 0) { const first = dow(y, m, 1); return 1 + ((wd - first + 7) % 7) + 7 * (n - 1); }
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return last - ((dow(y, m, last) - wd + 7) % 7);
}
function easter(y) {   // Anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}
function shift(y, m, d, days) { const t = new Date(Date.UTC(y, m - 1, d) + days * DAY); return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); }
/** Saturday -> Friday, Sunday -> Monday. */
function observed(y, m, d) { const w = dow(y, m, d); return w === 6 ? shift(y, m, d, -1) : w === 0 ? shift(y, m, d, 1) : ymd(y, m, d); }

const cache = new Map();
/** Map of 'YYYY-MM-DD' -> holiday name for one year. */
function holidays(y) {
  if (cache.has(y)) return cache.get(y);
  const H = {};
  // New Year's Day: Sunday -> Monday; a Saturday New Year is not moved to Friday Dec 31.
  if (dow(y, 1, 1) !== 6) H[observed(y, 1, 1)] = "New Year's Day";
  H[ymd(y, 1, nth(y, 1, 1, 3))] = 'Martin Luther King Jr. Day';
  H[ymd(y, 2, nth(y, 2, 1, 3))] = "Washington's Birthday";
  const [em, ed] = easter(y); H[shift(y, em, ed, -2)] = 'Good Friday';
  H[ymd(y, 5, nth(y, 5, 1, -1))] = 'Memorial Day';
  if (y >= 2022) H[observed(y, 6, 19)] = 'Juneteenth';
  H[observed(y, 7, 4)] = 'Independence Day';
  H[ymd(y, 9, nth(y, 9, 1, 1))] = 'Labor Day';
  H[ymd(y, 11, nth(y, 11, 4, 4))] = 'Thanksgiving Day';
  H[observed(y, 12, 25)] = 'Christmas Day';
  for (const [k, v] of Object.entries(SPECIAL_CLOSED)) if (k.startsWith(`${y}-`)) H[k] = v;
  cache.set(y, H);
  return H;
}
function earlyClose(y, m, d) {
  const key = ymd(y, m, d), H = holidays(y);
  if (H[key]) return null;
  const w = dow(y, m, d);
  if (m === 7 && d === 3 && w >= 1 && w <= 4) return 'Day before Independence Day';
  if (m === 11 && d === nth(y, 11, 4, 4) + 1) return 'Day after Thanksgiving';
  if (m === 12 && d === 24 && w >= 1 && w <= 5) return 'Christmas Eve';
  return null;
}

/** UTC offset of New York in hours (-4 summer, -5 winter) at local wall time y-m-d hh:00. */
function nyOffset(y, m, d, hh = 12) {
  const start = nth(y, 3, 0, 2), end = nth(y, 11, 0, 1);
  const before = (mm, dd, h) => m < mm || (m === mm && (d < dd || (d === dd && hh < h)));
  const dst = !before(3, start, 2) && before(11, end, 2);
  return dst ? -4 : -5;
}
/** UTC ms for New York wall-clock y-m-d hh:mm. */
function nyToUtc(y, m, d, hh, mm = 0) { return Date.UTC(y, m - 1, d, hh, mm) - nyOffset(y, m, d, hh) * 3600e3; }
/** New York calendar date and minutes after midnight for a UTC ms. */
function nyParts(t) {
  const u = new Date(t);
  let off = nyOffset(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate(), 12);
  let l = new Date(t + off * 3600e3);
  // Re-check with the local date (offsets differ near midnight UTC on switch days).
  off = nyOffset(l.getUTCFullYear(), l.getUTCMonth() + 1, l.getUTCDate(), l.getUTCHours());
  l = new Date(t + off * 3600e3);
  return { y: l.getUTCFullYear(), m: l.getUTCMonth() + 1, d: l.getUTCDate(), w: l.getUTCDay(), min: l.getUTCHours() * 60 + l.getUTCMinutes(), date: ymd(l.getUTCFullYear(), l.getUTCMonth() + 1, l.getUTCDate()) };
}

/** The session for one New York date: { date, open, reason, early, openMs, closeMs, preMs, postMs }. */
function session(date) {
  const [y, m, d] = date.split('-').map(Number);
  const w = dow(y, m, d);
  if (w === 0 || w === 6) return { date, open: false, reason: 'weekend' };
  const hol = holidays(y)[date];
  if (hol) return { date, open: false, reason: hol };
  const early = earlyClose(y, m, d);
  return { date, open: true, early, openMs: nyToUtc(y, m, d, 9, 30), closeMs: nyToUtc(y, m, d, early ? 13 : 16), preMs: nyToUtc(y, m, d, 4), postMs: nyToUtc(y, m, d, early ? 17 : 20) };
}
function nextSession(t, maxDays = 15) {
  const p = nyParts(t);
  for (let i = 0; i <= maxDays; i++) {
    const s = session(shift(p.y, p.m, p.d, i));
    if (s.open && s.closeMs > t) return s;
  }
  return null;
}
/**
 * Market state at UTC ms t: 'open' (regular session), 'pre', 'post' or 'closed', with the reason it is
 * closed and the next regular open / the current close.
 */
function status(t) {
  const s = session(nyParts(t).date);
  const nxt = nextSession(t);
  if (s.open && t >= s.openMs && t < s.closeMs) return { state: 'open', early: s.early || null, closeMs: s.closeMs, nextOpenMs: null };
  const nextOpenMs = nxt ? (nxt.openMs > t ? nxt.openMs : (nextSession(nxt.closeMs) || {}).openMs || null) : null;
  if (s.open && t >= s.preMs && t < s.openMs) return { state: 'pre', reason: 'pre-market', nextOpenMs: s.openMs };
  if (s.open && t >= s.closeMs && t < s.postMs) return { state: 'post', reason: 'after hours', nextOpenMs };
  return { state: 'closed', reason: s.open ? 'overnight' : s.reason, nextOpenMs };
}
const isOpen = (t) => status(t).state === 'open';
/** Regular-session milliseconds inside [a, b): lets "no data for an hour" be judged against trading time. */
function openMsBetween(a, b) {
  let total = 0;
  for (let t = a; t < b;) {
    const s = nextSession(t);
    if (!s || s.openMs >= b) break;
    total += Math.max(0, Math.min(b, s.closeMs) - Math.max(t, s.openMs));
    t = s.closeMs;
  }
  return total;
}

module.exports = { session, status, isOpen, nextSession, openMsBetween, holidays, nyParts, nyToUtc, SPECIAL_CLOSED };
