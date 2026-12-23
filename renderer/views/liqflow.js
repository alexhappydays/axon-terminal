// MARKETS > Liquidity (LIQ, Task 01) and MARKETS > Footprint (FLOW, Task 03).
// Both read one watched market from the engine (engine/market/liqwatch.js): real order-book snapshots
// and real trades only. History starts when the tab is opened; nothing before that is drawn, stale
// snapshots are hatched, gaps are left empty, and wall / absorption marks are labelled as candidates.
import { h, mountKids, setText, fmtPx, fmtNum, fmtUsd, fmtBig, fmtAge, fmtTime, state } from '../ui/core.js';

const MIN = 60e3;
async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, hh = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hh * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: hh };
}
// Perceptual ramp for resting liquidity (dark navy -> teal -> yellow), by position 0..1 on a log scale.
const RAMP = [[12, 18, 45], [24, 64, 120], [26, 128, 150], [60, 190, 150], [190, 220, 90], [255, 236, 110]];
function ramp(x) {
  const v = Math.max(0, Math.min(1, x)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(v)), f = v - i;
  const a = RAMP[i], b = RAMP[i + 1];
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * f)},${Math.round(a[1] + (b[1] - a[1]) * f)},${Math.round(a[2] + (b[2] - a[2]) * f)})`;
}
function seg(options, value, onPick) {
  const btns = options.map(([v, label]) => h('button', { type: 'button', dataset: { v }, class: v === value ? 'on' : '', onclick: () => { btns.forEach((b) => b.classList.toggle('on', b === btn(v))); onPick(v); } }, label));
  const btn = (v) => btns.find((b) => b.dataset.v === v);
  return { el: h('span.vseg', btns) };
}
function panel(title, cls = '') {
  const t = h('span.vp-t', title), meta = h('span.vp-meta'), body = h('div.vp-b.noscroll');
  return { el: h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', t, meta), body), body, meta, title: t };
}
const VENUES = [['hl', 'Hyperliquid'], ['cb', 'Coinbase'], ['kr', 'Kraken'], ['bus', 'Binance.US']];
function keyFor(venue, asset) {
  if (venue === 'hl') return `hl:${asset}`;
  const u = (state.universe || []).find((x) => x.asset === asset || x.asset === asset.replace(/^k/, ''));
  const m = u?.venues?.[venue];
  return m ? `${venue}:${m}` : null;
}

// ================================================================== shared watch
const W = { venue: 'hl', asset: null, res: 'fine', key: null, err: null, users: new Set() };
async function ensureWatch(who) {
  W.users.add(who);
  if (!W.asset) W.asset = state.selected?.asset || 'BTC';
  const key = keyFor(W.venue, W.asset);
  if (!key) { W.key = null; W.err = `${W.asset} is not listed on ${VENUES.find((v) => v[0] === W.venue)[1]}`; return; }
  if (W.key !== key) { L.cols = []; L.cursor = 0; }
  W.key = key;
  try { const r = await call('liq:watch', { key, res: W.res }); W.err = r && r.error ? r.error : null; } catch (e) { W.err = e.message; }
}
function releaseWatch(who) {
  W.users.delete(who);
  if (!W.users.size) call('liq:watch', { key: null }).catch(() => {});
}

// ================================================================== LIQUIDITY HEATMAP
const L = { cols: [], cursor: 0, snap: null, reachBps: null, windowMin: 10, hover: null, at: 0, err: null, els: null };
export function buildLiq(pane, onChange) {
  const input = h('input', { type: 'text', value: state.selected?.asset || 'BTC', spellcheck: 'false', title: 'Asset (Hyperliquid name). Enter to apply.' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { W.asset = input.value.trim().toUpperCase(); ensureWatch('liq').then(onChange); } });
  const venue = seg(VENUES, W.venue, (v) => { W.venue = v; ensureWatch('liq').then(onChange); });
  const res = seg([['fine', 'Fine'], ['coarse', 'Wide']], W.res, (v) => { W.res = v; L.cols = []; L.cursor = 0; ensureWatch('liq').then(onChange); });
  const win = seg([['5', '5m'], ['10', '10m'], ['30', '30m'], ['60', '60m']], String(L.windowMin), (v) => { L.windowMin = +v; onChange(); });
  const status = h('span.vp-meta');
  const bar = h('section.vp.lq-bar', h('div.fl-ctl', h('span.vp-t', 'Liquidity heatmap'), h('label.mut', 'Asset ', input), venue.el, h('span.mut', 'Range'), res.el, h('span.mut', 'Window'), win.el, status));
  const map = panel('Resting liquidity by price and time · trade bubbles = executions', 'lq-map');
  const cv = h('canvas.vcv');
  const tip = h('div.lq-tip');
  map.body.append(cv, tip);
  const side = panel('Now', 'lq-side');
  const sideBody = h('div.lq-sb');
  side.body.classList.remove('noscroll');
  side.body.appendChild(sideBody);
  pane.append(bar, map.el, side.el);
  new ResizeObserver(onChange).observe(cv);
  cv.addEventListener('mousemove', (e) => { const r = cv.getBoundingClientRect(); L.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; onChange(); });
  cv.addEventListener('mouseleave', () => { L.hover = null; tip.style.display = 'none'; onChange(); });
  L.els = { input, status, map, cv, tip, side, sideBody };
}
export function enterLiq(onChange) { if (L.els) L.els.input.value = W.asset || state.selected?.asset || 'BTC'; return ensureWatch('liq').then(onChange); }
export function leaveLiq() { releaseWatch('liq'); }
export async function pollLiq() {
  if (!W.key) return;
  try {
    const r = await call('liq:heatmap', { key: W.key, since: L.cursor });
    if (!r.ok) { L.err = r.reason; return; }
    L.err = r.error || null;
    for (const c of r.columns) L.cols.push(c);
    if (L.cols.length > 1800) L.cols.splice(0, L.cols.length - 1800);
    L.cursor = r.cursor; L.snap = r.snapshot; L.status = r; L.at = Date.now();
  } catch (e) { L.err = e.message; }
}
export function renderLiq() {
  const E = L.els;
  if (!E) return;
  const r = L.status;
  setText(E.status, W.err ? W.err : !W.key ? '' : `${W.key} · ${L.cols.length} snapshots${r?.startedAt ? ` since ${fmtTime(r.startedAt)} UTC` : ''}${L.snap?.src ? ` · ${L.snap.src}` : ''}${L.err ? ` · ${L.err}` : ''}`);
  E.status.classList.toggle('warn', !!(W.err || L.err));
  const { ctx, w, h: H } = fit(E.cv);
  ctx.clearRect(0, 0, w, H);
  const PADR = 64, PADB = 18;
  const plotW = w - PADR, plotH = H - PADB;
  const tEnd = L.cols.length ? L.cols[L.cols.length - 1].t : Date.now();
  const tStart = tEnd - L.windowMin * MIN;
  const cols = L.cols.filter((c) => c.t >= tStart);
  if (!cols.length) {
    ctx.fillStyle = '#8a8f98'; ctx.font = '12px sans-serif';
    ctx.fillText(W.err || L.err || 'Waiting for the first order-book snapshot. History starts when this tab opens.', 12, 24);
    mountKids(E.sideBody); return;
  }
  // Price range: the span the latest snapshots cover (the book depth the venue publishes).
  let lo = Infinity, hi = -Infinity;
  for (const c of cols.slice(-30)) for (const l of c.levels) { if (l[0] < lo) lo = l[0]; if (l[0] > hi) hi = l[0]; }
  const last = cols[cols.length - 1];
  const steps = []; for (let i = 1; i < last.levels.length; i++) steps.push(last.levels[i][0] - last.levels[i - 1][0]);
  const step = steps.length ? Math.max(1e-12, Math.min(...steps.filter((s) => s > 0))) : (hi - lo) / 40 || 1;
  lo -= step; hi += step;
  const y = (p) => plotH - ((p - lo) / (hi - lo)) * plotH;
  const x = (t) => ((t - tStart) / (tEnd - tStart || 1)) * plotW;
  const cellH = Math.max(1, (step / (hi - lo)) * plotH);
  // Colour scale: log notional stretched between the 5th and 99th percentile of visible cells.
  const vals = [];
  for (const c of cols) if (!c.stale) for (const l of c.levels) vals.push(l[1] + l[2]);
  vals.sort((a, b) => a - b);
  const cLo = Math.log1p(vals[Math.floor(vals.length * 0.05)] || 0), cHi = Math.log1p(vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.99))] || 1);
  const shade = (n) => (Math.log1p(n) - cLo) / (cHi - cLo || 1);
  ctx.fillStyle = '#070a14'; ctx.fillRect(0, 0, plotW, plotH);
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i];
    const x0 = x(c.t), x1 = i + 1 < cols.length ? x(cols[i + 1].t) : plotW;
    if (c.gap && i > 0) { ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(x(cols[i - 1].t), 0, x0 - x(cols[i - 1].t), plotH); }
    for (const l of c.levels) {
      const n = l[1] + l[2];
      ctx.fillStyle = c.stale ? 'rgba(120,120,120,0.25)' : ramp(shade(n));
      ctx.fillRect(x0, y(l[0]) - cellH / 2, Math.max(1, x1 - x0 + 0.5), cellH);
    }
    if (c.stale) { ctx.strokeStyle = 'rgba(255,160,60,0.5)'; ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x1, plotH); ctx.stroke(); }
  }
  // Best bid / ask and mid.
  const line = (key, color) => { ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.beginPath(); let started = false; for (const c of cols) { if (c.stale) { started = false; continue; } const px = c[key]; if (!started) { ctx.moveTo(x(c.t), y(px)); started = true; } else ctx.lineTo(x(c.t), y(px)); } ctx.stroke(); };
  line('bid', 'rgba(79,224,168,0.9)'); line('ask', 'rgba(255,138,146,0.9)'); line('mid', 'rgba(255,255,255,0.9)');
  // Trade bubbles: area proportional to executed notional; colour = aggressor side (grey = unknown).
  let maxT = 0;
  for (const c of cols) for (const tr of c.trades) maxT = Math.max(maxT, tr[1] + tr[2] + tr[3]);
  for (const c of cols) for (const tr of c.trades) {
    const tot = tr[1] + tr[2] + tr[3];
    if (!tot) continue;
    const rad = Math.max(1.5, Math.sqrt(tot / (maxT || 1)) * 14);
    ctx.fillStyle = tr[1] >= tr[2] && tr[1] >= tr[3] ? 'rgba(22,199,132,0.75)' : tr[2] >= tr[3] ? 'rgba(234,57,67,0.75)' : 'rgba(160,160,160,0.7)';
    ctx.beginPath(); ctx.arc(x(c.t), y(tr[0]), rad, 0, Math.PI * 2); ctx.fill();
  }
  // Price axis (right) and time axis (bottom).
  ctx.fillStyle = '#8a8f98'; ctx.font = '10px monospace'; ctx.textBaseline = 'middle';
  for (let k = 0; k <= 8; k++) { const p = lo + ((hi - lo) * k) / 8; ctx.fillText(fmtPx(p), plotW + 4, y(p)); }
  ctx.textBaseline = 'top';
  for (let k = 0; k <= 4; k++) { const t = tStart + ((tEnd - tStart) * k) / 4; ctx.fillText(fmtTime(t).slice(0, 8), Math.min(plotW - 52, x(t)), plotH + 3); }
  // Hover readout: exact snapshot time, price bucket, resting and executed notional at it.
  if (L.hover && L.hover.x < plotW) {
    let best = cols[0];
    for (const c of cols) if (Math.abs(x(c.t) - L.hover.x) < Math.abs(x(best.t) - L.hover.x)) best = c;
    const p = lo + (1 - L.hover.y / plotH) * (hi - lo);
    let lv = null;
    for (const l of best.levels) if (!lv || Math.abs(l[0] - p) < Math.abs(lv[0] - p)) lv = l;
    const tr = best.trades.find((q) => lv && q[0] === lv[0]);
    E.tip.style.display = 'block';
    E.tip.style.left = `${Math.min(L.hover.x + 12, plotW - 220)}px`; E.tip.style.top = `${Math.max(0, L.hover.y - 10)}px`;
    E.tip.textContent = `${fmtTime(best.t)} UTC${best.stale ? ' · STALE' : ''}${best.gap ? ' · after gap' : ''}\nlevel ${fmtPx(lv ? lv[0] : p)} (step ${fmtPx(step)})\nresting bid ${fmtUsd(lv ? lv[1] : 0, 0)} · ask ${fmtUsd(lv ? lv[2] : 0, 0)}\nexecuted buy ${fmtUsd(tr ? tr[1] : 0, 0)} · sell ${fmtUsd(tr ? tr[2] : 0, 0)}${tr && tr[3] ? ` · unknown ${fmtUsd(tr[3], 0)}` : ''}\n${best.src || ''}`;
  } else E.tip.style.display = 'none';
  setText(E.map.meta, `${fmtTime(tStart).slice(0, 5)}–${fmtTime(tEnd).slice(0, 5)} UTC · colour = log resting notional · ${cols.filter((c) => c.stale).length} stale · ${cols.filter((c) => c.gap).length} gaps`);
  // How far the book reaches either side of mid: bands wider than that only count what the venue sent.
  L.reachBps = last.levels.length && last.mid ? Math.min(last.mid - last.levels[0][0], last.levels[last.levels.length - 1][0] - last.mid) / last.mid * 1e4 : null;
  renderLiqSide();
}
function renderLiqSide() {
  const s = L.snap, E = L.els;
  if (!s || !s.available) { mountKids(E.sideBody, h('div.vempty', s ? s.reason : 'No snapshot yet.')); return; }
  const imb = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
  mountKids(E.sideBody,
    h('div.vstats',
      h('div.vstat', h('span', 'Mid'), h('b', fmtPx(s.mid)), h('small', `${fmtAge(s.t)} ago`)),
      h('div.vstat', h('span', 'Spread'), h('b', `${fmtNum(s.spreadBps, 2)} bps`), h('small', `${fmtPx(s.bid)} / ${fmtPx(s.ask)}`))),
    h('table.vt', h('thead', h('tr', h('th', 'Band'), h('th', 'Bid depth'), h('th', 'Ask depth'), h('th', 'Imbalance'))),
      h('tbody', s.bands.map((b) => (L.reachBps != null && b.bps > L.reachBps + 1
        ? h('tr', h('td.sym', `±${b.bps} bps`), h('td.mut', { colSpan: 3 }, `book reaches ±${Math.floor(L.reachBps)} bps only${W.res === 'fine' ? ' (try Wide)' : ''}`))
        : h('tr', h('td.sym', `±${b.bps} bps`), h('td.num.up', fmtBig(b.bidUsd)), h('td.num.dn', fmtBig(b.askUsd)), h(`td.num.${b.imbalance > 0 ? 'up' : b.imbalance < 0 ? 'dn' : 'mut'}`, imb(b.imbalance))))))),
    h('div.rs-note', 'Imbalance = (bid − ask) / (bid + ask) of resting notional inside the band.'),
    h('table.vt', h('thead', h('tr', h('th', 'Wall candidate'), h('th', 'Price'), h('th', 'Size'), h('th', '× median'), h('th', 'Held'))),
      h('tbody', s.walls.length ? s.walls.slice(0, 10).map((x) => h('tr', h(`td.${x.side === 'bid' ? 'up' : 'dn'}`, x.side), h('td.num', fmtPx(x.px)), h('td.num', fmtBig(x.usd)), h('td.num', fmtNum(x.timesMedian, 1)), h('td.num.mut', `${Math.round(x.persistedMs / 1000)} s`))) : [h('tr', h('td.mut', { colSpan: 5 }, 'none: no level is both large and persistent right now'))])),
    h('div.rs-note', 'A wall candidate is a level at least 4× the median size that stayed for 5+ snapshots. Order books cannot show who placed it or whether it is real intent; it can be pulled at any time.'),
    s.flow ? h('div.rs-note', `Last interval: bids +${fmtBig(s.flow.bid.addedUsd)} / −${fmtBig(s.flow.bid.removedUsd)}, asks +${fmtBig(s.flow.ask.addedUsd)} / −${fmtBig(s.flow.ask.removedUsd)}, executed ${fmtBig(s.flow.executedUsd)}. Removed liquidity can be a cancel or a fill; the book does not say which.`) : null,
    h('div.rs-note', `Snapshots ${s.stats.books}, refused ${s.stats.rejected} (crossed ${s.stats.crossed}), stale ${s.stats.stale}, gaps ${s.stats.gaps}, trades ${s.stats.trades}.`));
  setText(E.side.meta, s.src || '');
}

// ================================================================== FOOTPRINT
const F = { tf: '1m', stepBps: 1, candles: 20, res: null, err: null, els: null };
export function buildFp(pane, onChange) {
  const input = h('input', { type: 'text', value: state.selected?.asset || 'BTC', spellcheck: 'false', title: 'Asset (Hyperliquid name). Enter to apply.' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { W.asset = input.value.trim().toUpperCase(); ensureWatch('fp').then(() => pollFp()).then(onChange); } });
  const venue = seg(VENUES, W.venue, (v) => { W.venue = v; ensureWatch('fp').then(() => pollFp()).then(onChange); });
  const tf = seg([['1m', '1m'], ['5m', '5m'], ['15m', '15m']], F.tf, (v) => { F.tf = v; pollFp().then(onChange); });
  const step = seg([['1', '1 bp'], ['2', '2 bp'], ['5', '5 bp'], ['10', '10 bp']], String(F.stepBps), (v) => { F.stepBps = +v; pollFp().then(onChange); });
  const status = h('span.vp-meta');
  const bar = h('section.vp.fp-bar', h('div.fl-ctl', h('span.vp-t', 'Footprint'), h('label.mut', 'Asset ', input), venue.el, h('span.mut', 'Candle'), tf.el, h('span.mut', 'Price step'), step.el, status));
  const main = panel('Sell × Buy aggressor volume per price · delta above · CVD below', 'fp-main');
  const cv = h('canvas.vcv');
  main.body.appendChild(cv);
  const tape = panel('Large trades', 'fp-tape');
  tape.body.classList.remove('noscroll');
  const tb = h('div');
  tape.body.appendChild(tb);
  pane.append(bar, main.el, tape.el);
  new ResizeObserver(onChange).observe(cv);
  F.els = { input, status, main, cv, tape, tb };
}
export function enterFp(onChange) { if (F.els) F.els.input.value = W.asset || state.selected?.asset || 'BTC'; return ensureWatch('fp').then(() => pollFp()).then(onChange); }
export function leaveFp() { releaseWatch('fp'); }
export async function pollFp() {
  if (!W.key) return;
  try {
    const r = await call('flow:footprint', { key: W.key, tf: F.tf, stepBps: F.stepBps, candles: F.candles });
    if (!r.ok) { F.err = r.reason; return; }
    F.res = r; F.err = null;
  } catch (e) { F.err = e.message; }
}
export function renderFp() {
  const E = F.els;
  if (!E) return;
  const r = F.res;
  // The engine answers {ok, candles: [], note} with no stats before the first trade arrives: say so instead of throwing.
  setText(E.status, W.err || F.err || (r && r.stats ? `${W.key} · step ${fmtPx(r.step)} · trades held from ${fmtTime(r.coveredFrom)} UTC · ${r.stats.trades} trades, ${r.stats.unknownSide} unknown side, ${r.stats.duplicates} duplicates dropped` : r ? `${W.key} · ${r.note || 'no trades yet'}` : ''));
  E.status.classList.toggle('warn', !!(W.err || F.err));
  const { ctx, w, h: H } = fit(E.cv);
  ctx.clearRect(0, 0, w, H);
  if (!r || !r.candles.length) { ctx.fillStyle = '#8a8f98'; ctx.font = '12px sans-serif'; ctx.fillText(W.err || F.err || r?.note || 'Waiting for trades. History starts with the trades the engine holds for this market.', 12, 24); mountKids(E.tb); return; }
  const cs = r.candles;
  const PROF = 90, CVDH = 70, TOP = 18, AX = 60;
  const plotW = w - PROF - AX, plotH = H - CVDH - TOP - 18;
  let lo = Infinity, hi = -Infinity;
  for (const c of cs) for (const L0 of c.levels) { lo = Math.min(lo, L0.px); hi = Math.max(hi, L0.px); }
  lo -= r.step; hi += r.step;
  const rows = Math.round((hi - lo) / r.step);
  const rowH = plotH / Math.max(1, rows);
  const colW = plotW / cs.length;
  const y = (p) => TOP + plotH - ((p - lo) / (hi - lo)) * plotH;
  const maxCell = Math.max(1e-12, ...cs.flatMap((c) => c.levels.map((L0) => L0.total)));
  const showText = rowH >= 11 && colW >= 70;
  ctx.font = `${Math.min(11, Math.max(8, rowH - 3))}px monospace`; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
  cs.forEach((c, i) => {
    const x0 = i * colW + 2, cw = colW - 4;
    for (const L0 of c.levels) {
      const yy = y(L0.px) - rowH / 2;
      const a = 0.15 + 0.7 * (L0.total / maxCell);
      ctx.fillStyle = L0.delta > 0 ? `rgba(22,199,132,${a})` : L0.delta < 0 ? `rgba(234,57,67,${a})` : `rgba(140,140,140,${a})`;
      ctx.fillRect(x0, yy, cw, Math.max(1, rowH - 1));
      if (L0.px === c.poc) { ctx.strokeStyle = '#f5a623'; ctx.strokeRect(x0 + 0.5, yy + 0.5, cw - 1, Math.max(1, rowH - 2)); }
      if (showText) { ctx.fillStyle = '#e8e8e8'; ctx.fillText(`${fmtNum(L0.sell, 2)} × ${fmtNum(L0.buy, 2)}${L0.unknown ? ` ?${fmtNum(L0.unknown, 1)}` : ''}`, x0 + cw / 2, yy + rowH / 2); }
    }
    for (const im of c.imbalances) { ctx.fillStyle = im.side === 'buy' ? '#16c784' : '#ea3943'; ctx.fillRect(im.side === 'buy' ? x0 + cw - 3 : x0, y(im.px) - rowH / 2, 3, Math.max(1, rowH - 1)); }
    ctx.fillStyle = c.delta >= 0 ? '#16c784' : '#ea3943';
    ctx.font = '10px monospace';
    ctx.fillText(`${c.delta >= 0 ? '+' : ''}${fmtNum(c.delta, 2)}`, x0 + cw / 2, TOP - 8);
    ctx.font = `${Math.min(11, Math.max(8, rowH - 3))}px monospace`;
    if (c.gapBefore) { ctx.fillStyle = '#f5a623'; ctx.fillText('gap', x0 + cw / 2, TOP + plotH + 8); }
    if (c.flags.length) { ctx.fillStyle = '#d946ef'; ctx.fillText('◆', x0 + cw / 2, TOP + 6); }
  });
  // Price axis.
  ctx.textAlign = 'left'; ctx.fillStyle = '#8a8f98'; ctx.font = '10px monospace';
  for (let k = 0; k <= 8; k++) { const p = lo + ((hi - lo) * k) / 8; ctx.fillText(fmtPx(p), plotW + 4, y(p)); }
  // Volume profile over the shown candles.
  const prof = r.profile?.levels || [];
  const pmax = Math.max(1e-12, ...prof.map((p0) => p0.total));
  for (const p0 of prof) {
    const len = (p0.total / pmax) * (PROF - 8);
    const inVa = r.profile.val != null && p0.px >= r.profile.val && p0.px <= r.profile.vah;
    ctx.fillStyle = p0.px === r.profile.poc ? '#f5a623' : inVa ? 'rgba(59,156,255,0.8)' : 'rgba(59,156,255,0.35)';
    ctx.fillRect(plotW + AX, y(p0.px) - rowH / 2, len, Math.max(1, rowH - 1));
  }
  // CVD pane.
  const cy0 = TOP + plotH + 18, cvds = cs.map((c) => c.cvd);
  const cmin = Math.min(0, ...cvds), cmax = Math.max(0, ...cvds);
  const cyy = (v) => cy0 + CVDH - 4 - ((v - cmin) / (cmax - cmin || 1)) * (CVDH - 8);
  ctx.strokeStyle = 'rgba(255,255,255,0.15)'; ctx.beginPath(); ctx.moveTo(0, cyy(0)); ctx.lineTo(plotW, cyy(0)); ctx.stroke();
  ctx.strokeStyle = '#22d3ee'; ctx.beginPath();
  cs.forEach((c, i) => { const xx = i * colW + colW / 2; if (i === 0 || c.gapBefore) ctx.moveTo(xx, cyy(c.cvd)); else ctx.lineTo(xx, cyy(c.cvd)); });
  ctx.stroke();
  ctx.fillStyle = '#8a8f98'; ctx.fillText(`CVD ${fmtNum(cvds[cvds.length - 1], 2)} (resets 00:00 UTC${cs.some((c) => c.cvdAfterGap) ? '; continues after a feed gap' : ''})`, 4, cy0 + 6);
  setText(E.main.meta, `${fmtTime(cs[0].t).slice(0, 5)}–${fmtTime(cs[cs.length - 1].t + 1).slice(0, 5)} UTC · POC ${fmtPx(r.profile?.poc)} · value area ${fmtPx(r.profile?.val)}–${fmtPx(r.profile?.vah)} · orange box = candle POC · edge marks = diagonal imbalance ≥3× · ◆ = absorption candidate`);
  mountKids(E.tb, h('table.vt', h('thead', h('tr', h('th', 'Time UTC'), h('th', 'Side'), h('th', 'Price'), h('th', 'Size'), h('th', 'Notional'))),
    h('tbody', r.large.length ? r.large.map((x) => h('tr', h('td.mut', fmtTime(x.t)), h(`td.${x.side === 'buy' ? 'up' : x.side === 'sell' ? 'dn' : 'mut'}`, x.side || 'unknown'), h('td.num', fmtPx(x.p)), h('td.num', fmtNum(x.q, 4)), h('td.num', fmtBig(x.usd)))) : [h('tr', h('td.mut', { colSpan: 5 }, 'No trade of $50K or more since the watch started.'))])),
    h('div.rs-note', r.conventions));
}
