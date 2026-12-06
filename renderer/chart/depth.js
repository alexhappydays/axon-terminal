// Market depth chart (cumulative order book) for the order-flow view.
// Canvas, device-pixel-ratio aware. Input is the normalized Book shape:
//   { k, bids: [[px, qty]], asks: [[px, qty]], t, r }   best level first on both sides.
// Only levels the venue actually sent are drawn: the x-range is clipped to the shallower side,
// so neither curve is extended past the last known level.
import { h, fmtPx, fmtBig, fmtAge, fmtTime } from '../ui/core.js';
import { nowMs } from '../ui/layout.js';

export const BOOK_STALE_MS = 5000;
/** Age of a book on the exchange clock. `r` is stamped with the engine's exchange-corrected time, so
 *  it is compared with the same clock (nowMs()), never the raw local clock. Pure. */
export function bookAge(book, now = nowMs()) {
  const r = book && Number(book.r);
  if (!Number.isFinite(r) || r <= 0) return { age: null, stale: false };
  const age = Math.max(0, now - r);
  return { age, stale: age > BOOK_STALE_MS };
}

const MONO = '"Cascadia Mono", Consolas, "Courier New", monospace';
const UP = '22,199,132', DOWN = '234,57,67';

/** Size a canvas to its CSS box at the display's pixel ratio (capped at 2). */
export function fit(canvas) {
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const w = canvas.clientWidth, hgt = canvas.clientHeight;
  const bw = Math.round(w * dpr), bh = Math.round(hgt * dpr);
  if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: hgt };
}

/**
 * Cumulative depth model from a book. unit: 'usd' (price x qty) or 'base' (qty).
 * Returns null when either side is empty or the book is crossed.
 * { mid, spread, spreadBps, span, bids: [{ px, cum }], asks: [{ px, cum }], bidTotal, askTotal, max, imbalance }
 */
export function depthModel(book, unit = 'usd') {
  if (!book || !Array.isArray(book.bids) || !Array.isArray(book.asks) || !book.bids.length || !book.asks.length) return null;
  const clean = (side) => side.filter((l) => Array.isArray(l) && Number.isFinite(+l[0]) && Number.isFinite(+l[1]) && +l[0] > 0 && +l[1] >= 0).map((l) => [+l[0], +l[1]]);
  const B = clean(book.bids).sort((a, b) => b[0] - a[0]), A = clean(book.asks).sort((a, b) => a[0] - b[0]);
  if (!B.length || !A.length || B[0][0] >= A[0][0]) return null;
  const mid = (B[0][0] + A[0][0]) / 2, spread = A[0][0] - B[0][0];
  // Clip both sides to the distance covered by the shallower one.
  const span = Math.min(mid - B[B.length - 1][0], A[A.length - 1][0] - mid);
  if (!(span > 0)) return null;
  const cum = (side, inRange) => { let s = 0; const out = []; for (const [px, q] of side) { if (!inRange(px)) break; s += unit === 'base' ? q : px * q; out.push({ px, cum: s }); } return out; };
  const eps = span * 1e-9;
  const bids = cum(B, (px) => px >= mid - span - eps), asks = cum(A, (px) => px <= mid + span + eps);
  if (!bids.length || !asks.length) return null;
  const bidTotal = bids[bids.length - 1].cum, askTotal = asks[asks.length - 1].cum;
  const max = Math.max(bidTotal, askTotal);
  return { mid, spread, spreadBps: (spread / mid) * 1e4, span, bids, asks, bidTotal, askTotal, max, imbalance: bidTotal + askTotal > 0 ? (bidTotal - askTotal) / (bidTotal + askTotal) : 0, unit };
}

function niceStep(range, target) {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}

/**
 * Paint the depth chart. opts: { unit: 'usd'|'base', hoverX: css px | null, message: string }
 * Returns the model (or null) so callers can show totals elsewhere.
 */
export function drawDepth(canvas, book, opts = {}) {
  const { ctx, w, h: H } = fit(canvas);
  if (!w || !H) return null;
  ctx.clearRect(0, 0, w, H);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, H);
  ctx.font = `11px ${MONO}`; ctx.textBaseline = 'middle';
  const m = depthModel(book, opts.unit || 'usd');
  if (!m) {
    ctx.fillStyle = '#7a8089'; ctx.textAlign = 'center';
    ctx.fillText(opts.message || (book ? 'Order book is empty or crossed' : 'No order book received'), w / 2, H / 2);
    return null;
  }
  const padL = 6, padR = 58, padT = 22, padB = 20, pw = w - padL - padR, ph = H - padT - padB;
  const x = (p) => padL + pw / 2 + ((p - m.mid) / m.span) * (pw / 2);
  const y = (v) => padT + ph - (v / m.max) * ph;
  const pre = m.unit === 'base' ? '' : '$';

  // grid + right axis (cumulative size)
  const step = niceStep(m.max, 4);
  ctx.textAlign = 'left';
  for (let v = step; v <= m.max * 1.001; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.strokeStyle = '#0f1115'; ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + pw, yy); ctx.stroke();
    ctx.fillStyle = '#8a8f98'; ctx.fillText(`${pre}${fmtBig(v, 1)}`, padL + pw + 6, yy);
  }
  ctx.strokeStyle = '#1c1f24'; ctx.strokeRect(padL + 0.5, padT + 0.5, pw, ph);

  // step areas
  const area = (pts, rgb, dir) => {
    ctx.beginPath();
    const x0 = x(m.mid + dir * (m.spread / 2));
    ctx.moveTo(x0, y(0));
    let py = y(0);
    for (const p of pts) { const px = x(p.px); ctx.lineTo(px, py); py = y(p.cum); ctx.lineTo(px, py); }
    const edge = dir < 0 ? padL : padL + pw;
    ctx.lineTo(edge, py);
    ctx.strokeStyle = `rgb(${rgb})`; ctx.lineWidth = 1.25; ctx.stroke();
    ctx.lineTo(edge, y(0)); ctx.closePath();
    const g = ctx.createLinearGradient(0, padT, 0, padT + ph);
    g.addColorStop(0, `rgba(${rgb},.30)`); g.addColorStop(1, `rgba(${rgb},.04)`);
    ctx.fillStyle = g; ctx.fill();
    ctx.lineWidth = 1;
  };
  area(m.bids, UP, -1); area(m.asks, DOWN, 1);

  // mid line and x axis
  const xm = Math.round(x(m.mid)) + 0.5;
  ctx.strokeStyle = '#3a3f47'; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(xm, padT); ctx.lineTo(xm, padT + ph); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = '#8a8f98';
  ctx.textAlign = 'left'; ctx.fillText(fmtPx(m.mid - m.span), padL, H - 9);
  ctx.textAlign = 'right'; ctx.fillText(fmtPx(m.mid + m.span), padL + pw, H - 9);
  ctx.textAlign = 'center'; ctx.fillStyle = '#e6e8ee'; ctx.fillText(fmtPx(m.mid), xm, H - 9);
  for (const f of [-0.5, 0.5]) { ctx.fillStyle = '#5a606b'; ctx.fillText(fmtPx(m.mid + f * m.span), x(m.mid + f * m.span), H - 9); }

  // header: totals, spread, imbalance, book time
  ctx.textAlign = 'left'; ctx.fillStyle = `rgb(${UP})`; ctx.fillText(`BIDS ${pre}${fmtBig(m.bidTotal, 2)}`, padL, 10);
  ctx.textAlign = 'right'; ctx.fillStyle = `rgb(${DOWN})`; ctx.fillText(`ASKS ${pre}${fmtBig(m.askTotal, 2)}`, padL + pw, 10);
  ctx.textAlign = 'center'; ctx.fillStyle = '#f5a623';
  const bookNow = Number.isFinite(opts.now) ? opts.now : nowMs();
  const { stale } = bookAge(book, bookNow);
  ctx.fillText(`SPREAD ${m.spreadBps.toFixed(2)}bp · IMB ${(m.imbalance * 100).toFixed(0)}% · ±${((m.span / m.mid) * 100).toFixed(2)}%${book.t ? ` · ${fmtTime(book.t)} UTC` : ''}`, padL + pw / 2, 10);
  if (stale) { ctx.fillStyle = `rgb(${DOWN})`; ctx.textAlign = 'left'; ctx.fillText(`STALE ${fmtAge(book.r, bookNow)}`, padL + 6, padT + 10); }

  // hover readout: cumulative size resting between the mid and the hovered price
  if (opts.hoverX != null && opts.hoverX >= padL && opts.hoverX <= padL + pw) {
    const price = m.mid + ((opts.hoverX - padL - pw / 2) / (pw / 2)) * m.span;
    const side = price < m.mid ? m.bids : m.asks;
    let cumV = 0;
    for (const p of side) { if (price < m.mid ? p.px >= price : p.px <= price) cumV = p.cum; else break; }
    const hx = Math.round(opts.hoverX) + 0.5, hy = y(cumV);
    ctx.strokeStyle = '#5a606b'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, padT + ph); ctx.moveTo(padL, hy); ctx.lineTo(padL + pw, hy); ctx.stroke(); ctx.setLineDash([]);
    const txt = `${fmtPx(price)}  ${((price / m.mid - 1) * 100).toFixed(3)}%  ${pre}${fmtBig(cumV, 2)}`;
    const tw = ctx.measureText(txt).width + 10;
    const bx = Math.min(padL + pw - tw, Math.max(padL, hx - tw / 2)), by = Math.max(padT + 2, hy - 22);
    ctx.fillStyle = '#16191e'; ctx.fillRect(bx, by, tw, 16); ctx.strokeStyle = '#2a2e35'; ctx.strokeRect(bx + 0.5, by + 0.5, tw, 16);
    ctx.fillStyle = price < m.mid ? `rgb(${UP})` : `rgb(${DOWN})`; ctx.textAlign = 'left'; ctx.fillText(txt, bx + 5, by + 8.5);
  }
  return m;
}

/**
 * createDepthChart(container, { unit = 'usd' }) -> { update(book), setUnavailable(reason), setUnit(unit), destroy() }
 * Repaints on new books, resize and hover; shows why nothing is drawn when there is no book.
 */
export function createDepthChart(container, { unit = 'usd' } = {}) {
  const canvas = h('canvas.axc-depth');
  container.appendChild(canvas);
  let book = null, hoverX = null, message = '', raf = 0, destroyed = false;
  const paint = () => { raf = 0; if (!destroyed) drawDepth(canvas, book, { unit, hoverX, message }); };
  const queue = () => { if (!raf && !destroyed) raf = requestAnimationFrame(paint); };
  const onMove = (e) => { hoverX = e.clientX - canvas.getBoundingClientRect().left; queue(); };
  const onLeave = () => { hoverX = null; queue(); };
  canvas.addEventListener('mousemove', onMove);
  canvas.addEventListener('mouseleave', onLeave);
  const ro = new ResizeObserver(queue);
  ro.observe(canvas);
  const timer = setInterval(queue, 1000);       // keeps the STALE age honest when books stop arriving
  queue();
  return {
    canvas,
    update(b) { book = b || null; message = ''; queue(); },
    setUnavailable(reason) { book = null; message = String(reason || 'Order book unavailable').slice(0, 160); queue(); },
    setUnit(u) { unit = u === 'base' ? 'base' : 'usd'; queue(); },
    destroy() { destroyed = true; clearInterval(timer); ro.disconnect(); if (raf) cancelAnimationFrame(raf); canvas.remove(); },
  };
}
