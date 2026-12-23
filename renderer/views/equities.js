// EQUITIES (STOCKS mode): US market overview, company research from SEC EDGAR, the stock paper desk and the
// data-source health page. Every number comes from an engine channel with its source and time; anything
// AXIOM has no licensed source for says so instead of showing a stand-in.
import { h, mountKids, setText, fmtPx, fmtNum, fmtBig, fmtAge, fmtDate, fmtDateTime, registerView, uiGet, uiSet, perFrame, showView, toast, select } from '../ui/core.js';
import { buildStocks, pollStocks, renderStocks } from './stocks.js';

async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
const TABS = [['mkt', 'Market'], ['co', 'Company'], ['paper', 'Paper desk'], ['data', 'Data sources']];
const V = { tab: 'mkt', visible: false, els: null, timers: [], dirty: new Set(), st: null, stErr: null, prov: null, provErr: null,
  co: { sym: '', profile: null, filings: null, fin: null, err: {}, loading: false, period: 'annual', forms: 'key', search: null } };
const sign = (v, d = 2) => (v == null ? 'N/A' : `${v >= 0 ? '+' : ''}${fmtNum(v, d)}`);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : 'mut');
const arrow = (v) => (v > 0 ? '▲ ' : v < 0 ? '▼ ' : '');
const until = (ms) => { const m = Math.max(0, Math.round((ms - Date.now()) / 60e3)); return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`; };
const panel = (title, extra = '') => { const meta = h('span.vp-meta'), tools = h('span.vp-tools'), body = h('div.vp-b'); return { el: h(`section.vp${extra}`, h('header.vp-h', h('span.vp-t', title), meta, tools), body), body, meta, tools }; };

// ------------------------------------------------------------------ data
async function pollStatus() { try { V.st = await call('stocks:status'); V.stErr = null; } catch (e) { V.stErr = e.message; } mark('mkt'); }
async function pollProviders() { try { V.prov = await call('stocks:providers'); V.provErr = null; } catch (e) { V.provErr = e.message; } mark('data'); }

export function sessionText(ses) {
  if (!ses) return 'Session unknown';
  if (ses.state === 'open') return `Regular session open${ses.early ? ` (early close ${ses.early})` : ''} · closes in ${until(ses.closeMs)}`;
  const nxt = ses.nextOpenMs ? ` · next open ${fmtDateTime(ses.nextOpenMs)} UTC (in ${until(ses.nextOpenMs)})` : '';
  return `${ses.state === 'pre' ? 'Pre-market' : ses.state === 'post' ? 'After hours' : 'Closed'} (${ses.reason})${nxt}`;
}

// ------------------------------------------------------------------ Market tab
function buildMkt(p) {
  const ses = panel('US session', '.eq-ses'), bench = panel('Benchmarks', '.eq-bench'), gain = panel('Top gainers', '.eq-gain'), lose = panel('Top losers', '.eq-lose'), act = panel('Most active', '.eq-act');
  p.append(ses.el, bench.el, gain.el, lose.el, act.el);
  V.els.mkt = { ses, bench, gain, lose, act };
}
const symCell = (sym) => h('td.sym', h('a.eq-link', { href: '#', onclick: (e) => { e.preventDefault(); openCompany(sym); } }, sym));
function renderMkt() {
  const E = V.els.mkt, st = V.st;
  if (!st) { mountKids(E.ses.body, h('div.vempty', V.stErr || 'Loading…')); return; }
  const s = st.session;
  mountKids(E.ses.body,
    h('div.vstats',
      h('div.vstat', h('span', 'NYSE / Nasdaq'), h(`b.${s.state === 'open' ? 'up' : 'mut'}`, s.state === 'open' ? 'OPEN' : s.state.toUpperCase()), h('small', sessionText(s))),
      h('div.vstat', h('span', 'Feed'), h('b', st.configured ? `Alpaca ${String(st.venue?.feed || 'iex').toUpperCase()}` : 'No keys'), h('small', st.configured ? (st.venue?.live ? 'stream authenticated' : st.venue?.error || 'connecting') : 'add Alpaca keys in Settings')),
      h('div.vstat', h('span', 'Instruments'), h('b', fmtNum(st.secmaster?.total || 0, 0)), h('small', `${fmtNum(st.secmaster?.withCik || 0, 0)} linked to an SEC CIK`)),
      h('div.vstat', h('span', 'Automatic trading'), h('b.mut', 'OFF'), h('small', 'no stock strategy has passed a retest'))),
    h('div.rs-note', 'Session times follow AXIOM\'s NYSE calendar (holidays, early closes, daylight saving). Pre-market and after-hours exist but AXIOM\'s paper desk fills only in the regular session. Trading halts are not tracked yet.'));
  const c = st.context || {};
  setText(E.bench.meta, c.t ? `${c.src || ''} · updated ${fmtAge(c.t)} ago` : '');
  mountKids(E.bench.body,
    c.error ? h('div.rs-note.warn', `Benchmarks unavailable: ${c.error}`) : null,
    h('table.vt', h('thead', h('tr', h('th', 'Proxy'), h('th.l', 'Tracks'), h('th', 'Last'), h('th', 'Prev close'), h('th', 'Change'), h('th', 'Trade time'))),
      h('tbody', (c.rows || []).map((r) => h('tr', symCell(r.sym), h('td.l.mut', r.label), h('td.num', r.p != null ? fmtPx(r.p) : 'N/A'), h('td.num.mut', r.prevClose != null ? fmtPx(r.prevClose) : 'N/A'),
        h(`td.num.${cls(r.change)}`, r.change != null ? `${arrow(r.change)}${sign(r.change)}%` : 'N/A'), h('td.mut', r.t ? fmtDateTime(r.t) : 'N/A'))))),
    h('div.rs-note', 'Index levels (S&P 500, Nasdaq-100, Dow, Russell 2000, VIX) are licensed data AXIOM does not have, so these are ETFs that track them, labelled as proxies. Prices are the last IEX trade, which can lag the consolidated market on a quiet day. Change is against the previous regular-session close.'));
  const sc = st.screener || {};
  const mv = sc.movers;
  const moverTable = (rows) => h('table.vt', h('thead', h('tr', h('th', 'Symbol'), h('th', 'Price'), h('th', 'Change'), h('th', '%'))),
    h('tbody', rows && rows.length ? rows.map((r) => h('tr', symCell(r.sym), h('td.num', r.p != null ? fmtPx(r.p) : 'N/A'), h(`td.num.${cls(r.change)}`, sign(r.change)), h(`td.num.${cls(r.pct)}`, r.pct != null ? `${arrow(r.pct)}${sign(r.pct)}%` : 'N/A'))) : [h('tr', h('td.mut', { colSpan: 4 }, sc.error ? `Unavailable: ${sc.error}` : 'Loading…'))]));
  for (const [pnl, rows] of [[E.gain, mv?.gainers], [E.lose, mv?.losers]]) { mountKids(pnl.body, moverTable(rows), h('div.rs-note', 'Computed by Alpaca\'s screener across US stocks, not by AXIOM; includes very low-priced shares. Research list only, not trade signals.')); setText(pnl.meta, mv?.t ? `Alpaca · as of ${fmtDateTime(mv.t)}` : ''); }
  const ac = sc.active;
  setText(E.act.meta, ac?.t ? `Alpaca · as of ${fmtDateTime(ac.t)}` : '');
  mountKids(E.act.body, h('table.vt', h('thead', h('tr', h('th', 'Symbol'), h('th', 'Volume'), h('th', 'Trades'))),
    h('tbody', ac?.rows?.length ? ac.rows.map((r) => h('tr', symCell(r.sym), h('td.num', r.volume != null ? fmtBig(r.volume) : 'N/A'), h('td.num.mut', r.trades != null ? fmtBig(r.trades) : 'N/A'))) : [h('tr', h('td.mut', { colSpan: 3 }, sc.error ? `Unavailable: ${sc.error}` : 'Loading…'))])));
}

// ------------------------------------------------------------------ Company tab
function buildCo(p) {
  const C = V.co;
  const input = h('input', { type: 'text', placeholder: 'Ticker or company name', spellcheck: 'false', style: 'width:220px' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const q = input.value.trim(); if (/^[A-Za-z]{1,5}(\.[A-Za-z])?$/.test(q)) openCompany(q.toUpperCase()); else search(q); } });
  input.addEventListener('input', () => { clearTimeout(C.st); const q = input.value.trim(); if (q.length >= 2) C.st = setTimeout(() => search(q), 250); });
  const bar = h('section.vp.eq-cobar', h('div.fl-ctl', h('span.vp-t', 'Company research'), input, h('span.mut', 'Enter a ticker (AAPL) or part of a name'), h('span.eq-res')));
  const prof = panel('Profile', '.eq-prof'), fin = panel('Financials (SEC XBRL, as reported)', '.eq-fin'), chart = panel('Revenue and net income', '.eq-chart'), fil = panel('SEC filings', '.eq-fil');
  p.append(bar, prof.el, chart.el, fin.el, fil.el);
  V.els.co = { input, bar, res: bar.querySelector('.eq-res'), prof, fin, chart, fil, canvas: h('canvas.eq-cv') };
  chart.body.appendChild(V.els.co.canvas);
  new ResizeObserver(() => drawChart()).observe(chart.body);
  const seg = (k, opts, onPick) => h('span.vseg', opts.map(([v, l]) => h(`button${C[k] === v ? '.on' : ''}`, { type: 'button', onclick: (e) => { C[k] = v; e.target.parentNode.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === e.target)); onPick(); } }, l)));
  fin.tools.append(seg('period', [['annual', 'Annual'], ['quarterly', 'Quarterly']], () => { mark('co'); }));
  fil.tools.append(seg('forms', [['key', '10-K/10-Q/8-K'], ['all', 'All forms']], () => mark('co')));
}
async function search(q) {
  const C = V.co;
  try { C.search = await call('stocks:search', { q }); } catch (e) { C.search = { error: e.message }; }
  mark('co');
}
export async function openCompany(sym) {
  const C = V.co;
  showView('equities'); setTab('co');
  C.sym = sym; C.profile = C.filings = C.fin = null; C.err = {}; C.loading = true; C.search = null;
  if (V.els?.co) V.els.co.input.value = sym;
  uiSet('view:equities:co', sym);
  mark('co');
  const go = async (k, ch) => { try { const r = await call(ch, { sym }); if (C.sym === sym) C[k] = r; } catch (e) { if (C.sym === sym) C.err[k] = e.message; } mark('co'); };
  await Promise.all([go('profile', 'company:profile'), go('filings', 'company:filings'), go('fin', 'company:financials')]);
  C.loading = false; mark('co');
}
const ROWS = [
  ['revenue', 'Revenue', 'usd'], ['grossProfit', 'Gross profit', 'usd'], ['operatingIncome', 'Operating income', 'usd'], ['netIncome', 'Net income', 'usd'], ['epsDiluted', 'EPS (diluted)', 'eps'],
  ['cfo', 'Operating cash flow', 'usd'], ['capex', 'Capital expenditure', 'usd'], ['fcf', 'Free cash flow (CFO − capex)', 'usd', true],
  ['grossMargin', 'Gross margin', 'pct', true], ['operatingMargin', 'Operating margin', 'pct', true], ['netMargin', 'Net margin', 'pct', true],
  ['cash', 'Cash and equivalents', 'usd'], ['longTermDebt', 'Long-term debt', 'usd'], ['equity', 'Shareholders\' equity', 'usd'], ['dilutedShares', 'Diluted shares (weighted)', 'sh'],
];
const fmtVal = (v, kind) => (v == null ? 'N/A' : kind === 'pct' ? `${fmtNum(v * 100, 1)}%` : kind === 'eps' ? fmtNum(v, 2) : kind === 'sh' ? fmtBig(v, 2) : fmtBig(v, 2));
function seriesFor(fin, key, derived, period) {
  const src = derived ? fin.derived?.[key] : fin.concepts?.[key];
  if (!src) return [];
  if (Array.isArray(src)) return src;
  return src[period] || [];
}
function renderCo() {
  const E = V.els.co, C = V.co;
  const sr = C.search;
  mountKids(E.res, sr ? (sr.error ? h('span.warn', sr.error) : h('span', ...(sr.equities || []).slice(0, 8).map((r) => h('button.vbtn', { type: 'button', title: `${r.name || ''} · ${r.exchange || ''} · ${r.assetType}${r.status !== 'active' ? ` · ${r.status}` : ''}`, onclick: () => openCompany(r.symbol) }, r.symbol)),
    (sr.crypto || []).map((c) => h('span.mut', { title: c.note }, ` ${c.symbol} is also a crypto market (separate instrument)`)), !(sr.equities || []).length ? h('span.mut', `no US stock matches "${sr.q}"`) : null)) : null);
  if (!C.sym) {
    const need = h('div.rs-note', 'Company data comes from the SEC\'s public EDGAR service. The SEC asks every program that uses it to identify itself with a contact email: add yours under Settings › API keys (SEC EDGAR contact). It is sent only to sec.gov.');
    mountKids(E.prof.body, h('div.vempty', 'Enter a ticker above, or click a symbol on the Market tab.'), need);
    for (const p of [E.fin, E.fil]) mountKids(p.body); drawChart(); return;
  }
  const pr = C.profile, ins = pr?.instrument, d = pr?.data;
  setText(E.prof.meta, d?.source ? `SEC submissions · fetched ${fmtDateTime(d.source.fetchedAt)}${d.stale ? ' · STALE (offline copy)' : ''}` : C.loading ? 'loading…' : '');
  mountKids(E.prof.body, C.err.profile ? h('div.rs-note.warn', C.err.profile) : !d ? h('div.vempty', 'Loading…') : h('div',
    h('div.eq-name', h('b', d.name || C.sym), h('span.mut', ` ${C.sym}${ins?.exchange ? ` · ${ins.exchange}` : ''}`)),
    h('table.vt.eq-kv', h('tbody',
      kv('SEC CIK', String(d.cik)), kv('Industry (SIC)', d.sic ? `${d.sic} · ${d.sicDescription || ''}` : 'N/A'), kv('Tickers', (d.tickers || []).join(', ') || 'N/A'), kv('Exchanges', (d.exchanges || []).join(', ') || 'N/A'),
      kv('Fiscal year end', d.fiscalYearEnd ? `${d.fiscalYearEnd.slice(0, 2)}-${d.fiscalYearEnd.slice(2)}` : 'N/A'), kv('Incorporated', d.stateOfIncorporation || 'N/A'), kv('Filer category', d.category || 'N/A'),
      kv('Security type', ins ? `${ins.assetType} (${ins.typeSource})` : 'not in the Alpaca listing'), kv('AXIOM instrument id', ins?.id || 'N/A'),
      d.formerNames?.length ? kv('Former names', d.formerNames.map((f) => f.name || f).join('; ')) : null)),
    h('div.st-acts', h('button.vbtn', { type: 'button', onclick: () => { select(C.sym, `us:${C.sym}`); showView('terminal'); } }, 'Open chart'), h('button.vbtn', { type: 'button', onclick: () => { setTab('paper'); } }, 'Paper ticket'),
      h('button.vbtn', { type: 'button', onclick: () => call('open:external', `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${d.cik}`).catch((e) => toast(e.message, 'error')) }, 'EDGAR page'))));
  // financials
  const f = C.fin?.data;
  setText(E.fin.meta, f?.source ? `SEC company facts · fetched ${fmtDateTime(f.source.fetchedAt)}${f.stale ? ' · STALE' : ''}` : '');
  if (C.err.fin || !f) mountKids(E.fin.body, C.err.fin ? h('div.rs-note.warn', C.err.fin) : h('div.vempty', 'Loading…'));
  else {
    const per = C.period;
    const ends = [...new Set(ROWS.flatMap(([k, , , der]) => seriesFor(f, k, der, per).map((x) => x.end)))].sort().slice(-8);
    const cellFor = (k, der, kind, end) => {
      const x = seriesFor(f, k, der, per).find((y) => y.end === end);
      if (!x) return h('td.num.dim', 'N/A');
      const tip = [x.tag && `tag ${x.tag}`, x.form && `${x.form} filed ${x.filed}`, x.accn && `accession ${x.accn}`, x.derived && `derived: ${x.method}`, x.restated && `restated (first reported ${fmtVal(x.firstReported, kind)})`].filter(Boolean).join(' · ');
      return h(`td.num${x.derived ? '.amb' : ''}${x.restated ? '.hi' : ''}`, { title: tip }, `${fmtVal(x.value, kind)}${x.derived ? '*' : ''}${x.restated ? 'ʳ' : ''}`);
    };
    const ttm = (k, kind) => { const t = f.concepts?.[k]?.ttm || f.derived?.[k]?.ttm; return t && t.value != null ? h('td.num', { title: `TTM: ${t.quarters?.length || 4} discrete quarters to ${t.end}${t.usesDerived ? ' (includes a derived Q4)' : ''}` }, fmtVal(t.value, kind)) : h('td.num.dim', { title: t?.reason || '' }, 'N/A'); };
    mountKids(E.fin.body,
      (f.notes || []).map((n) => h('div.rs-note.warn', n)),
      h('table.vt', h('thead', h('tr', h('th', per === 'annual' ? 'Fiscal year ending' : 'Quarter ending'), ...ends.map((e) => h('th', e)), h('th', 'TTM'))),
        h('tbody', ROWS.map(([k, label, kind, der]) => h('tr', h('td.l', { title: der ? 'computed by AXIOM from reported facts' : (f.concepts?.[k]?.tag ? `XBRL ${f.concepts[k].tag}` : '') }, label, der ? h('span.dim', ' (calc)') : null), ...ends.map((e) => cellFor(k, der, kind, e)),
          ['epsDiluted', 'cash', 'longTermDebt', 'equity', 'dilutedShares'].includes(k) ? h('td.num.dim', '—') : ttm(k, kind))))),
      h('div.rs-note', 'As reported in XBRL filings (US GAAP, USD). * = a fourth quarter derived as full year minus three reported quarters. ʳ = restated later (hover for the first reported value). N/A = not reported for that period; never filled in. TTM uses four contiguous discrete quarters only. Hover a value for its XBRL tag, form and accession number. No analyst estimates: those are licensed data AXIOM does not have.'));
  }
  // filings
  const fl = C.filings?.data;
  const keyForms = /^(10-K|10-Q|8-K|20-F|40-F|6-K|DEF 14A|S-1)(\/A)?$/;
  const rows = (Array.isArray(fl) ? fl : fl?.filings || []).filter((x) => C.forms === 'all' || keyForms.test(x.form)).slice(0, 120);
  setText(E.fil.meta, rows.length ? `${rows.length} shown · newest first · times are SEC acceptance times` : '');
  mountKids(E.fil.body, C.err.filings ? h('div.rs-note.warn', C.err.filings) : !fl ? h('div.vempty', 'Loading…') : h('table.vt', h('thead', h('tr', h('th', 'Form'), h('th', 'Accepted (UTC)'), h('th', 'Period'), h('th.l', 'Description'), h('th', ''))),
    h('tbody', rows.map((x) => h('tr', h(`td.sym${x.isAmendment ? '.amb' : ''}`, x.form), h('td.mut', x.acceptedAt ? fmtDateTime(Date.parse(x.acceptedAt)) : x.filingDate || 'N/A'), h('td.mut', x.reportDate || '—'), h('td.l.wrap', x.description || x.primaryDocument || ''),
      h('td', h('button.vbtn', { type: 'button', title: x.url, onclick: () => call('open:external', x.url).catch((e) => toast(e.message, 'error')) }, 'Open')))))));
  drawChart();
}
const kv = (k, v) => h('tr', h('td.l.mut', k), h('td.l', v));

// Revenue and net income bars (annual or quarterly, same period choice as the table). Missing = no bar.
function drawChart() {
  const E = V.els?.co; if (!E) return;
  const cv = E.canvas, box = E.chart.body, dpr = window.devicePixelRatio || 1;
  const W = box.clientWidth, H = box.clientHeight;
  if (!W || !H) return;
  cv.width = W * dpr; cv.height = H * dpr; cv.style.width = `${W}px`; cv.style.height = `${H}px`;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement);
  const col = (n, d) => (css.getPropertyValue(n).trim() || d);
  const f = V.co.fin?.data;
  g.font = '11px ui-monospace, Consolas, monospace'; g.fillStyle = col('--v-dim', '#6b7280');
  if (!f) { g.fillText(V.co.sym ? 'Loading…' : 'No company selected', 10, 20); return; }
  const per = V.co.period;
  const rev = seriesFor(f, 'revenue', false, per), ni = seriesFor(f, 'netIncome', false, per);
  const ends = [...new Set([...rev, ...ni].map((x) => x.end))].sort().slice(per === 'annual' ? -10 : -12);
  if (!ends.length) { g.fillText('No revenue or net income facts reported', 10, 20); return; }
  const val = (s, e) => { const x = s.find((y) => y.end === e); return x ? x.value : null; };
  const all = ends.flatMap((e) => [val(rev, e), val(ni, e)]).filter((v) => v != null);
  const hi = Math.max(0, ...all), lo = Math.min(0, ...all);
  const L = 56, R = 8, T = 18, B = 22, pw = W - L - R, ph = H - T - B;
  const y = (v) => T + ph * (1 - (v - lo) / (hi - lo || 1));
  g.strokeStyle = '#1c2027'; g.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const v = lo + ((hi - lo) * i) / 4, yy = Math.round(y(v)) + 0.5; g.beginPath(); g.moveTo(L, yy); g.lineTo(W - R, yy); g.stroke(); g.fillText(fmtBig(v, 1), 4, yy + 4); }
  const slot = pw / ends.length, bw = Math.max(3, Math.min(26, slot * 0.36));
  ends.forEach((e, i) => {
    const x0 = L + slot * i + slot / 2;
    const bar = (v, dx, c) => { if (v == null) return; g.fillStyle = c; const a = y(Math.max(0, v)), b = y(Math.min(0, v)); g.fillRect(x0 + dx, a, bw, Math.max(1, b - a)); };
    bar(val(rev, e), -bw - 1, col('--v-amber', '#f5a623'));
    const n = val(ni, e); bar(n, 1, n != null && n < 0 ? col('--v-dn', '#ea3943') : col('--v-up', '#16c784'));
    g.fillStyle = col('--v-dim', '#6b7280'); g.fillText(per === 'annual' ? e.slice(0, 4) : e.slice(2, 7), x0 - 16, H - 6);
  });
  g.fillStyle = col('--v-amber', '#f5a623'); g.fillRect(L, 4, 8, 8); g.fillStyle = col('--v-mut', '#9aa0a6'); g.fillText('Revenue', L + 12, 12);
  g.fillStyle = col('--v-up', '#16c784'); g.fillRect(L + 80, 4, 8, 8); g.fillStyle = col('--v-mut', '#9aa0a6'); g.fillText('Net income (red when a loss)', L + 92, 12);
}

// ------------------------------------------------------------------ Data sources tab
function buildData(p) { const prov = panel('Data sources and what they cover', '.eq-prov'), miss = panel('Not connected', '.eq-miss'); p.append(prov.el, miss.el); V.els.data = { prov, miss }; }
const CAP_LABEL = { liveTrades: 'Live trades', liveQuotes: 'Live quotes', consolidated: 'Consolidated (SIP)', historicalBars: 'Historical bars', rawBars: 'Unadjusted bars', corporateActions: 'Corporate actions', symbolLifecycle: 'Listings / delistings', exchangeStatus: 'Session / halts', depth: 'Order book depth', auctions: 'Auctions', options: 'Options', fundamentals: 'Fundamentals', news: 'News', paperOrders: 'Paper orders', live: 'Live trading', filings: 'Filings', filingText: 'Filing text / diff', ownership13F: '13F ownership', insiderForm4: 'Insider (Form 4)', estimates: 'Consensus estimates', funding: 'Funding', marketCaps: 'Market caps', sectors: 'Sectors' };
function renderData() {
  const E = V.els.data, pv = V.prov;
  if (!pv) { mountKids(E.prov.body, h('div.vempty', V.provErr || 'Loading…')); return; }
  const sm = pv.secmaster || {};
  setText(E.prov.meta, `security master: ${fmtNum(sm.total || 0, 0)} US instruments, ${fmtNum(sm.withCik || 0, 0)} with an SEC CIK${sm.alpacaAt ? `, listing ${fmtAge(sm.alpacaAt)} old` : ''}`);
  mountKids(E.prov.body, ...pv.providers.map((p) => h('div.eq-pv',
    h('div.eq-pvh', h(`span.eq-dot.${p.health.state}`), h('b', p.name), h('span.mut', ` ${p.modes.join(' · ')}`), h(`span.eq-st.${p.health.state}`, p.health.state.toUpperCase()), h('span.mut', p.health.detail)),
    h('div.rs-note', `${p.feed} · Limits: ${p.limits} · Terms: ${p.redistribution} · checked ${p.checked}`),
    h('div.eq-caps', Object.entries(p.caps).map(([k, c]) => h(`span.eq-cap.${c.v.replace(/\s+/g, '-')}`, { title: c.note || '' }, `${CAP_LABEL[k] || k}: ${c.v}`))))));
  mountKids(E.miss.body, h('table.vt', h('thead', h('tr', h('th', 'Data'), h('th.l', 'Why it is not shown'))), h('tbody', pv.missing.map((m) => h('tr', h('td.l', m.what), h('td.l.wrap.mut', m.why))))));
}

// ------------------------------------------------------------------ paper tab (shared stock desk UI)
function buildPaper(p) { p.classList.add('mk-stocks'); buildStocks(p, () => mark('paper')); }

// ------------------------------------------------------------------ lifecycle
const RENDER = { mkt: renderMkt, co: renderCo, paper: renderStocks, data: renderData };
function mark(...tabs) { for (const t of tabs) V.dirty.add(t); if (V.visible) schedule(); }
const schedule = perFrame(() => { if (!V.visible || !V.dirty.has(V.tab)) return; V.dirty.delete(V.tab); try { RENDER[V.tab](); } catch (e) { console.error('[equities]', e); } });
function timer(fn, ms) { V.timers.push(setInterval(fn, ms)); }
function stopTimers() { V.timers.forEach(clearInterval); V.timers = []; }
function enter(tab) {
  stopTimers();
  if (tab === 'mkt') { pollStatus(); timer(pollStatus, 5000); }
  if (tab === 'paper') { pollStocks(); timer(() => pollStocks(), 3000); }
  if (tab === 'data') { pollProviders(); timer(pollProviders, 15000); }
  timer(() => mark(V.tab), 5000);
}
function setTab(tab, saved = false) {
  if (!TABS.some(([id]) => id === tab) || !V.els) { if (TABS.some(([id]) => id === tab)) V.tab = tab; return; }
  V.tab = tab;
  V.els.tabs.forEach((b) => b.classList.toggle('on', b.dataset.v === tab));
  V.els.panes.forEach((p, id) => p.classList.toggle('on', id === tab));
  if (!saved) uiSet('view:equities:tab', tab);
  if (V.visible) enter(tab);
  mark(tab);
}
function mount(root) {
  const wrap = h('div.vw.eq'); root.appendChild(wrap);
  const tabs = TABS.map(([id, label]) => h('button', { type: 'button', dataset: { v: id }, onclick: () => setTab(id) }, label));
  const note = h('span.vw-note', 'STOCKS · US equities · paper only');
  const body = h('div.vw-body');
  V.els = { tabs, panes: new Map() };
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'EQTY'), h('nav.vw-tabs', tabs), note), body);
  for (const [id] of TABS) { const p = h(`div.vw-pane.eq-${id}`); V.els.panes.set(id, p); body.appendChild(p); }
  buildMkt(V.els.panes.get('mkt')); buildCo(V.els.panes.get('co')); buildPaper(V.els.panes.get('paper')); buildData(V.els.panes.get('data'));
  setTab(V.tab, true);
  uiGet('view:equities:tab', null).then((t) => { if (t && !V.picked) setTab(t, true); });
  uiGet('view:equities:co', null).then((s) => { if (s && !V.co.sym && /^[A-Z]{1,5}(\.[A-Z])?$/.test(s)) openCompany(s).catch(() => {}); });
}
function show() { V.visible = true; enter(V.tab); mark(V.tab); }
function hide() { V.visible = false; stopTimers(); }

registerView({ id: 'equities', title: 'EQUITIES', mount, show, hide, tab: (t) => { V.picked = true; setTab(t); }, tabs: TABS.map(([id]) => id) });
