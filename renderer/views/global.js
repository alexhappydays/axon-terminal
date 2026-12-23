// GLOBAL mode: cross-asset context side by side without mixing order systems. Equity proxies and crypto
// prices are shown with their own sources and times; nothing here can place an order. Session clocks say
// which markets are trading, so a weekend crypto move is never read against a stale stock price.
import { h, mountKids, setText, state, bus, fmtPx, fmtNum, fmtBig, fmtAge, fmtDateTime, registerView, perFrame, showView, listViews } from '../ui/core.js';
import { sessionText } from './equities.js';

async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
const G = { visible: false, els: null, st: null, err: null, timers: [] };
const sign = (v, d = 2) => (v == null ? 'N/A' : `${v >= 0 ? '+' : ''}${fmtNum(v, d)}`);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : 'mut');
const arrow = (v) => (v > 0 ? '▲ ' : v < 0 ? '▼ ' : '');
const panel = (title, extra = '') => { const meta = h('span.vp-meta'), body = h('div.vp-b'); return { el: h(`section.vp${extra}`, h('header.vp-h', h('span.vp-t', title), meta), body), body, meta }; };

async function poll() { try { G.st = await call('stocks:status'); G.err = null; } catch (e) { G.err = e.message; } draw(); }
const draw = perFrame(() => { if (G.visible) render(); });

function render() {
  const E = G.els, st = G.st;
  // Sessions
  const ses = st?.session;
  mountKids(E.ses.body, h('table.vt', h('tbody',
    h('tr', h('td.l', 'US equities (NYSE / Nasdaq)'), h(`td.l.${ses?.state === 'open' ? 'up' : 'mut'}`, ses ? sessionText(ses) : (G.err || 'Loading…'))),
    h('tr', h('td.l', 'Crypto (Hyperliquid, Coinbase, Kraken, Binance.US)'), h('td.l.up', 'Trades 24/7')),
    h('tr', h('td.l', 'CME futures'), h('td.l.mut', 'No live CME feed: history only, from Databento downloads (Research › CME data)')))),
    h('div.rs-note', 'Compare moves only over hours when both markets were trading: equity prices do not change on weekends and holidays, crypto prices do.'));
  // Equity proxies
  const c = st?.context || {};
  setText(E.eq.meta, c.t ? `Alpaca IEX · updated ${fmtAge(c.t)} ago` : '');
  mountKids(E.eq.body, !st ? h('div.vempty', G.err || 'Loading…') : !st.configured ? h('div.rs-note.warn', 'No Alpaca keys: add them in Settings › API keys to see US equity proxies.') :
    h('table.vt', h('thead', h('tr', h('th', 'Proxy'), h('th.l', 'Tracks'), h('th', 'Last'), h('th', 'vs prev close'), h('th', 'Trade time'))),
      h('tbody', (c.rows || []).map((r) => h('tr', h('td.sym', r.sym), h('td.l.mut', r.label), h('td.num', r.p != null ? fmtPx(r.p) : 'N/A'), h(`td.num.${cls(r.change)}`, r.change != null ? `${arrow(r.change)}${sign(r.change)}%` : 'N/A'), h('td.mut', r.t ? fmtDateTime(r.t) : 'N/A'))))));
  // Crypto
  const px = state.px || {}, ctx = state.ctx || {}, g = state.global;
  const rows = ['BTC', 'ETH', 'SOL'].map((a) => { const p = px[a], cx = ctx[a]; const prev = cx && +cx.prevDayPx; return { a, p: p?.p, t: p?.t, chg: p && prev ? (p.p / prev - 1) * 100 : null }; });
  setText(E.cr.meta, 'Hyperliquid perp mids · change vs 24h ago');
  mountKids(E.cr.body, h('table.vt', h('thead', h('tr', h('th', 'Asset'), h('th', 'Mid'), h('th', '24h'), h('th', 'Age'))),
    h('tbody', rows.map((r) => h('tr', h('td.sym', r.a), h('td.num', r.p ? fmtPx(r.p) : 'N/A'), h(`td.num.${cls(r.chg)}`, r.chg != null ? `${arrow(r.chg)}${sign(r.chg)}%` : 'N/A'), h('td.mut', r.t ? fmtAge(r.t) : 'N/A'))))),
    g && !g.unavailable && g.mcapUsd ? h('div.rs-note', `Total crypto market cap ${fmtBig(g.mcapUsd)} (CoinGecko${g.t ? `, ${fmtDateTime(g.t)}` : ''}).`) : null);
  // Not available
  mountKids(E.gap.body, h('div.rs-note', 'Not shown because AXIOM has no source for them yet: Treasury yields and the yield curve, the dollar index, VIX, official macro releases with vintages (FRED/ALFRED), and cross-asset correlations on synchronized timestamps. They are next on the build list (see the Data sources tab in STOCKS mode).'),
    h('button.vbtn', { type: 'button', onclick: () => { showView('equities'); listViewTab('data'); } }, 'Data sources'));
}
function listViewTab(t) { const v = listViews().find((x) => x.id === 'equities'); try { v?.tab?.(t); } catch (e) { console.error(e); } }

function mount(root) {
  const wrap = h('div.vw.gl'); root.appendChild(wrap);
  const body = h('div.vw-body'), pane = h('div.vw-pane.on.gl-grid');
  body.appendChild(pane);
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'GLBL'), h('span.vw-title', 'Global context'), h('span.vw-note', 'GLOBAL · cross-asset · display only, no orders')), body);
  const ses = panel('Market sessions', '.gl-ses'), eq = panel('US equity proxies', '.gl-eq'), cr = panel('Crypto majors', '.gl-cr'), gap = panel('Not connected yet', '.gl-gap');
  pane.append(ses.el, eq.el, cr.el, gap.el);
  G.els = { ses, eq, cr, gap };
  bus.on('px', draw);
}
function show() { G.visible = true; poll(); G.timers.push(setInterval(poll, 10000)); }
function hide() { G.visible = false; G.timers.forEach(clearInterval); G.timers = []; }

registerView({ id: 'global', title: 'GLOBAL', mount, show, hide });
