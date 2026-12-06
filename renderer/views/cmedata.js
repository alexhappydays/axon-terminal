// RESEARCH > CME data: 1-minute CME futures history from Databento (engine/market/databento.js).
// Downloads cost money on the user's Databento account, so the flow is: check the price (downloads
// nothing) -> the person presses "Buy and download for $X" -> presses it again to confirm. The app
// never starts a paid download by itself, and an approval only covers the price it was shown.
import { h, mountKids, setText, fmtNum, fmtUsd, fmtAge, fmtDateTime, showView } from '../ui/core.js';

async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
const S = { st: null, err: null, busy: false, armed: false, at: 0, els: null, onChange: () => {} };

export function buildCme(pane, onChange) {
  S.onChange = onChange;
  pane.classList.add('rs-two');
  const mk = (title) => { const meta = h('span.vp-meta'), body = h('div.vp-b'); return { el: h('section.vp', h('header.vp-h', h('span.vp-t', title), meta), body), body, meta }; };
  const main = mk('CME 1-minute history · Databento GLBX.MDP3');
  const side = mk('What this is');
  pane.append(main.el, side.el);
  S.els = { main, side };
  mountKids(side.body,
    h('div.rs-note', 'Databento sells exchange data; it has no crypto-exchange feeds. What it has for 16 years is CME futures (from June 2010). This pulls 1-minute bars for CME Bitcoin and Ether futures (from their launches: Bitcoin Dec 2017, Ether 2021) and the macro markets crypto trades against: S&P 500, Nasdaq-100, 10-year and 30-year Treasuries, the euro (dollar proxy; the dollar index trades on ICE, not CME), gold and crude.'),
    h('div.rs-note', 'Each market is the most-traded contract of the day (volume roll). Prices are not back-adjusted, so roll days show the gap between contracts; every bar keeps the contract it came from. Minutes with no trades have no bar.'),
    h('div.rs-note', 'Cost: Databento bills per byte on your account. "Check price" asks Databento for the exact price and downloads nothing. A download only starts when you press Buy and then Confirm, and only for the price shown, checked within the last hour. Years already downloaded are skipped.'),
    h('div.rs-note', 'Your key is entered in Settings › API keys and is only sent to Databento.'));
}

async function refresh() {
  try { S.st = await call('databento:status'); S.err = null; } catch (e) { S.err = e.message; }
  S.at = Date.now();
  S.onChange();
}
async function estimate() {
  S.busy = true; S.armed = false; S.err = null; S.onChange();
  try { const r = await call('databento:estimate'); if (!r.ok) S.err = r.reason; } catch (e) { S.err = e.message; }
  S.busy = false;
  await refresh();
}
async function buy(usd) {
  if (!S.armed) { S.armed = true; S.onChange(); return; }
  S.armed = false; S.busy = true; S.onChange();
  try { const r = await call('databento:download', { approvedUsd: usd }); if (!r.ok) S.err = r.reason; } catch (e) { S.err = e.message; }
  S.busy = false;
  await refresh();
}
async function cancel() { try { await call('databento:cancel'); } catch (e) { S.err = e.message; } await refresh(); }

export function renderCme() {
  const E = S.els;
  if (!E) return;
  const st = S.st;
  const running = !!(st && st.job && st.job.running);
  if (!st || Date.now() - S.at > (running ? 2000 : 15000)) { if (!S.pending) { S.pending = true; refresh().finally(() => { S.pending = false; }); } }
  if (running && !S.poll) S.poll = setInterval(() => { if (!S.st?.job?.running) { clearInterval(S.poll); S.poll = null; } refresh(); }, 2000);
  if (!st) { mountKids(E.main.body, h('div.vempty', S.err || 'Loading…')); return; }
  const q = st.quote && !st.quote.expired ? st.quote : null;
  const price = new Map((q?.items || []).map((x) => [x.root, x]));
  const actions = [];
  if (!st.configured) actions.push(h('div.rs-note.warn', 'No Databento key yet. Add it in Settings › API keys, then come back here.'), h('button.vbtn', { type: 'button', onclick: () => showView('settings') }, 'Open Settings'));
  else if (running) actions.push(h('button.vbtn', { type: 'button', onclick: cancel }, 'Stop download'));
  else {
    actions.push(h('button.vbtn', { type: 'button', disabled: S.busy, onclick: estimate }, S.busy ? 'Asking Databento…' : q ? 'Check price again' : 'Check price'));
    if (q && q.totalUsd >= 0 && q.items.some((x) => x.usd != null)) {
      const usd = Math.ceil(q.totalUsd * 100) / 100;
      actions.push(h(`button.vbtn${S.armed ? '.pri' : ''}`, { type: 'button', disabled: S.busy, onclick: () => buy(usd) }, S.armed ? `Confirm: charge up to ${fmtUsd(usd, 2)} to your Databento account` : `Buy and download for ${fmtUsd(usd, 2)}`));
      if (S.armed) actions.push(h('button.vbtn', { type: 'button', onclick: () => { S.armed = false; S.onChange(); } }, 'Cancel'));
    }
  }
  const j = st.job;
  mountKids(E.main.body,
    h('div.vstats',
      h('div.vstat', h('span', 'Price for everything below'), h('b', q ? fmtUsd(q.totalUsd, 2) : '—'), h('small', q ? `checked ${fmtAge(q.at)} ago · data to ${q.end}${q.unpriced ? ` · ${q.unpriced} market(s) could not be priced` : ''}` : st.quote?.expired ? 'price check expired; check again' : 'not checked yet')),
      h('div.vstat', h('span', 'Download'), h('b', j ? (j.running ? `${j.done}/${j.total}` : j.cancelled ? 'stopped' : 'finished') : '—'), h('small', j ? `${fmtNum(j.rows, 0)} bars${j.current ? ` · now ${j.current}` : ''}${j.errors.length ? ` · ${j.errors.length} errors` : ''}${j.finishedAt ? ` · ${fmtDateTime(j.finishedAt)}` : ''}` : 'nothing downloaded in this session'))),
    h('div.fl-ctl', actions),
    S.err ? h('div.rs-note.warn', S.err) : null,
    h('table.vt', h('thead', h('tr', h('th', 'Market'), h('th', 'Symbol'), h('th', 'From'), h('th', 'Years on disk'), h('th', 'Price'))),
      h('tbody', st.markets.map((m) => { const p = price.get(m.root); return h('tr', h('td', m.label), h('td.sym', m.symbol), h('td.mut', m.from), h('td.num', m.have.length ? `${m.have.length} (${m.have[0]}–${m.have[m.have.length - 1]})` : '0'), h(`td.num${p?.error ? '.dn' : ''}`, p ? (p.error ? 'not available' : fmtUsd(p.usd, 2)) : '—')); }))),
    j && j.errors.length ? h('div.rs-note.warn', j.errors.slice(-5).map((e) => `${e.chunk}: ${e.error}`).join(' · ')) : null,
    h('div.rs-note', `Saved to ${st.folder} as one gzipped CSV per market and year (t_ms, open, high, low, close, volume, contract).`));
  setText(E.main.meta, st.configured ? 'key set' : 'no key');
}
