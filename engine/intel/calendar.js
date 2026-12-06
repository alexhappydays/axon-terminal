// Scheduled catalysts: Nasdaq earnings calendar (3 trading days back, 10 ahead) and this week's US economic
// releases (Forex Factory public weekly feed; only "thisweek" exists — nextweek returns 404).
// Fixes from the audit: negative EPS "($0.32)" keeps its sign (RND-14); a failed day is shown as FAILED with
// the error, never as "No reports" (MD-8); only successful responses are cached, failures are retried on the
// next run (every 15 min) while the last good copy, if any, is shown marked stale.
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const clock = require('../net/clock');
const { Poller, loadJson, saveJson, defaultLog, clean, makeIntel } = require('./sources');

const WATCH = ['COIN', 'MSTR', 'HOOD', 'CRCL', 'MARA', 'RIOT', 'CLSK', 'GLXY', 'HUT', 'IREN', 'CORZ', 'XYZ', 'PYPL', 'SOFI', 'IBKR', 'CME',
  'NVDA', 'TSLA', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'AMD', 'AVGO', 'JPM', 'GS', 'BLK', 'V', 'MA'];
const FF_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const nasdaqUrl = (date) => `https://api.nasdaq.com/api/calendar/earnings?date=${date}`;

/** "$2.94" → 2.94, "($0.32)" → -0.32, "-$1.10" → -1.1, "$260,831,789,000" → 260831789000, "N/A"/"" → null. */
function money(s) {
  const str = String(s == null ? '' : s).trim();
  if (!str || /^n\/?a$/i.test(str) || str === '--') return null;
  const neg = /^\(.*\)$/.test(str) || /^-/.test(str) || /^\$-/.test(str);
  const n = Number(str.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || str.replace(/[^0-9]/g, '') === '') return null;
  return neg ? -n : n;
}
const pct = (s) => { const v = money(s); return v; };

/**
 * Nasdaq earnings JSON → { rows } for one date. `rows: null` from Nasdaq (weekends/holidays) is a valid empty day.
 * Throws on an unexpected body so the caller reports a failure instead of "no reports".
 */
function parseEarnings(j) {
  if (!j || typeof j !== 'object' || !('data' in j)) throw new Error('Nasdaq earnings: unexpected body');
  if (j.data == null) throw new Error(`Nasdaq earnings: no data (${clean(j.status && j.status.bCodeMessage && JSON.stringify(j.status.bCodeMessage), 120) || 'no message'})`);
  const rows = j.data.rows;
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new Error('Nasdaq earnings: rows is not an array');
  return rows.map((r) => ({
    sym: clean(r.symbol, 8), name: clean(r.name, 60), cap: money(r.marketCap),
    when: /pre/.test(r.time) ? 'pre' : /after/.test(r.time) ? 'post' : null,
    fiscalQuarter: clean(r.fiscalQuarterEnding, 12) || null,
    epsF: money(r.epsForecast), eps: money(r.eps), lastYearEps: money(r.lastYearEPS),
    surprise: r.surprise != null ? pct(r.surprise) : null, nEst: money(r.noOfEsts),
  })).filter((r) => r.sym);
}

/** Forex Factory weekly JSON → US High/Medium impact events. */
function parseEcon(arr, { countries = ['USD'], impacts = ['High', 'Medium'] } = {}) {
  if (!Array.isArray(arr)) throw new Error('Forex Factory: expected an array');
  return arr.filter((e) => e && countries.includes(e.country) && impacts.includes(e.impact)).map((e) => {
    const t = Date.parse(e.date);
    return { id: `${e.country}:${clean(e.title, 60)}:${t}`, title: clean(e.title, 60), country: e.country, t: Number.isFinite(t) ? t : null,
      impact: e.impact === 'High' ? 'high' : 'medium', forecast: clean(e.forecast, 16) || null, previous: clean(e.previous, 16) || null,
      actual: e.actual != null ? clean(e.actual, 16) || null : null };
  }).filter((e) => e.t).sort((a, b) => a.t - b.t);
}

// Nasdaq calendar dates are US trading days, so "today" is the date in New York, not in UTC
// (from 19:00/20:00 to 24:00 ET the UTC date is already tomorrow).
const NY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const nyDate = (t) => NY.format(new Date(t)); // YYYY-MM-DD
const addDays = (date, n) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Trading-day window around `now` (New York date): `back` weekdays before today, today (if a weekday) and `fwd` weekdays ahead.
function dateWindow(now, back = 3, fwd = 10) {
  const d = new Date(`${nyDate(now)}T12:00:00Z`);
  const dates = [];
  for (let n = 0, t = new Date(d); n < back;) { t.setUTCDate(t.getUTCDate() - 1); if (t.getUTCDay() % 6) { dates.unshift(t.toISOString().slice(0, 10)); n++; } }
  for (let n = 0, t = new Date(d); n < fwd; t.setUTCDate(t.getUTCDate() + 1)) { if (t.getUTCDay() % 6) { dates.push(t.toISOString().slice(0, 10)); n++; } }
  return dates;
}

class Calendar extends EventEmitter {
  constructor({ dir, log = defaultLog, watch = WATCH, back = 3, fwd = 10, everyMs = 15 * 60e3, reuseMs = 3 * 3600e3, perDay = 12, spacingMs = 350 } = {}) {
    super();
    Object.assign(this, { dir, log, watch: new Set(watch), back, fwd, reuseMs, perDay, spacingMs });
    this.file = dir ? path.join(dir, 'cache', 'calendar.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.good = c.good || {};        // date → { rows, total, fetchedAt }   (successes only)
    this.econGood = c.econGood || null; // { items, fetchedAt }            (success only)
    this.errors = {};                // date|'econ' → { error, at }
    this.flagged = new Set(c.flagged || []);
    this.poller = new Poller({ id: 'calendar', name: 'Earnings + economic calendar', everyMs, firstDelayMs: 8000, staleMs: reuseMs * 2, log, run: () => this.runOnce() });
  }
  start() { this.poller.start(); }
  stop() { this.poller.stop(); this._persist(); }

  async runOnce(now = Date.now()) {
    const dates = dateWindow(now, this.back, this.fwd);
    let fetched = 0, failed = 0;
    for (const date of dates) {
      const g = this.good[date];
      if (g && now - g.fetchedAt < this.reuseMs) continue;
      try {
        const r = await http.request({ url: nasdaqUrl(date), headers: { Accept: 'application/json' }, timeoutMs: 15000, retries: 2 });
        const rows = parseEarnings(r.data);
        this.good[date] = { rows, total: rows.length, fetchedAt: Date.now() };
        delete this.errors[date];
        fetched++;
      } catch (e) { failed++; this.errors[date] = { error: String(e.message || e).slice(0, 200), at: Date.now() }; }
      if (this.spacingMs) await new Promise((res) => setTimeout(res, this.spacingMs));
    }
    for (const d of Object.keys(this.good)) if (!dates.includes(d)) delete this.good[d];
    let econErr = null;
    if (!this.econGood || now - this.econGood.fetchedAt >= this.reuseMs) {
      try {
        const r = await http.request({ url: FF_URL, timeoutMs: 15000, retries: 2 });
        this.econGood = { items: parseEcon(r.data), fetchedAt: Date.now() };
        delete this.errors.econ;
      } catch (e) { econErr = String(e.message || e).slice(0, 200); this.errors.econ = { error: econErr, at: Date.now() }; }
    }
    this._persist();
    const snap = this.snapshot(now);
    this.emit('calendar', snap);
    const intel = this._macroIntel(now);
    if (intel.length) this.emit('intel', intel);
    const failures = failed + (econErr ? 1 : 0);
    if (failures) this.log('warn', `Calendar: ${failed} earnings day(s) failed${econErr ? `, econ failed (${econErr})` : ''}`);
    if (failed === dates.length && !Object.keys(this.good).length && econErr) throw new Error(`calendar sources all failed: ${econErr}`);
    return `${fetched} day(s) fetched, ${failures} failure(s)`;
  }

  _persist() {
    if (this.file) saveJson(this.file, { good: this.good, econGood: this.econGood, flagged: [...this.flagged].slice(-200) }, this.log);
  }

  /**
   * { days: [{ date, status: 'ok'|'none'|'failed'|'stale', items, total, error?, fetchedAt }], econ: { status, items, error?, fetchedAt }, t }
   * 'none' = Nasdaq answered with no reports that day; 'failed' = no successful copy; 'stale' = last good copy shown after a failure.
   */
  snapshot(now = Date.now()) {
    const days = dateWindow(now, this.back, this.fwd).map((date) => {
      const g = this.good[date], err = this.errors[date];
      if (!g) return { date, status: err ? 'failed' : 'pending', items: [], total: null, error: err ? err.error : undefined, fetchedAt: null };
      const sorted = [...g.rows].sort((a, b) => (b.cap ?? -1) - (a.cap ?? -1));
      const items = sorted.filter((r, i) => i < 9 || this.watch.has(r.sym)).slice(0, this.perDay).map((r) => ({ ...r, watch: this.watch.has(r.sym) }));
      return { date, status: err ? 'stale' : g.total ? 'ok' : 'none', items, total: g.total, error: err ? err.error : undefined, fetchedAt: g.fetchedAt };
    });
    const e = this.econGood, ee = this.errors.econ;
    const econ = e
      ? { status: ee ? 'stale' : 'ok', items: e.items, fetchedAt: e.fetchedAt, error: ee ? ee.error : undefined, src: 'Forex Factory (faireconomy.media) this week' }
      : { status: ee ? 'failed' : 'pending', items: [], fetchedAt: null, error: ee ? ee.error : undefined, src: 'Forex Factory (faireconomy.media) this week' };
    return { days, econ, t: Date.now(), src: 'Nasdaq earnings calendar' };
  }

  /** Text lines for the brain digest: high-impact US releases and watched/mega-cap earnings in the next `hours`. */
  upcoming(hours = 48, now = clock.serverNow()) {
    const lim = now + hours * 3600e3, out = [];
    for (const e of (this.econGood && this.econGood.items) || []) {
      if (e.t > now && e.t < lim && e.impact === 'high') out.push(`${new Date(e.t).toISOString().slice(0, 16)}Z US ${e.title} (forecast ${e.forecast || 'n/a'}, previous ${e.previous || 'n/a'})`);
    }
    const today = nyDate(now), tmr = addDays(today, 1); // US trading dates (New York)
    for (const day of this.snapshot(now).days) {
      if (day.date !== today && day.date !== tmr) continue;
      if (day.status === 'failed') { out.push(`${day.date} earnings calendar unavailable (${day.error})`); continue; }
      for (const r of day.items) {
        if (!(r.watch || (r.cap || 0) > 2e11)) continue;
        // A row with an actual EPS has already reported: say so rather than presenting it as upcoming.
        if (r.eps != null) out.push(`${day.date} ${r.sym} reported EPS ${r.eps}${r.epsF != null ? ` vs est ${r.epsF}` : ''}${r.surprise != null ? ` (surprise ${r.surprise}%)` : ''}`);
        else out.push(`${day.date} ${r.sym} earnings${r.when ? ` ${r.when}-market` : ''}${r.epsF != null ? ` (EPS est ${r.epsF})` : ''}${day.date === today ? ' (today; Nasdaq shows no reported EPS yet)' : ''}`);
      }
    }
    if (!this.econGood) out.push('US economic calendar unavailable');
    return out.slice(0, 16);
  }

  // High-impact US releases entering the next 24 h become macro Intel items (once each). `t` is when the
  // schedule was observed (calendar fetch time); the release time is in the title and meta.eventAt.
  _macroIntel(now) {
    const out = [];
    for (const e of (this.econGood && this.econGood.items) || []) {
      if (e.impact !== 'high' || e.t <= now || e.t - now > 24 * 3600e3 || this.flagged.has(e.id)) continue;
      this.flagged.add(e.id);
      out.push(makeIntel({ id: `econ:${e.id}`, t: this.econGood.fetchedAt, kind: 'macro', severity: 'notable', observed: true, agent: 'A01',
        title: `US ${e.title} at ${new Date(e.t).toISOString().slice(11, 16)} UTC ${new Date(e.t).toISOString().slice(0, 10)} (forecast ${e.forecast || 'n/a'}, previous ${e.previous || 'n/a'})`,
        source: 'Forex Factory calendar', assets: [], meta: { eventAt: e.t, impact: e.impact } }));
    }
    return out;
  }

  status() { return { ...this.poller.status(), errors: { ...this.errors } }; }
}

module.exports = { Calendar, money, parseEarnings, parseEcon, dateWindow, nyDate, WATCH };
