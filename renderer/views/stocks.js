// MARKETS > Stocks: US stock watchlist (Alpaca data), market session, and the stock paper book with its
// own order ticket. Paper only; automatic trading is off for stocks until a strategy passes a stock retest.
import { h, mountKids, setText, fmtPx, fmtNum, fmtUsd, fmtAge, fmtDateTime, select, showView, toast } from '../ui/core.js';

async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
const S = { st: null, err: null, els: null, onChange: () => {}, t: { sym: '', side: 'buy', qty: '', type: 'market', px: '', tif: 'day' }, busy: false, last: null };
const sign = (v, d = 2) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${fmtNum(v, d)}`);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : 'mut');
const until = (ms) => { const m = Math.max(0, Math.round((ms - Date.now()) / 60e3)); return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`; };

export function buildStocks(pane, onChange) {
  S.onChange = onChange;
  const mk = (title, extra = '') => { const meta = h('span.vp-meta'), body = h('div.vp-b'); return { el: h(`section.vp${extra}`, h('header.vp-h', h('span.vp-t', title), meta), body), body, meta }; };
  const bar = h('section.vp.st-bar'); const barBody = h('div.fl-ctl'); bar.appendChild(barBody);
  const watch = mk('Watchlist', '.st-watch');
  const ticket = mk('Paper order ticket', '.st-ticket');
  const book = mk('Stock paper book', '.st-book');
  pane.append(bar, watch.el, ticket.el, book.el);
  S.els = { barBody, watch, ticket, book };
  buildTicket();
  buildWatchEditor();
}

// Watchlist editing lives in elements built ONCE. The panel refreshes every few seconds; rebuilding the
// inputs on each refresh used to wipe what was being typed and drop focus, so nothing could be saved.
export function normalizeList(text) { return [...new Set(String(text || '').toUpperCase().split(/[\s,;]+/).filter(Boolean))]; }
export function addToList(list, text) { return normalizeList([...list, ...normalizeList(text)].join(' ')); }
export function removeFromList(list, sym) { return list.filter((s) => s !== sym); }
async function saveWatch(list, okMsg) {
  try {
    const r = await call('stocks:watchlist', { list });
    if (!r.ok) { toast(r.reason, 'error'); return false; }
    if (okMsg) toast(okMsg, 'info', 2500);
    return true;
  } catch (err) { toast(err.message, 'error'); return false; } finally { pollStocks(); }
}
function current() { return (S.st && S.st.watchlist ? S.st.watchlist.map((r) => r.sym) : []); }
function buildWatchEditor() {
  const E = S.els;
  E.watchMsg = h('div');
  E.watchTable = h('div');
  E.addIn = h('input', { type: 'text', placeholder: 'Add ticker, e.g. TSLA', spellcheck: 'false', style: 'width:220px' });
  const add = async () => {
    const add = normalizeList(E.addIn.value);
    if (!add.length) return;
    const next = addToList(current(), add.join(' '));
    if (await saveWatch(next, `Added ${add.join(', ')} to the watchlist`)) E.addIn.value = '';
  };
  E.addIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  E.addBtn = h('button.vbtn.pri', { type: 'button', onclick: add }, '+ Add');
  E.wlIn = h('input', { type: 'text', spellcheck: 'false', style: 'width:100%' });
  E.wlIn.addEventListener('input', () => { E.wlIn.dataset.dirty = '1'; });
  E.wlIn.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    if (await saveWatch(normalizeList(E.wlIn.value), 'Watchlist saved')) delete E.wlIn.dataset.dirty;
  });
  E.wlIn.addEventListener('blur', () => { delete E.wlIn.dataset.dirty; });
  E.watchEditor = h('div.st-wedit',
    h('div.st-wadd', E.addIn, E.addBtn, h('span.mut', `up to 30 stocks (free-plan live limit)`)),
    h('div.rs-note', 'Or edit the whole list (space or comma separated) and press Enter:'), E.wlIn,
    h('div.rs-note', 'Change is against the previous close. On the free plan live prices come from the IEX exchange only, so they can lag the full market on quiet stocks. Trades do not say which side was the aggressor.'));
  mountKids(E.watch.body, E.watchMsg, E.watchTable, E.watchEditor);
}
export async function pollStocks() {
  try { S.st = await call('stocks:status'); S.err = null; } catch (e) { S.err = e.message; }
  S.onChange();
}

function buildTicket() {
  const T = S.t, E = S.els;
  const inp = (k, ph, w = 80) => { const i = h('input', { type: 'text', value: T[k], placeholder: ph, spellcheck: 'false', style: `width:${w}px` }); i.addEventListener('input', () => { T[k] = i.value; S.armed = false; }); return i; };
  const segBtns = (k, opts) => h('span.vseg', opts.map(([v, l]) => { const b = h('button', { type: 'button', class: T[k] === v ? 'on' : '', onclick: () => { T[k] = v; S.armed = false; b.parentNode.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); } }, l); return b; }));
  E.symIn = inp('sym', 'AAPL', 70);
  E.qtyIn = inp('qty', 'shares', 70);
  E.pxIn = inp('px', 'limit / stop price', 140);
  E.submit = h('button.vbtn.pri', { type: 'button', onclick: submit }, 'Place paper order');
  E.result = h('div.rs-note');
  mountKids(E.ticket.body,
    h('div.st-form',
      h('label', 'Symbol', E.symIn), h('label', 'Side', segBtns('side', [['buy', 'Buy'], ['sell', 'Sell / short']])),
      h('label', 'Shares', E.qtyIn), h('label', 'Type', segBtns('type', [['market', 'Market'], ['limit', 'Limit'], ['stop', 'Stop']])),
      h('label', 'Price', E.pxIn), h('label', 'Good for', segBtns('tif', [['day', 'Today'], ['gtc', 'Until cancelled']])),
      E.submit),
    E.result,
    h('div.rs-note', 'Paper only: nothing is sent to Alpaca or any broker. Orders fill only while the US market is open (09:30–16:00 New York); an order placed while it is closed waits for the open and pays any gap. Buys fill at the ask, sells at the bid. Longs are paid in cash; shorts need an easy-to-borrow stock and 150% of their value set aside, and pay a borrow fee. Sells pay the SEC fee and FINRA TAF (estimated rates).'));
}
async function submit() {
  const T = S.t, E = S.els;
  const o = { sym: T.sym.trim().toUpperCase(), side: T.side, qty: Math.floor(Number(T.qty)), type: T.type, tif: T.tif };
  if (T.type === 'limit') o.limitPx = Number(T.px);
  if (T.type === 'stop') o.stopPx = Number(T.px);
  S.busy = true;
  try {
    const r = await call('stocks:order', o);
    S.last = r;
    setText(E.result, r.ok ? `Order ${r.order.id} placed: ${o.side} ${o.qty} ${o.sym} ${o.type}.${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}` : `Refused: ${r.reason}`);
    E.result.classList.toggle('warn', !r.ok || r.warnings.length > 0);
  } catch (e) { setText(E.result, `Refused: ${e.message}`); E.result.classList.add('warn'); }
  S.busy = false;
  pollStocks();
}

export function renderStocks() {
  const E = S.els, st = S.st;
  if (!E) return;
  if (!st) { mountKids(E.watchMsg, h('div.vempty', S.err || 'Loading…')); mountKids(E.watchTable); E.watchEditor.hidden = true; return; }
  const ses = st.session;
  const sesText = ses.state === 'open' ? `Market open${ses.early ? ` (early close: ${ses.early})` : ''} · closes in ${until(ses.closeMs)}` : `Market ${ses.state === 'closed' ? 'closed' : ses.reason} (${ses.reason})${ses.nextOpenMs ? ` · opens in ${until(ses.nextOpenMs)}, ${fmtDateTime(ses.nextOpenMs)}` : ''}`;
  const v = st.venue || {};
  mountKids(E.barBody,
    h('span.vp-t', 'US stocks'),
    h(`span.st-ses.${ses.state === 'open' ? 'up' : 'mut'}`, sesText),
    h('span.mut', st.configured ? `Alpaca ${String(v.feed || 'iex').toUpperCase()} ${v.live ? 'connected' : 'connecting…'}${v.error ? ` · ${v.error}` : ''}${st.listing.ok ? ` · ${fmtNum(st.listing.count, 0)} stocks listed` : st.listing.error ? ` · list failed: ${st.listing.error}` : ''}` : ''),
    h('span.mut', 'Automatic trading: off for stocks'));
  if (!st.configured) {
    mountKids(E.watchMsg,
      h('div.rs-note.warn', 'No Alpaca keys yet. Stock prices come from Alpaca\'s free market-data plan: create a free account at alpaca.markets, make an API key pair (paper trading keys are fine), and enter both in Settings › API keys.'),
      h('button.vbtn', { type: 'button', onclick: () => showView('settings') }, 'Open Settings'),
      h('div.rs-note', 'Until then no stock prices are shown and the stock ticket cannot fill.'));
    mountKids(E.watchTable);
    E.watchEditor.hidden = true;
  } else {
    mountKids(E.watchMsg);
    E.watchEditor.hidden = false;
    // Only refresh the bulk box when it is not being edited.
    if (document.activeElement !== E.wlIn && !E.wlIn.dataset.dirty) E.wlIn.value = st.watchlist.map((r) => r.sym).join(' ');
    mountKids(E.watchTable,
      h('table.vt', h('thead', h('tr', h('th', 'Symbol'), h('th', 'Last'), h('th', 'Change'), h('th', 'Bid'), h('th', 'Ask'), h('th', 'Age'), h('th', 'Short'), h('th', ''))),
        h('tbody', st.watchlist.length ? st.watchlist.map((r) => h('tr',
          h('td.sym', { title: r.name || '' }, r.sym), h('td.num', r.p != null ? fmtPx(r.p) : '—'), h(`td.num.${cls(r.change)}`, r.change != null ? `${sign(r.change)}%` : '—'),
          h('td.num.mut', r.bid != null ? fmtPx(r.bid) : '—'), h('td.num.mut', r.ask != null ? fmtPx(r.ask) : '—'), h('td.num.mut', r.t ? fmtAge(r.t) : '—'),
          h('td.mut', r.shortable == null ? '?' : r.shortable ? (r.easyToBorrow ? 'yes' : 'hard') : 'no'),
          h('td', h('button.vbtn', { type: 'button', onclick: () => { S.t.sym = r.sym; S.els.symIn.value = r.sym; } }, 'Ticket'), ' ', h('button.vbtn', { type: 'button', onclick: () => { select(r.sym, `us:${r.sym}`); showView('terminal'); } }, 'Chart'), ' ',
            h('button.vbtn.bad', { type: 'button', title: `Remove ${r.sym} from the watchlist`, 'aria-label': `Remove ${r.sym}`, onclick: () => saveWatch(removeFromList(current(), r.sym), `Removed ${r.sym}`) }, '×')))) : [h('tr', h('td.mut', { colSpan: 8 }, 'Watchlist is empty. Add a ticker below.'))])));
  }
  const b = st.book;
  mountKids(E.book.body,
    h('div.vstats',
      h('div.vstat', h('span', 'Equity'), h('b', fmtUsd(b.equity, 2)), h('small', `started at ${fmtUsd(b.startCash, 0)}`)),
      h('div.vstat', h('span', 'Today'), h(`b.${cls(b.dayPnl)}`, fmtUsd(b.dayPnl, 2)), h('small', b.dailyStop ? 'daily loss limit hit: closing orders only' : `limit −${b.cfg.dailyLossPct}%`)),
      h('div.vstat', h('span', 'Free cash'), h('b', fmtUsd(b.freeCash, 2)), h('small', `cash ${fmtUsd(b.cash, 2)}`)),
      h('div.vstat', h('span', 'Day trades (5 sessions)'), h('b', String(b.dayTrades5)), h('small', b.equity < b.cfg.pdtEquity ? 'a 4th would flag a live margin account' : 'over $25k: no PDT limit'))),
    h('table.vt', h('thead', h('tr', h('th', 'Position'), h('th', 'Shares'), h('th', 'Avg'), h('th', 'Last'), h('th', 'Value'), h('th', 'Unrealized'), h('th', ''))),
      h('tbody', b.positions.length ? b.positions.map((p) => h('tr', h('td.sym', p.sym), h(`td.num.${p.qty > 0 ? 'up' : 'dn'}`, String(p.qty)), h('td.num', fmtPx(p.avg)), h('td.num', p.px != null ? fmtPx(p.px) : '—'), h('td.num', p.value != null ? fmtUsd(p.value, 2) : '—'), h(`td.num.${cls(p.unrealized)}`, p.unrealized != null ? fmtUsd(p.unrealized, 2) : '—'),
        h('td', h('button.vbtn', { type: 'button', onclick: async () => { const r = await call('stocks:close', { sym: p.sym }).catch((e) => ({ ok: false, reason: e.message })); if (!r.ok) toast(r.reason, 'error'); pollStocks(); } }, 'Close')))) : [h('tr', h('td.mut', { colSpan: 7 }, 'No stock positions.'))])),
    h('table.vt', h('thead', h('tr', h('th', 'Open order'), h('th', 'Side'), h('th', 'Shares'), h('th', 'Type'), h('th', 'Price'), h('th', 'Good for'), h('th', ''))),
      h('tbody', b.orders.length ? b.orders.map((o) => h('tr', h('td.sym', `${o.id} ${o.sym}`), h(`td.${o.side === 'buy' ? 'up' : 'dn'}`, o.side), h('td.num', String(o.qty)), h('td', o.type), h('td.num', o.limitPx ? fmtPx(o.limitPx) : o.stopPx ? fmtPx(o.stopPx) : 'market'), h('td.mut', o.tif === 'day' ? 'today' : 'until cancelled'),
        h('td', h('button.vbtn', { type: 'button', onclick: async () => { const r = await call('stocks:cancel', { id: o.id }).catch((e) => ({ ok: false, reason: e.message })); if (r && r.ok === false) toast(`Cancel failed: ${r.reason || 'refused'}`, 'error'); pollStocks(); } }, 'Cancel')))) : [h('tr', h('td.mut', { colSpan: 7 }, 'No open orders.'))])),
    h('table.vt', h('thead', h('tr', h('th', 'Fill'), h('th', 'Side'), h('th', 'Shares'), h('th', 'Price'), h('th', 'Fees'), h('th', 'Realized'))),
      h('tbody', b.fills.length ? b.fills.slice(0, 15).map((f) => h('tr', h('td.mut', `${fmtDateTime(f.t)} ${f.sym}`), h(`td.${f.side === 'buy' ? 'up' : 'dn'}`, f.side), h('td.num', String(f.qty)), h('td.num', fmtPx(f.px)), h('td.num.mut', fmtUsd(f.fees, 2)), h(`td.num.${cls(f.realized)}`, f.realized ? fmtUsd(f.realized, 2) : '—'))) : [h('tr', h('td.mut', { colSpan: 6 }, 'No fills yet.'))])));
  setText(E.book.meta, 'paper · separate from the crypto books');
  setText(E.ticket.meta, S.busy ? 'placing…' : '');
}
