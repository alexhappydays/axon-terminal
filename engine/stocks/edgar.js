'use strict';
// SEC EDGAR connector for US-equity research: company profile, filings timeline and XBRL financial facts.
//
// Public data only, under the SEC's fair-access rules: every request carries the user's own declared
// User-Agent ("Name contact@domain"); without one we refuse to call SEC at all (we never invent one).
// Requests are serialized at least 150 ms apart (SEC allows 10 per second) and cached on disk.
//
// Honesty rules for the numbers:
// - Missing stays missing. Nothing is zero-filled.
// - Values are the latest filed (restated) figure; the first reported value is kept when it differs.
// - Anything AXIOM computes rather than reads from a filing is marked derived and says how
//   (a Q4 from FY − Q1 − Q2 − Q3, a discrete quarter from year-to-date differences, free cash flow,
//   margins). EPS is never derived: it is not additive across quarters.
const fs = require('fs');
const path = require('path');

const UA_ERROR = 'SEC EDGAR needs a declared User-Agent with your contact email (SEC fair-access rule). Set it in Settings (F7) › API keys › SEC EDGAR contact, for example: Jane Doe jane@example.com';
const TICKERS_URL = 'https://www.sec.gov/files/company_tickers_exchange.json';
const H = 3600e3;
const TTL = { tickers: 24 * H, submissions: 6 * H, facts: 24 * H };
const DAY = 864e5;

const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '10-KT', '10-KT/A', '20-F', '20-F/A', '40-F', '40-F/A']);

// Ordered fallbacks per field. kind: duration (flow over a period) or instant (balance at a date).
// additive: whether quarters may be summed / differenced (false for per-share figures).
const CONCEPTS = {
  revenue: { label: 'Revenue', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true,
    tags: ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax'] },
  netIncome: { label: 'Net income', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true, tags: ['NetIncomeLoss', 'ProfitLoss'] },
  operatingIncome: { label: 'Operating income', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true, tags: ['OperatingIncomeLoss'] },
  grossProfit: { label: 'Gross profit', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true, tags: ['GrossProfit'] },
  epsDiluted: { label: 'Diluted EPS', taxonomy: 'us-gaap', unit: 'USD/shares', kind: 'duration', additive: false, tags: ['EarningsPerShareDiluted'] },
  cfo: { label: 'Operating cash flow', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true, tags: ['NetCashProvidedByUsedInOperatingActivities'] },
  capex: { label: 'Capital expenditure', taxonomy: 'us-gaap', unit: 'USD', kind: 'duration', additive: true, tags: ['PaymentsToAcquirePropertyPlantAndEquipment'] },
  cash: { label: 'Cash and equivalents', taxonomy: 'us-gaap', unit: 'USD', kind: 'instant',
    tags: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'] },
  longTermDebt: { label: 'Long-term debt', taxonomy: 'us-gaap', unit: 'USD', kind: 'instant', tags: ['LongTermDebtNoncurrent', 'LongTermDebt'] },
  equity: { label: "Stockholders' equity", taxonomy: 'us-gaap', unit: 'USD', kind: 'instant',
    tags: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'] },
  sharesOutstanding: { label: 'Shares outstanding', taxonomy: 'dei', unit: 'shares', kind: 'instant', tags: ['EntityCommonStockSharesOutstanding'] },
  dilutedShares: { label: 'Diluted weighted shares', taxonomy: 'us-gaap', unit: 'shares', kind: 'duration', additive: false,
    tags: ['WeightedAverageNumberOfDilutedSharesOutstanding'] },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ms = (d) => Date.parse(d);
const days = (a, b) => (ms(b) - ms(a)) / DAY;
const plusDays = (d, n) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
const byEnd = (a, b) => (a.end < b.end ? -1 : a.end > b.end ? 1 : (a.start || '') < (b.start || '') ? -1 : (a.start || '') > (b.start || '') ? 1 : 0);
const pkey = (f) => `${f.start || ''}|${f.end}`;

/** 10-digit zero-padded CIK as used in data.sec.gov URLs. */
function padCik(cik) {
  const n = Number(cik);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid CIK: ${cik}`);
  return String(n).padStart(10, '0');
}

/** SEC writes class shares with '-' (BRK-B); accept BRK.B, BRK/B, brk b. */
function normalizeTicker(t) {
  return String(t || '').trim().toUpperCase().replace(/[./\s]+/g, '-');
}

/**
 * Picks the fallback tag whose facts reach the most recent period end (companies switch tags over time),
 * then merges periods only the other tags cover (older history), in fallback order. Each fact gets its tag.
 * @param {object} companyFacts  companyfacts JSON (or its .facts)
 * @param {object} concept       a CONCEPTS entry
 * @returns {{ tag, tags, unit, facts } | null}
 */
function pickConcept(companyFacts, concept) {
  const root = (companyFacts && companyFacts.facts) || companyFacts || {};
  const tax = root[concept.taxonomy] || {};
  const cands = [];
  for (const tag of concept.tags) {
    const facts = tax[tag] && tax[tag].units && tax[tag].units[concept.unit];
    if (!Array.isArray(facts) || !facts.length) continue;
    const ok = facts.filter((f) => f && typeof f.end === 'string' && Number.isFinite(f.val) && (concept.kind === 'instant' || typeof f.start === 'string'));
    if (!ok.length) continue;
    cands.push({ tag, facts: ok, latest: ok.reduce((m, f) => (f.end > m ? f.end : m), '') });
  }
  if (!cands.length) return null;
  let best = cands[0];
  for (const c of cands) if (c.latest > best.latest) best = c;
  const key = concept.kind === 'instant' ? (f) => f.end : pkey;
  const covered = new Set(best.facts.map(key));
  const out = best.facts.map((f) => ({ ...f, tag: best.tag }));
  const tags = [best.tag];
  for (const c of cands) {
    if (c === best) continue;
    const add = c.facts.filter((f) => !covered.has(key(f)));
    const newKeys = new Set(add.map(key));
    for (const k of newKeys) covered.add(k);
    if (add.length) { tags.push(c.tag); for (const f of add) out.push({ ...f, tag: c.tag }); }
  }
  return { tag: best.tag, tags, unit: concept.unit, facts: out };
}

// Groups facts by key; the point carries the latest filed value, fy/fp from the first filing (later
// filings tag comparatives with their own fiscal year), and the first reported value when restated.
function dedupe(facts, keyFn, shape) {
  const groups = new Map();
  for (const f of facts) {
    const k = keyFn(f);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const out = [];
  for (const g of groups.values()) {
    g.sort((a, b) => ((a.filed || '') < (b.filed || '') ? -1 : (a.filed || '') > (b.filed || '') ? 1 : 0));
    const first = g[0], last = g[g.length - 1];
    const p = shape(last, first);
    if (first.val !== last.val) { p.restated = true; p.firstReported = first.val; }
    out.push(p);
  }
  return out.sort(byEnd);
}

const durationPoint = (last, first) => ({ start: last.start, end: last.end, value: last.val, fy: first.fy, fp: first.fp, form: last.form, filed: last.filed, accn: last.accn, tag: last.tag });
const instantPoint = (last) => ({ end: last.end, value: last.val, filed: last.filed, accn: last.accn, form: last.form, tag: last.tag });

/** Fiscal-year series: 350–380 day durations from annual reports, or instants from annual reports. */
function annualSeries(facts, { kind = 'duration' } = {}) {
  const list = (facts || []).filter((f) => ANNUAL_FORMS.has(f.form));
  if (kind === 'instant') return dedupe(list, (f) => f.end, instantPoint);
  return dedupe(list.filter((f) => f.start && days(f.start, f.end) >= 350 && days(f.start, f.end) <= 380), pkey, durationPoint);
}

/**
 * Discrete quarters (80–100 day durations, any form). For additive concepts, AXIOM also derives
 * quarters the filings only give year-to-date (6M − 3M, 9M − 6M) and a missing Q4 as FY − Q1 − Q2 − Q3
 * when the three quarters exactly tile the fiscal year. Instants: every balance, deduped by date.
 */
function quarterlySeries(facts, { kind = 'duration', additive = true } = {}) {
  if (kind === 'instant') return dedupe(facts || [], (f) => f.end, instantPoint);
  const durs = (facts || []).filter((f) => f.start);
  const all = dedupe(durs, pkey, durationPoint);   // every distinct period, latest value
  const q = all.filter((p) => { const d = days(p.start, p.end); return d >= 80 && d <= 100; });
  if (!additive) return q;
  const have = (start, end) => q.some((p) => p.end === end && Math.abs(days(start, p.start)) <= 5);

  // Year-to-date differences: two periods with the same start, the longer one ending a quarter later.
  const ytd = all.filter((p) => { const d = days(p.start, p.end); return d >= 80 && d <= 290; });
  for (const big of ytd) {
    if (days(big.start, big.end) < 170) continue;
    const small = ytd.filter((s) => s.start === big.start && s.end < big.end && days(s.end, big.end) >= 80 && days(s.end, big.end) <= 100)
      .sort(byEnd).pop();
    if (!small) continue;
    const start = plusDays(small.end, 1);
    if (have(start, big.end)) continue;
    const m1 = Math.round(days(small.start, small.end) / 30.4), m2 = Math.round(days(big.start, big.end) / 30.4);
    q.push({ start, end: big.end, value: big.value - small.value, fy: big.fy, fp: big.fp, form: big.form, filed: big.filed, accn: big.accn, tag: big.tag,
      derived: true, method: `${m2}M YTD − ${m1}M YTD` });
  }
  q.sort(byEnd);

  // Q4 = FY − Q1 − Q2 − Q3, only when the quarters tile the fiscal year.
  for (const fy of annualSeries(durs)) {
    const q1 = q.find((p) => p.start === fy.start);
    if (!q1) continue;
    const next = (prev) => q.find((p) => p.end > prev.end && days(prev.end, p.start) >= 0 && days(prev.end, p.start) <= 5 && p.end <= fy.end);
    const q2 = next(q1), q3 = q2 && next(q2);
    if (!q3) continue;
    const gap = days(q3.end, fy.end);
    if (gap < 80 || gap > 100) continue;
    const start = plusDays(q3.end, 1);
    if (have(start, fy.end)) continue;
    q.push({ start, end: fy.end, value: fy.value - q1.value - q2.value - q3.value, fy: fy.fy, fp: 'Q4', form: fy.form, filed: fy.filed, accn: fy.accn, tag: fy.tag,
      derived: true, method: 'FY − Q1 − Q2 − Q3' });
  }
  return q.sort(byEnd);
}

/** Trailing twelve months from the latest four discrete quarters, only if contiguous and spanning a year. */
function ttm(quarterly, { kind = 'duration', additive = true } = {}) {
  if (kind === 'instant') return { value: null, reason: 'balance-sheet item: no trailing sum' };
  if (!additive) return { value: null, reason: 'not additive across quarters' };
  const qs = (quarterly || []).filter((p) => Number.isFinite(p.value) && p.start).slice().sort(byEnd).slice(-4);
  if (qs.length < 4) return { value: null, reason: `only ${qs.length} discrete quarter(s) reported` };
  for (let i = 1; i < 4; i++) {
    const gap = days(qs[i - 1].end, qs[i].start);
    if (gap < 0 || gap > 5) return { value: null, reason: `latest quarters are not contiguous (${qs[i - 1].end} → ${qs[i].start})` };
  }
  const span = days(qs[0].start, qs[3].end);
  if (span < 350 || span > 380) return { value: null, reason: `latest four quarters span ${Math.round(span)} days, not a year` };
  return { value: qs.reduce((s, p) => s + p.value, 0), start: qs[0].start, end: qs[3].end, quarters: qs.map((p) => p.end), usesDerived: qs.some((p) => !!p.derived) };
}

// Combines two duration series on identical (start, end) periods only.
function combine(a, b, fn, extra = () => ({})) {
  const idx = new Map((b || []).map((p) => [pkey(p), p]));
  const out = [];
  for (const p of a || []) {
    const o = idx.get(pkey(p));
    if (!o) continue;
    const v = fn(p.value, o.value);
    if (!Number.isFinite(v)) continue;
    out.push({ start: p.start, end: p.end, value: v, ...extra(p, o) });
  }
  return out;
}

class Edgar {
  constructor({ dir, getUserAgent, request = require('../net/http').request, now = Date.now, log = () => {}, spacingMs = 150 } = {}) {
    Object.assign(this, { dir, getUserAgent, request, now, log, spacingMs });
    this.mem = new Map();
    this.inflight = new Map();
    this.queue = Promise.resolve();
    this.lastReqAt = 0;
    this.stats = { requests: 0, lastError: null, lastOkAt: null };
  }

  ua() {
    let ua = null;
    try { ua = this.getUserAgent ? this.getUserAgent() : null; } catch { ua = null; }
    ua = typeof ua === 'string' ? ua.trim() : '';
    return ua && ua.includes('@') ? ua : null;
  }
  configured() { return !!this.ua(); }
  requireUa() { const ua = this.ua(); if (!ua) throw new Error(UA_ERROR); return ua; }

  status() { return { configured: this.configured(), requests: this.stats.requests, lastError: this.stats.lastError, lastOkAt: this.stats.lastOkAt, cacheDir: this.dir }; }

  // ---- cache -------------------------------------------------------------------------------------
  cachePath(name) { return path.join(this.dir, name); }
  readCache(name) {
    if (this.mem.has(name)) return this.mem.get(name);
    try {
      const c = JSON.parse(fs.readFileSync(this.cachePath(name), 'utf8'));
      if (c && typeof c.fetchedAt === 'number' && c.data) { this.mem.set(name, c); return c; }
    } catch { /* no cache yet or unreadable */ }
    return null;
  }
  writeCache(name, entry) {
    this.mem.set(name, entry);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const p = this.cachePath(name), tmp = `${p}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry));
      fs.renameSync(tmp, p);
    } catch (e) { this.log(`edgar: cache write failed for ${name}: ${e.message}`); }
  }

  // ---- network -----------------------------------------------------------------------------------
  schedule(fn) {
    const run = this.queue.then(async () => {
      const wait = this.lastReqAt + this.spacingMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastReqAt = Date.now();
      return fn();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  explain(e, ua) {
    const st = e && e.status;
    let msg;
    if (st === 403) msg = 'SEC refused the request (HTTP 403): check the declared User-Agent or slow down';
    else if (st === 404) msg = 'SEC has no data for this company';
    else if (st === 429) msg = 'SEC rate-limited the request (HTTP 429): too many requests, try again in a minute';
    else msg = `SEC EDGAR request failed: ${(e && e.message) || e}`;
    if (ua) msg = msg.split(ua).join('[user-agent]');
    const err = new Error(msg);
    if (st) err.status = st;
    return err;
  }

  /** Cached GET. Returns { data, url, fetchedAt, stale?, error? }. */
  async get(url, name, ttlMs, transform = (d) => d) {
    const ua = this.requireUa();
    const cached = this.readCache(name);
    if (cached && this.now() - cached.fetchedAt < ttlMs) return { data: cached.data, url: cached.url || url, fetchedAt: cached.fetchedAt };
    if (this.inflight.has(name)) return this.inflight.get(name);
    const p = (async () => {
      try {
        const res = await this.schedule(() => {
          this.stats.requests++;
          this.log(`edgar: GET ${url}`);
          return this.request({ url, headers: { 'User-Agent': ua, 'Accept-Encoding': 'gzip, deflate' }, timeoutMs: 20000, retries: 2 });
        });
        const data = transform(res && res.data);
        if (data == null || typeof data !== 'object') throw new Error('unexpected response from SEC');
        const entry = { url, fetchedAt: this.now(), data };
        this.writeCache(name, entry);
        this.stats.lastOkAt = this.now();
        this.stats.lastError = null;
        return { data, url, fetchedAt: entry.fetchedAt };
      } catch (e) {
        const err = this.explain(e, ua);
        this.stats.lastError = err.message;
        this.log(`edgar: ${err.message} (${url})`);
        if (cached) return { data: cached.data, url: cached.url || url, fetchedAt: cached.fetchedAt, stale: true, error: err.message };
        throw err;
      }
    })();
    this.inflight.set(name, p);
    try { return await p; } finally { this.inflight.delete(name); }
  }

  // ---- public API --------------------------------------------------------------------------------
  async tickers() {
    const r = await this.get(TICKERS_URL, 'company_tickers_exchange.json', TTL.tickers);
    const { fields = [], data = [] } = r.data || {};
    const ix = (n) => fields.indexOf(n);
    const [iC, iN, iT, iE] = ['cik', 'name', 'ticker', 'exchange'].map(ix);
    const out = {};
    for (const row of Array.isArray(data) ? data : []) {
      const t = row && row[iT];
      const cik = Number(row && row[iC]);
      if (!t || !Number.isInteger(cik) || cik <= 0) continue;
      const k = String(t).toUpperCase();
      if (!out[k]) out[k] = { cik, name: row[iN] || null, exchange: row[iE] || null };
    }
    return out;
  }

  async cikFor(ticker) {
    this.requireUa();
    const raw = String(ticker || '').trim().toUpperCase();
    if (!raw) return null;
    const map = await this.tickers();
    const hit = map[normalizeTicker(raw)] || map[raw];
    return hit ? hit.cik : null;
  }

  async resolve(ticker) {
    const cik = await this.cikFor(ticker);
    if (!cik) throw new Error(`SEC EDGAR has no company for ticker ${String(ticker || '').toUpperCase()} (US-listed SEC filers only)`);
    return cik;
  }

  async submissions(ticker) {
    const cik = await this.resolve(ticker);
    const url = `https://data.sec.gov/submissions/CIK${padCik(cik)}.json`;
    return { cik, ...(await this.get(url, `submissions-CIK${padCik(cik)}.json`, TTL.submissions)) };
  }

  async profile(ticker) {
    const r = await this.submissions(ticker);
    const d = r.data;
    const sic = d.sic != null && d.sic !== '' ? String(d.sic) : null;
    const out = {
      cik: r.cik, name: d.name || null, tickers: d.tickers || [], exchanges: d.exchanges || [],
      sic, sicDescription: d.sicDescription || null, category: d.category || null, fiscalYearEnd: d.fiscalYearEnd || null,
      stateOfIncorporation: d.stateOfIncorporation || null, entityType: d.entityType || null,
      website: d.website || null, investorWebsite: d.investorWebsite || null, formerNames: d.formerNames || [],
      isFinancial: isFinancialSic(sic), source: { url: r.url, fetchedAt: r.fetchedAt },
    };
    if (r.stale) { out.stale = true; out.error = r.error; }
    return out;
  }

  /** Filings from submissions 'recent' (SEC's latest ~1000 filings); newest first. */
  async filings(ticker, { forms = null, limit = 200 } = {}) {
    const r = await this.submissions(ticker);
    const rec = (r.data.filings && r.data.filings.recent) || {};
    const col = (n, i) => (Array.isArray(rec[n]) ? rec[n][i] : undefined);
    const want = Array.isArray(forms) && forms.length ? new Set(forms.map((f) => String(f).toUpperCase())) : null;
    const n = Array.isArray(rec.accessionNumber) ? rec.accessionNumber.length : 0;
    const out = [];
    for (let i = 0; i < n; i++) {
      const accession = col('accessionNumber', i), form = col('form', i) || '';
      if (!accession || (want && !want.has(form.toUpperCase()))) continue;
      const nd = accession.replace(/-/g, '');
      const acc = col('acceptanceDateTime', i);
      const accMs = acc ? Date.parse(acc) : NaN;
      const doc = col('primaryDocument', i) || '';
      const indexUrl = `https://www.sec.gov/Archives/edgar/data/${r.cik}/${nd}/`;
      out.push({
        accession, form, filingDate: col('filingDate', i) || null,
        acceptedAt: Number.isFinite(accMs) ? new Date(accMs).toISOString() : null,
        reportDate: col('reportDate', i) || null, primaryDocument: doc || null,
        description: col('primaryDocDescription', i) || null, isAmendment: /\/A$/.test(form),
        url: doc ? indexUrl + doc : indexUrl, indexUrl,
      });
    }
    out.sort((a, b) => ((b.filingDate || '') > (a.filingDate || '') ? 1 : (b.filingDate || '') < (a.filingDate || '') ? -1
      : (b.acceptedAt || '') > (a.acceptedAt || '') ? 1 : (b.acceptedAt || '') < (a.acceptedAt || '') ? -1 : 0));
    return out.slice(0, Math.max(0, limit));
  }

  async financials(ticker) {
    const cik = await this.resolve(ticker);
    const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${padCik(cik)}.json`;
    // Only the concepts we use are kept in the cache (companyfacts files run to megabytes).
    const r = await this.get(url, `companyfacts-CIK${padCik(cik)}.json`, TTL.facts, trimFacts);
    let isFinancial = false, sic = null;
    try { const p = await this.profile(ticker); isFinancial = p.isFinancial; sic = p.sic; } catch { /* profile is optional context */ }
    const notes = [];
    const concepts = {};
    for (const [field, def] of Object.entries(CONCEPTS)) {
      const picked = pickConcept(r.data, def);
      if (!picked) {
        const other = otherUnits(r.data, def);
        concepts[field] = { label: def.label, tag: null, unit: def.unit, kind: def.kind, annual: [], quarterly: [], ttm: null, missing: true };
        notes.push(other.length ? `${def.label}: reported in ${other.join(', ')}, not ${def.unit}; not converted.` : `${def.label}: not reported in XBRL (tags tried: ${def.tags.join(', ')}).`);
        continue;
      }
      const annual = annualSeries(picked.facts, def);
      const quarterly = quarterlySeries(picked.facts, def);
      concepts[field] = { label: def.label, tag: picked.tag, tags: picked.tags, unit: def.unit, kind: def.kind, annual, quarterly, ttm: ttm(quarterly, def) };
    }
    const c = concepts;
    const fcfExtra = (a, b) => ((a.derived || b.derived) ? { derived: true } : {});
    const fcfQ = combine(c.cfo.quarterly, c.capex.quarterly, (x, y) => x - y, fcfExtra);
    const derived = {
      fcf: { annual: combine(c.cfo.annual, c.capex.annual, (x, y) => x - y), quarterly: fcfQ, ttm: ttm(fcfQ), method: 'CFO − capex (computed by AXIOM)' },
    };
    const ratio = (x, y) => (y ? x / y : NaN);
    for (const [name, num] of [['grossMargin', 'grossProfit'], ['operatingMargin', 'operatingIncome'], ['netMargin', 'netIncome']]) {
      const tn = c[num].ttm, tr = c.revenue.ttm;
      derived[name] = {
        annual: combine(c[num].annual, c.revenue.annual, ratio), quarterly: combine(c[num].quarterly, c.revenue.quarterly, ratio),
        ttm: tn && tr && tn.value != null && tr.value != null && tn.start === tr.start && tn.end === tr.end && tr.value ? { start: tr.start, end: tr.end, value: tn.value / tr.value } : null,
        method: `${c[num].label} ÷ revenue for the same period (computed by AXIOM)`,
      };
    }
    if (isFinancial) notes.unshift(`Financial institution (SIC ${sic}): gross margin and free cash flow may not be meaningful.`);
    if (Object.values(c).some((x) => x.quarterly.some((p) => p.derived))) notes.push('Quarters marked derived are computed by AXIOM from the annual or year-to-date figures (method on each point); EPS is never derived.');
    if (r.stale) notes.push(`Showing cached data from ${new Date(r.fetchedAt).toISOString()}: ${r.error}`);
    const out = { cik, name: r.data.entityName || null, currency: 'USD', isFinancial, source: { url: r.url, fetchedAt: r.fetchedAt }, concepts, derived, notes };
    if (r.stale) { out.stale = true; out.error = r.error; }
    return out;
  }
}

function isFinancialSic(sic) { const n = Number(sic); return Number.isFinite(n) && n >= 6000 && n <= 6799; }

function otherUnits(cf, def) {
  const tax = ((cf && cf.facts) || {})[def.taxonomy] || {};
  const units = new Set();
  for (const t of def.tags) for (const u of Object.keys((tax[t] && tax[t].units) || {})) if (u !== def.unit) units.add(u);
  return [...units];
}

function trimFacts(d) {
  if (!d || typeof d !== 'object' || !d.facts) return d;
  const facts = {};
  for (const def of Object.values(CONCEPTS)) {
    const src = d.facts[def.taxonomy] || {};
    for (const t of def.tags) if (src[t]) { facts[def.taxonomy] = facts[def.taxonomy] || {}; facts[def.taxonomy][t] = src[t]; }
  }
  return { cik: d.cik, entityName: d.entityName, facts };
}

module.exports = { Edgar, CONCEPTS, pickConcept, annualSeries, quarterlySeries, ttm, padCik, normalizeTicker };
