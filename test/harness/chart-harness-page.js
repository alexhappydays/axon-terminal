// Scenario runner for the chart harness page. Each scenario builds real charts on live
// Hyperliquid data, checks behaviour (not just pixels) and returns the numbers it saw; the
// harness main screenshots the window after each one.
import { createChart, createChartGrid } from '../../renderer/chart/chart.js';
import { createDataSource } from '../../renderer/chart/datasource.js';
import { createDepthChart } from '../../renderer/chart/depth.js';
import { wireEngine, bus, invoke, uiGet, h, state } from '../../renderer/ui/core.js';

wireEngine();
const ds = createDataSource();
const host = document.getElementById('host');
const titleBar = document.getElementById('bar');
let current = [];
const pageErrors = [];          // uncaught errors / rejections seen while a scenario ran: any of them fails it

function reset(title) {
  for (const c of current) { try { c.destroy(); } catch (e) { console.error(e); } }
  current = [];
  host.replaceChildren();
  titleBar.textContent = `AXIOM CHART HARNESS · ${title} · live Hyperliquid data · ${new Date().toISOString().slice(0, 19)}Z`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

async function panel(state, opts = {}) {
  const p = createChart(opts.host || host, { dataSource: ds, state, ...opts });
  current.push(p);
  await p.ready;
  await waitFor(() => p.bars.length >= (opts.minBars ?? 50), 30000, `${state.key} ${state.tf} history`);
  await frame();
  return p;
}
const view = (p, bars, right = 8) => { const n = p.bars.length; p.chart.timeScale().setVisibleLogicalRange({ from: n - bars, to: n + right }); };
const range = (p) => { const r = p.chart.timeScale().getVisibleLogicalRange(); return r ? { from: round(r.from, 3), to: round(r.to, 3) } : null; };

// Real input through webContents.sendInputEvent (coordinates are window CSS pixels).
const mouse = {
  move: (x, y, pressed = false) => window.harness.input({ type: 'mouseMove', x: Math.round(x), y: Math.round(y), ...(pressed ? { modifiers: ['leftButtonDown'] } : {}) }),
  down: (x, y) => window.harness.input({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 }),
  up: (x, y) => window.harness.input({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 }),
  async click(x, y) { await this.move(x, y); await this.down(x, y); await this.up(x, y); await sleep(80); },
  async drag(x0, y0, x1, y1) {
    await this.move(x0, y0); await this.down(x0, y0);
    for (let i = 1; i <= 6; i++) { await this.move(x0 + ((x1 - x0) * i) / 6, y0 + ((y1 - y0) * i) / 6, true); await sleep(16); }
    await this.up(x1, y1); await sleep(100);
  },
  wheel: (x, y, deltaY) => window.harness.input({ type: 'mouseWheel', x: Math.round(x), y: Math.round(y), deltaX: 0, deltaY }),
};
const center = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };

// Index of the lowest low / highest high in bars[from, to).
function extreme(bars, from, to, kind) {
  let best = from;
  for (let i = from; i < to; i++) if (kind === 'low' ? bars[i].l < bars[best].l : bars[i].h > bars[best].h) best = i;
  return best;
}

// Each scenario starts without the alerts / drawings an earlier scenario left behind.
async function cleanSlate() {
  for (const a of (await invoke('alerts:list')) || []) await invoke('alerts:remove', { id: a.id });
  for (const k of ['hl:BTC', 'hl:ETH', 'hl:SOL', 'hl:HYPE']) await invoke('ui:set', { key: `drawings:${k}`, value: [] });
}

const scenarios = {
  // ---------------------------------------------------------------- candles + volume + EMA/BB + RSI + MACD
  async main() {
    reset('candles + volume + EMA 20/50 + Bollinger + RSI + MACD — hl:BTC 1h');
    const p = await panel({ key: 'hl:BTC', tf: '1h', indicators: [
      { type: 'volume' }, { type: 'ema', params: { n: 20 }, color: '#f5a623' }, { type: 'ema', params: { n: 50 }, color: '#4c9aff' },
      { type: 'bollinger' }, { type: 'rsi' }, { type: 'macd' }] });
    const n0 = p.bars.length;
    // Live updates must not move a view the user scrolled back to.
    p.chart.timeScale().setVisibleLogicalRange({ from: n0 - 190, to: n0 - 30 });
    await sleep(300);
    let live = 0;
    const off = bus.on('bar', (d) => { if (d.key === 'hl:BTC' && d.tf === '1h') live++; });
    const before = range(p);
    await waitFor(() => live >= 5, 30000, 'five live bar updates');
    const after = range(p);
    off();
    // Scroll to the left edge: older history must load and the view must stay on the same bars.
    const firstT = p.bars[0].t;
    p.chart.timeScale().setVisibleLogicalRange({ from: -20, to: 140 });
    await waitFor(() => p.bars.length > n0, 30000, 'older history page');
    const older = p.bars.length - n0;
    await sleep(300);
    view(p, 230);
    await sleep(400);
    const last = p.bars[p.bars.length - 1];
    return {
      bars: n0, olderBarsLoaded: older, oldestBefore: new Date(firstT).toISOString(), oldestAfter: new Date(p.bars[0].t).toISOString(),
      liveBarEvents: live, rangeBefore: before, rangeAfter: after, rangePreserved: Math.abs(before.from - after.from) < 0.01 && Math.abs(before.to - after.to) < 0.01,
      indicators: [...p.inds.values()].map((i) => i.def.label(i.params)), lastClose: last.c, lastBar: new Date(last.t).toISOString(), source: p.srcEl.textContent, header: p.symEl.textContent,
      attributionLogo: !!p.lwEl.querySelector('a[href*="tradingview.com"]'),
      // The harness, like the engine, sends the same note as source.note and note: shown once.
      noteShownOnce: p.source && p.source.note ? p.srcEl.textContent.split(p.source.note).length - 1 === 1 : null,
    };
  },

  // ---------------------------------------------------------------- overlays, panes fed by funding / OI, alerts, position lines
  async indicators() {
    reset('VWAP + Ichimoku + VPVR + StochRSI + ATR + funding + open interest · alert + position lines (position levels are a harness fixture) — hl:BTC 15m');
    const p = await panel({ key: 'hl:BTC', tf: '15m', indicators: [
      { type: 'volume', params: { ma: 20 } }, { type: 'vwap' }, { type: 'ichimoku' }, { type: 'volumeProfile' },
      { type: 'stochRsi' }, { type: 'atr' }, { type: 'funding', params: { days: 14 } }, { type: 'oi' }, { type: 'cvd' }] });
    const fund = [...p.inds.values()].find((i) => i.type === 'funding'), oi = [...p.inds.values()].find((i) => i.type === 'oi');
    await waitFor(() => fund.ext.points, 30000, 'funding history');
    await waitFor(() => oi.ext.points, 30000, 'open interest');
    const n = p.bars.length, ref = p.bars[n - 60];
    // Position overlay (ENTRY/STOP/TARGET): the levels are a rendering fixture derived from a real bar.
    p.setPosition({ side: 'long', entry: ref.c, stop: ref.c * 0.985, tp: ref.c * 1.03, openedAt: ref.t });
    p.setLevels([{ price: Math.max(...p.bars.slice(-200).map((b) => b.h)), label: '200-bar high', color: '#7a8089', style: 'dotted' }]);
    const alert = await invoke('alerts:add', { key: 'hl:BTC', price: Math.round(p.bars[n - 1].c * 1.01), dir: 'above', note: 'harness' });
    bus.emit('alert', { refresh: true });
    await waitFor(() => p.alertLines.size === 1, 5000, 'alert line');
    view(p, 260);
    await sleep(600);
    const nonNull = (arr) => (arr || []).filter((v) => v != null).length;
    const info = {
      bars: n, fundingSettlements: fund.ext.points.length, fundingCoverage: fund.ext.coverage, fundingBarsWithValue: nonNull(fund.vals.v),
      oiSamples: oi.ext.points.length, oiCoverage: oi.ext.coverage, cvdNote: [...p.inds.values()].find((i) => i.type === 'cvd').noteText,
      vpvr: [...p.inds.values()].find((i) => i.type === 'volumeProfile').profile.info, alertLines: p.alertLines.size, positionLines: p.positionLines.length,
    };
    await invoke('alerts:remove', { id: alert.id });
    return info;
  },

  // ---------------------------------------------------------------- drawing tools, part 1
  async 'drawings-a'() {
    reset('drawings: trend, arrow, horizontal, vertical, channel, Fibonacci retracement, S/R zone, text — hl:BTC 4h');
    await invoke('ui:set', { key: 'drawings:hl:BTC', value: [] });
    const p = await panel({ key: 'hl:BTC', tf: '4h', indicators: [{ type: 'volume' }] });
    const b = p.bars, n = b.length, d = p.drawings;
    const lo = extreme(b, n - 170, n - 60, 'low'), hi = extreme(b, lo + 1, n - 5, 'high');
    const lo2 = extreme(b, n - 60, n, 'low');
    const ids = [
      d.add({ type: 'fib', pts: [{ t: b[lo].t, p: b[lo].l }, { t: b[hi].t, p: b[hi].h }] }),
      d.add({ type: 'trend', pts: [{ t: b[lo].t, p: b[lo].l }, { t: b[lo2].t, p: b[lo2].l }], color: '#f5a623', width: 2, text: 'trend' }),
      d.add({ type: 'arrow', pts: [{ t: b[Math.max(0, hi - 22)].t, p: b[hi].h * 1.012 }, { t: b[hi].t, p: b[hi].h * 1.001 }], color: '#e6e8ee', text: 'swing high' }),
      d.add({ type: 'hline', pts: [{ t: b[n - 1].t, p: b[n - 1].c }], color: '#35c9d6', text: 'last close at placement' }),
      d.add({ type: 'vline', pts: [{ t: b[n - 40].t, p: b[n - 40].c }], color: '#7a8089', text: 'session marker' }),
      d.add({ type: 'channel', pts: [{ t: b[n - 190].t, p: b[n - 190].l }, { t: b[n - 120].t, p: b[n - 120].l }, { t: b[n - 160].t, p: b[n - 160].h }], color: '#4c9aff' }),
      d.add({ type: 'zone', pts: [{ t: b[lo].t, p: b[lo].l }, { t: b[lo + 6].t, p: b[lo].l * 1.012 }], color: '#16c784', text: 'support' }),
      d.add({ type: 'text', pts: [{ t: b[n - 120].t, p: b[hi].h * 1.004 }], text: 'note: anchored in (time, price)', color: '#f0e442' }),
    ];
    view(p, 215, 12);
    await sleep(300);
    d.select(ids[1]);
    // Anchors must stay on the same bars after zooming, scrolling and a timeframe round trip.
    const x0 = p._timeToX(b[lo].t), y0 = p.main.priceToCoordinate(b[lo].l);
    p.chart.timeScale().setVisibleLogicalRange({ from: n - 120, to: n + 4 });
    await frame();
    const x1 = p._timeToX(b[lo].t), barX = p.chart.timeScale().timeToCoordinate(Math.floor(b[lo].t / 1000));
    view(p, 215, 12);
    await sleep(700);                 // debounce -> persisted
    const saved = await uiGet('drawings:hl:BTC', []);
    return { placed: ids.filter(Boolean).length, types: d.list().map((x) => x.type), persisted: saved.length, anchorXBeforeZoom: round(x0), anchorXAfterZoom: round(x1), barXAfterZoom: round(barX), anchorOnBar: Math.abs(x1 - barX) < 0.51, anchorY: round(y0) };
  },

  // ---------------------------------------------------------------- drawing tools, part 2
  async 'drawings-b'() {
    reset('drawings: Fibonacci extension, rectangle, freehand, price range, risk:reward, long + short position — hl:ETH 1h');
    await invoke('ui:set', { key: 'drawings:hl:ETH', value: [] });
    const p = await panel({ key: 'hl:ETH', tf: '1h', indicators: [{ type: 'volume' }] });
    const b = p.bars, n = b.length, d = p.drawings;
    const A = extreme(b, n - 200, n - 130, 'low'), B = extreme(b, A + 1, n - 90, 'high'), C = extreme(b, B + 1, Math.min(n - 60, B + 40), 'low');
    const boxHi = Math.max(...b.slice(n - 60, n - 40).map((x) => x.h)), boxLo = Math.min(...b.slice(n - 60, n - 40).map((x) => x.l));
    const e1 = b[n - 36], e2 = b[n - 16], r0 = extreme(b, n - 110, n - 80, 'low'), r1 = extreme(b, r0 + 1, n - 62, 'high');
    const ids = [
      d.add({ type: 'fibext', pts: [{ t: b[A].t, p: b[A].l }, { t: b[B].t, p: b[B].h }, { t: b[C].t, p: b[C].l }] }),
      d.add({ type: 'rect', pts: [{ t: b[n - 60].t, p: boxHi }, { t: b[n - 40].t, p: boxLo }], color: '#b48cff', text: 'range' }),
      // Freehand stroke traced 0.4% above the real bar highs (a drawing, not data).
      d.add({ type: 'free', pts: b.slice(n - 150, n - 118).map((x) => ({ t: x.t, p: x.h * 1.004 })), color: '#f0e442', width: 2 }),
      d.add({ type: 'range', pts: [{ t: b[r0].t, p: b[r0].l }, { t: b[r1].t, p: b[r1].h }] }),
      d.add({ type: 'rr', pts: [{ t: b[n - 180].t, p: b[n - 180].c }, { t: b[n - 160].t, p: b[n - 180].c * 0.985 }, { t: b[n - 160].t, p: b[n - 180].c * 1.04 }] }),
      d.add({ type: 'long', pts: [{ t: e1.t, p: e1.c }, { t: b[n - 22].t, p: e1.c * 0.988 }, { t: b[n - 22].t, p: e1.c * 1.03 }], notional: 25000 }),
      d.add({ type: 'short', pts: [{ t: e2.t, p: e2.c }, { t: b[n - 1].t + 10 * 3600e3, p: e2.c * 1.012 }, { t: b[n - 1].t + 10 * 3600e3, p: e2.c * 0.97 }], notional: 10000 }),
    ];
    view(p, 215, 14);
    await sleep(300);
    d.select(ids[5]);
    await sleep(700);
    const saved = await uiGet('drawings:hl:ETH', []);
    return { placed: ids.filter(Boolean).length, types: d.list().map((x) => x.type), persisted: saved.length };
  },

  // ---------------------------------------------------------------- real mouse / keyboard interaction
  async interact() {
    reset('interaction test: real mouse + keyboard input (draw, drag handle, delete, zoom, pan, price-axis drag, alert) — hl:BTC 1h');
    await invoke('ui:set', { key: 'drawings:hl:BTC', value: [] });
    const p = await panel({ key: 'hl:BTC', tf: '1h', indicators: [{ type: 'volume' }] });
    view(p, 180);
    await sleep(300);
    await window.harness.input({ type: 'focus' });
    const d = p.drawings, info = {};
    const r = p.lwEl.getBoundingClientRect(), size = p.chart.paneSize(0);
    const P = (fx, fy) => [r.left + size.width * fx, r.top + size.height * fy];

    // 1. trend line with two clicks
    await mouse.click(...center(d.toolBtns.trend));
    info.toolArmed = d.tool;
    await mouse.click(...P(0.30, 0.30)); await mouse.move(...P(0.4, 0.4)); await mouse.click(...P(0.55, 0.50));
    info.afterTrend = { count: d.items.length, tool: d.tool, selected: !!d.selectedId, type: d.items[0] && d.items[0].type };
    // 2. drag its second handle
    const before = { ...d.items[0].pts[1] };
    await mouse.drag(...P(0.55, 0.50), ...P(0.62, 0.38));
    const after = d.items[0].pts[1];
    info.handleDrag = { priceMoved: round(after.p - before.p, 1), timeMovedBars: round((after.t - before.t) / 3600e3, 2) };
    // 3. move the whole line by its body
    const p0 = { ...d.items[0].pts[0] };
    const mid = P((0.30 + 0.62) / 2, (0.30 + 0.38) / 2);
    await mouse.drag(mid[0], mid[1], mid[0], mid[1] + 60);
    info.bodyDrag = { p0Moved: round(d.items[0].pts[0].p - p0.p, 1) };
    // 4. Delete key removes the selection
    await window.harness.input({ type: 'keyDown', keyCode: 'Delete' }); await window.harness.input({ type: 'keyUp', keyCode: 'Delete' });
    await sleep(100);
    info.afterDelete = d.items.length;
    // 5. horizontal line with one click, then recolour and label it through the edit bar
    await mouse.click(...center(d.toolBtns.hline));
    await mouse.click(...P(0.5, 0.22));
    info.afterHline = { count: d.items.length, type: d.items[0] && d.items[0].type, editBarVisible: !d.editBar.hidden };
    await mouse.click(...center(d.editBar.querySelectorAll('.axc-sw')[4]));
    info.recoloured = d.items[0].color;
    await mouse.click(...center(d.textInput));
    for (const ch of 'R1') { await window.harness.input({ type: 'char', keyCode: ch }); }
    await sleep(100);
    info.label = d.items[0].text;
    await window.harness.input({ type: 'keyDown', keyCode: 'Enter' }); await window.harness.input({ type: 'keyUp', keyCode: 'Enter' });
    // 6. freehand stroke by dragging
    await mouse.click(...center(d.toolBtns.free));
    await mouse.drag(...P(0.15, 0.62), ...P(0.3, 0.7));
    info.afterFree = { count: d.items.length, points: d.items[1] ? d.items[1].pts.length : 0 };
    // 7. wheel zoom keeps working and changes bar spacing
    const sp = () => { const ts = p.chart.timeScale(); return ts.logicalToCoordinate(1) - ts.logicalToCoordinate(0); };
    const sp0 = sp();
    await mouse.move(...P(0.5, 0.5));
    for (let i = 0; i < 3; i++) { await mouse.wheel(...P(0.5, 0.5), 120); await sleep(60); }
    await sleep(200);
    info.zoom = { barSpacingBefore: round(sp0), barSpacingAfter: round(sp()) };
    // 8. drag-pan on empty space
    const r0 = range(p);
    await mouse.click(...P(0.8, 0.9));                 // deselect
    await mouse.drag(...P(0.7, 0.86), ...P(0.5, 0.86));
    const r1 = range(p);
    info.pan = { fromBefore: r0.from, fromAfter: r1.from };
    // 9. vertical drag on the price axis switches auto-scale off; the AUTO button follows and restores it
    const axisX = r.left + size.width + 30;
    await mouse.drag(axisX, r.top + size.height * 0.3, axisX, r.top + size.height * 0.55);
    await sleep(150);
    info.priceAxisDrag = { autoScaleAfterDrag: p.autoScale, buttonOn: p.autoBtn.classList.contains('on') };
    await mouse.click(...center(p.autoBtn));
    info.priceAxisDrag.autoScaleAfterButton = p.autoScale;
    // 10. alert: arm, click a level, line appears
    await mouse.click(...center(p.alertBtn));
    await mouse.click(...P(0.6, 0.12));
    await waitFor(() => p.alertLines.size === 1, 5000, 'alert line after click');
    const alerts = await invoke('alerts:list');
    info.alert = { stored: alerts.length, price: alerts[0] && alerts[0].price, dir: alerts[0] && alerts[0].dir, lastClose: p.bars[p.bars.length - 1].c };
    await sleep(700);
    info.persistedDrawings = (await uiGet('drawings:hl:BTC', [])).length;
    await mouse.move(...P(0.45, 0.45));                // leave a visible crosshair for the screenshot
    return info;
  },

  // ---------------------------------------------------------------- Heikin-Ashi + log scale
  async 'heikin-log'() {
    reset('Heikin-Ashi + logarithmic scale + SMA 50 — hl:SOL 1d');
    const p = await panel({ key: 'hl:SOL', tf: '1d', type: 'heikin', log: true, indicators: [{ type: 'volume' }, { type: 'sma', params: { n: 50 } }] });
    p.chart.timeScale().fitContent();
    await sleep(500);
    const n = p.bars.length, ha = p.ha[n - 1], real = p.bars[n - 1];
    return { bars: n, type: p.type, log: p.log, scaleMode: p.chart.priceScale('right', 0).options().mode, realClose: real.c, haClose: round(ha.c, 4), lastLine: !!p.lastLine, first: new Date(p.bars[0].t).toISOString().slice(0, 10) };
  },

  // ---------------------------------------------------------------- comparison overlay
  async compare() {
    reset('comparison (normalised % from first visible bar): hl:BTC vs hl:ETH vs hl:SOL — 1h line');
    const p = await panel({ key: 'hl:BTC', tf: '1h', type: 'line', compares: ['hl:ETH', 'hl:SOL'], indicators: [] });
    await waitFor(() => [...p.compares.values()].every((c) => c.bars.length > 50), 30000, 'comparison history');
    view(p, 330);
    await sleep(600);
    const out = { mainBars: p.bars.length, scaleMode: p.chart.priceScale('right', 0).options().mode, logDisabled: p.logBtn.disabled };
    for (const c of p.compares.values()) out[c.key] = { bars: c.bars.length, aligned: p.bars.filter((b) => c.byT.has(b.t)).length, legend: c.valEl.textContent };
    return out;
  },

  // ---------------------------------------------------------------- getState / setState and persistence
  async state() {
    reset('state round trip: getState() → new panel → setState() — hl:ETH 15m area');
    const a = await panel({ key: 'hl:ETH', tf: '15m', type: 'area', log: false, compares: ['hl:BTC'], indicators: [{ type: 'ema', params: { n: 34 }, color: '#ff8c3a' }, { type: 'rsi', params: { n: 9 } }, { type: 'roc' }] });
    a.chart.timeScale().applyOptions({ barSpacing: 4.5 });
    await sleep(200);
    const st = a.getState();
    a.destroy(); current = []; host.replaceChildren();
    const b = await panel(st);
    const st2 = b.getState();
    const pick = (s) => JSON.stringify({ key: s.key, tf: s.tf, type: s.type, log: s.log, autoScale: s.autoScale, compares: s.compares, indicators: s.indicators.map((i) => [i.type, i.params, i.colors, i.pane, i.visible]) });
    // Persistence through ui:set chart:<id>
    const side = h('div', { style: { position: 'absolute', left: '-3000px', width: '600px', height: '300px' } });
    document.body.appendChild(side);
    const c = createChart(side, { dataSource: ds, id: 'harness-persist', key: 'hl:BTC', tf: '5m' });
    await c.ready;
    c.setTimeframe('30m'); c.addIndicator({ type: 'atr' });
    await sleep(900);
    const saved = await uiGet('chart:harness-persist', null);
    c.destroy(); side.remove();
    await sleep(400);
    return { roundTripEqual: pick(st) === pick(st2), barSpacingSaved: st.barSpacing, barSpacingRestored: st2.barSpacing, persisted: saved && { tf: saved.tf, key: saved.key, indicators: saved.indicators.map((i) => i.type) } };
  },

  // ---------------------------------------------------------------- 2x2 grid with synced crosshair
  async grid() {
    reset('2×2 grid, crosshair synced across the link group (real mouse over the top-left chart)');
    const g = createChartGrid(host, { dataSource: ds, id: 'harness-grid', layout: 4, persist: false, charts: [{ key: 'hl:BTC', tf: '1m' }, { key: 'hl:ETH', tf: '5m' }, { key: 'hl:SOL', tf: '15m' }, { key: 'hl:HYPE', tf: '1h' }] });
    current.push(g);
    await g.ready;
    await waitFor(() => g.panels.length === 4 && g.panels.every((p) => p.bars.length > 50), 40000, 'four charts');
    for (const p of g.panels) p.addIndicator({ type: 'ema', params: { n: 20 } });
    await sleep(500);
    const p0 = g.panels[0], r = p0.lwEl.getBoundingClientRect(), size = p0.chart.paneSize(0);
    await mouse.move(r.left + size.width * 0.5, r.top + size.height * 0.4);
    await mouse.move(r.left + size.width * 0.62, r.top + size.height * 0.45);
    await sleep(300);
    const src = p0.hoverIndex != null ? p0.bars[p0.hoverIndex].t : null;
    const peers = g.panels.slice(1).map((p) => ({ key: p.key, tf: p.tf, hovered: p.hoverIndex != null ? new Date(p.bars[p.hoverIndex].t).toISOString() : null, containsSource: p.hoverIndex != null && p.bars[p.hoverIndex].t <= src && src < p.bars[p.hoverIndex].t + { '5m': 300e3, '15m': 900e3, '1h': 3600e3 }[p.tf] }));
    return { layout: g.getLayout(), sourceTime: src && new Date(src).toISOString(), peers, allSynced: peers.every((x) => x.containsSource) };
  },

  // ---------------------------------------------------------------- depth chart from the live L2 book
  async depth() {
    reset('market depth (Hyperliquid l2Book WS) under a 1m chart — hl:BTC');
    const top = h('div', { style: { position: 'absolute', left: '0', right: '0', top: '0', height: '56%' } });
    const bottom = h('div', { style: { position: 'absolute', left: '0', right: '0', bottom: '0', height: '44%', borderTop: '1px solid #1c1f24' } });
    host.append(top, bottom);
    const p = await panel({ key: 'hl:BTC', tf: '1m', indicators: [{ type: 'volume' }, { type: 'vwap' }] }, { host: top });
    const depth = createDepthChart(bottom, { unit: 'usd' });
    current.push(depth);
    let books = 0, last = null;
    const off = bus.on('book', (b) => { books++; last = b; depth.update(b); });
    current.push({ destroy: off });
    await invoke('book:watch', { key: 'hl:BTC' });
    await waitFor(() => books >= 2, 30000, 'two order book updates');
    const r = depth.canvas.getBoundingClientRect();
    await mouse.move(r.left + r.width * 0.36, r.top + r.height * 0.5);
    await sleep(400);
    return { books, bidLevels: last.bids.length, askLevels: last.asks.length, bestBid: last.bids[0][0], bestAsk: last.asks[0][0], spreadBps: round(last.spreadBps, 3), canvas: { css: [Math.round(r.width), Math.round(r.height)], bitmap: [depth.canvas.width, depth.canvas.height], dpr: window.devicePixelRatio }, chartBars: p.bars.length };
  },

  // ---------------------------------------------------------------- 5-second bars built from real trades
  async 'five-sec'() {
    reset('5s bars aggregated from real Hyperliquid trades + CVD (aggressor side) — hl:BTC');
    const p = await panel({ key: 'hl:BTC', tf: '5s', indicators: [{ type: 'volume' }, { type: 'ema', params: { n: 12 } }, { type: 'cvd' }] }, { minBars: 12 });
    const n0 = p.bars.length;
    let live = 0;
    const off = bus.on('bar', (d) => { if (d.key === 'hl:BTC' && d.tf === '5s') live++; });
    // Let real trades accumulate: at least two new bars, and 40 bars in total (up to 4 minutes).
    await waitFor(() => p.bars.length >= n0 + 2, 60000, 'two new 5s bars');
    await waitFor(() => p.bars.length >= 40, 240000, '40 trade-built 5s bars').catch(() => {});
    off();
    // Keep normal candle widths: show the latest 90 slots (fewer bars simply leave space on the left).
    view(p, 90, 6);
    await sleep(500);
    const stats = await invoke('harness:stats');
    const gaps = p.bars.slice(1).filter((b, i) => b.t - p.bars[i].t > 5000).length;
    return { barsAtLoad: n0, barsNow: p.bars.length, liveBarEvents: live, bucketsWithoutTrades: gaps, withBuyV: p.bars.filter((b) => Number.isFinite(b.buyV)).length, note: p.srcEl.textContent, tradesCollected: stats.tradesByCoin.BTC, ws: { msgs: stats.wsMsgs, reconnects: stats.reconnects }, http: stats.http && { requests: stats.http.requests, ok: stats.http.ok, retries: stats.http.retries, failures: stats.http.failures }, clockOffsetMs: stats.clock.offsetMs };
  },

  // ---------------------------------------------------------------- every timeframe through one panel
  async timeframes() {
    reset('all 14 timeframes through one panel (indicators and drawings survive each switch) — hl:ETH');
    const p = await panel({ key: 'hl:ETH', tf: '1h', indicators: [{ type: 'volume' }, { type: 'ema', params: { n: 20 } }, { type: 'rsi' }] });
    const hid = p.drawings.add({ type: 'hline', pts: [{ t: p.bars[p.bars.length - 1].t, p: p.bars[p.bars.length - 1].c }], text: 'kept across timeframes' });
    const out = {};
    for (const tf of ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M']) {
      await p.setTimeframe(tf);
      await waitFor(() => !p.loading, 30000, `${tf} history`);
      const b = p.bars, n = b.length;
      const steps = n > 1 ? b.slice(1).map((x, i) => x.t - b[i].t) : [];
      out[tf] = {
        bars: n, first: n ? new Date(b[0].t).toISOString().slice(0, 16) : null, last: n ? new Date(b[n - 1].t).toISOString().slice(0, 19) : null,
        minStepS: steps.length ? Math.min(...steps) / 1000 : null, indicators: p.inds.size, drawingKept: p.drawings.list().some((d) => d.id === hid),
        note: p.srcEl.textContent.slice(0, 160),
      };
    }
    await p.setTimeframe('1d');
    await waitFor(() => !p.loading, 30000, '1d history');
    view(p, 200, 6);
    await sleep(400);
    return out;
  },

  // ---------------------------------------------------------------- live gap + feed reconnect are refilled from REST
  async 'live-gaps'() {
    reset('live gap + feed reconnect: missing bars refilled from REST, never drawn across — hl:BTC 1m');
    // Wrapper over the real data source. Its first history answer lacks the newest K bars and live bars
    // are held back until released, so the first live bar lands K buckets past the loaded tail (what a
    // reconnect or a laptop sleep produces). feedState can be overridden to play a feed outage.
    const K = 6;
    let hold = true, feed = null;
    const hist = [];
    const wrap = {
      async history(key, tf, o = {}) { hist.push({ ...o }); const r = await ds.history(key, tf, o); return hist.length === 1 ? { ...r, bars: r.bars.slice(0, -K) } : r; },
      subscribe: (key, tf, fn) => ds.subscribe(key, tf, (b) => { if (!hold) fn(b); }),
      subscribeTrades: (key, fn) => ds.subscribeTrades(key, fn),
      funding: (c, d) => ds.funding(c, d), oi: (c) => ds.oi(c),
      feedState: (key) => feed || ds.feedState(key),
      onFeeds: (fn) => ds.onFeeds(fn),
    };
    const p = createChart(host, { dataSource: wrap, state: { key: 'hl:BTC', tf: '1m', indicators: [{ type: 'volume' }, { type: 'ema', params: { n: 20 } }, { type: 'rsi' }] } });
    current.push(p);
    await p.ready;
    await waitFor(() => p.bars.length > 50, 30000, 'history');
    const contiguous = (bars, last = 40) => bars.slice(-last).every((b, i, a) => !i || b.t - a[i - 1].t === 60e3);
    const n0 = p.bars.length, tail0 = p.bars[n0 - 1].t;
    hold = false;                                          // the next live bar arrives K buckets past the tail
    await waitFor(() => p.gapNote, 30000, 'gap refill after the first live bar');
    const ema = [...p.inds.values()].find((i) => i.type === 'ema');
    const info = { gap: {
      barsAtLoad: n0, lastLoadedBar: new Date(tail0).toISOString().slice(11, 16), barsAfterRefill: p.bars.length, refetch: hist[1], note: p.gapNote,
      tailContiguous: contiguous(p.bars), emaAtLast: round(ema.vals[ema.def.plots[0].key]?.[p.bars.length - 1]), badge: p.staleEl.hidden ? '' : p.staleEl.textContent,
    } };
    // Feed outage: the badge must stay up through 'connecting' (it used to flicker off), then a
    // reconnect after a minute boundary must refetch the bars the held-back stream never delivered.
    hold = true;
    feed = { state: 'down', lastMsgAt: Date.now() - 2000, name: 'Hyperliquid WS (harness override)' };
    p._checkStale();
    const down = { text: p.staleEl.textContent, bad: p.staleEl.classList.contains('bad') };
    feed = { ...feed, state: 'connecting' };
    p._checkStale();
    const connecting = { text: p.staleEl.textContent, bad: p.staleEl.classList.contains('bad'), visible: !p.staleEl.hidden };
    const nBefore = p.bars.length, lastBefore = p.bars[nBefore - 1].t, histBefore = hist.length;
    const minute = Math.floor(Date.now() / 60e3);
    await waitFor(() => Math.floor(Date.now() / 60e3) > minute, 65000, 'a minute boundary while the feed is down');
    await sleep(3000);
    const stillDown = { text: p.staleEl.textContent, bars: p.bars.length };
    p.gapNote = '';
    feed = null;                                           // back to the real feed state (live)
    p._checkStale();
    await waitFor(() => p.gapNote && hist.length > histBefore, 20000, 'tail refetch after reconnect');
    hold = false;
    await sleep(1500);
    info.reconnect = {
      badgeDown: down, badgeConnecting: connecting, whileDown: stillDown, barsBefore: nBefore, lastBarBefore: new Date(lastBefore).toISOString().slice(11, 16),
      barsAfter: p.bars.length, lastBarAfter: new Date(p.bars[p.bars.length - 1].t).toISOString().slice(11, 16), refetch: hist[hist.length - 1], note: p.gapNote,
      tailContiguous: contiguous(p.bars), badgeAfter: p.staleEl.hidden ? '' : p.staleEl.textContent,
    };
    view(p, 120);
    return info;
  },

  // ---------------------------------------------------------------- a refused subscription shows, is shared, and recovers on RETRY
  async 'sub-fail'() {
    reset('refused live subscription: both charts show NOT SUBSCRIBED; RETRY subscribes again — hl:ETH 1m');
    const subCalls = [];
    let failNext = 1;
    const ds2 = createDataSource({
      invoke: async (ch, arg) => {
        if (ch === 'chart:sub') { subCalls.push(arg); if (failNext > 0) { failNext--; throw new Error('engine refused the subscription (harness fault)'); } }
        return invoke(ch, arg);
      },
      bus, state,
    });
    current.push({ destroy: () => ds2.destroy() });
    const left = h('div', { style: { position: 'absolute', left: '0', top: '0', bottom: '0', width: '50%' } });
    const right = h('div', { style: { position: 'absolute', right: '0', top: '0', bottom: '0', width: '50%', borderLeft: '1px solid #1c1f24' } });
    host.append(left, right);
    const mk = (el) => { const p = createChart(el, { dataSource: ds2, state: { key: 'hl:ETH', tf: '1m', indicators: [{ type: 'volume' }] } }); current.push(p); return p; };
    const a = mk(left), b = mk(right);
    await Promise.all([a.ready, b.ready]);
    await waitFor(() => a.subError && b.subError, 10000, 'NOT SUBSCRIBED on both charts');
    const info = { afterFailure: { a: a.staleEl.textContent, b: b.staleEl.textContent, retryShown: !a.retryBtn.hidden && !b.retryBtn.hidden, chartSubCalls: subCalls.length } };
    a.lastLiveAt = 0;
    await mouse.click(...center(a.retryBtn));
    await waitFor(() => !a.subError && a.lastLiveAt > 0, 20000, 'live bars on A after RETRY');
    info.afterRetryA = { aBadge: a.staleEl.hidden ? '' : a.staleEl.textContent, bBadge: b.staleEl.textContent, chartSubCalls: subCalls.length };
    b.lastLiveAt = 0;
    await mouse.click(...center(b.retryBtn));
    await waitFor(() => !b.subError && b.lastLiveAt > 0, 20000, 'live bars on B after RETRY');
    info.afterRetryB = { bBadge: b.staleEl.hidden ? '' : b.staleEl.textContent, chartSubCalls: subCalls.length, retryHidden: a.retryBtn.hidden && b.retryBtn.hidden };
    return info;
  },

  // ---------------------------------------------------------------- unreadable saved state is never overwritten
  async 'persist-fail'() {
    reset('saved drawings / chart settings that cannot be read: shown, not overwritten, recovered on RETRY — hl:SOL 1h');
    const hist = await ds.history('hl:SOL', '1h', { limit: 120 });
    const b = hist.bars, n = b.length;
    const storedDrawings = [
      { id: 'saved-1', type: 'hline', pts: [{ t: b[n - 30].t, p: b[n - 30].c }], color: '#35c9d6', text: 'saved before' },
      { id: 'saved-2', type: 'trend', pts: [{ t: b[n - 100].t, p: b[n - 100].l }, { t: b[n - 40].t, p: b[n - 40].l }], color: '#f5a623' },
    ];
    await invoke('ui:set', { key: 'drawings:hl:SOL', value: storedDrawings });
    const storedState = { v: 1, key: 'hl:SOL', tf: '4h', type: 'candles', indicators: [{ type: 'rsi' }] };
    await invoke('ui:set', { key: 'chart:harness-fail', value: storedState });
    await invoke('harness:fault', { channel: 'ui:get', match: 'drawings:hl:SOL', times: 1, error: 'disk read failed (harness fault)' });
    await invoke('harness:fault', { channel: 'ui:get', match: 'chart:harness-fail', times: 1, error: 'disk read failed (harness fault)' });
    const p = createChart(host, { dataSource: ds, id: 'harness-fail', key: 'hl:SOL', tf: '1h' });
    current.push(p);
    await p.ready;
    await waitFor(() => p.bars.length > 50, 30000, 'history');
    const d = p.drawings;
    await waitFor(() => !d.warnEl.hidden, 5000, 'drawings load failure shown');
    const info = { afterFailedRead: { warn: d.warnText.textContent, items: d.items.length, header: p.srcEl.textContent.match(/saved chart settings[^·]*/)?.[0] || null } };
    // The user keeps working: a new drawing and a timeframe change must not overwrite what is stored.
    d.add({ type: 'hline', pts: [{ t: b[n - 1].t, p: b[n - 1].c }], color: '#f0e442', text: 'drawn while unreadable' });
    await p.setTimeframe('15m');
    await sleep(1200);
    info.storedWhileUnreadable = { drawings: ((await invoke('ui:get', { key: 'drawings:hl:SOL' })) || []).length, chartTf: ((await invoke('ui:get', { key: 'chart:harness-fail' })) || {}).tf };
    await mouse.click(...center(d.warnEl.querySelector('button')));
    await waitFor(() => d.items.length === 3 && d.warnEl.hidden, 5000, 'drawings recovered after RETRY');
    await sleep(800);
    info.afterRetry = { items: d.list().map((x) => x.id.startsWith('saved') ? x.id : x.text), stored: ((await invoke('ui:get', { key: 'drawings:hl:SOL' })) || []).length };
    view(p, 200);
    return info;
  },

  // ---------------------------------------------------------------- bounded memory: older pages stop at maxBars, live growth releases old bars
  async cap() {
    reset('in-memory bar limit: hl:BTC 1m (maxBars 1500, scroll back) · hl:BTC 1s (maxBars 100, live growth)');
    const top = h('div', { style: { position: 'absolute', left: '0', right: '0', top: '0', height: '50%' } });
    const bottom = h('div', { style: { position: 'absolute', left: '0', right: '0', bottom: '0', height: '50%', borderTop: '1px solid #1c1f24' } });
    host.append(top, bottom);
    const p = await panel({ key: 'hl:BTC', tf: '1m', indicators: [{ type: 'volume' }, { type: 'ema', params: { n: 20 } }] }, { host: top, maxBars: 1500 });
    const n0 = p.bars.length;
    p.chart.timeScale().setVisibleLogicalRange({ from: -20, to: 140 });
    await waitFor(() => p.noOlder && !p.loadingOlder, 30000, 'older page stopped at the limit');
    const info = { scrollBack: { barsAtLoad: n0, barsAfter: p.bars.length, capNote: p.capNote } };
    view(p, 150);
    const q = await panel({ key: 'hl:BTC', tf: '1s', indicators: [{ type: 'volume' }, { type: 'ema', params: { n: 12 } }] }, { host: bottom, maxBars: 100, minBars: 20 });
    view(q, 40, 4);
    await sleep(200);
    const first0 = q.bars[0].t, nq = q.bars.length, r0 = range(q);
    await waitFor(() => q.bars[0].t > first0 && q.capNote, 180000, 'oldest 1s bars released after live growth');
    const r1 = range(q);
    info.liveTrim = {
      barsAtLoad: nq, barsNow: q.bars.length, oldestBefore: new Date(first0).toISOString().slice(11, 19), oldestNow: new Date(q.bars[0].t).toISOString().slice(11, 19),
      // The view keeps its distance to the latest bar across the trim (indices shift, the picture does not).
      capNote: q.capNote, rightOffsetBefore: round(r0.to - (nq - 1)), rightOffsetAfter: round(r1.to - (q.bars.length - 1)), visibleBarsBefore: round(r0.to - r0.from), visibleBarsAfter: round(r1.to - r1.from),
    };
    return info;
  },
};

window.harness.onRun(async (name) => {
  const fn = scenarios[name];
  if (!fn) { window.harness.done({ name, ok: false, error: 'unknown scenario' }); return; }
  try {
    await cleanSlate();
    pageErrors.length = 0;
    const info = await fn();
    await frame();
    await sleep(300);
    // Any uncaught page error while the scenario ran fails it, even if its checks passed.
    if (pageErrors.length) { window.harness.done({ name, ok: false, error: `page errors: ${[...new Set(pageErrors)].join(' | ').slice(0, 400)}`, info }); return; }
    window.harness.done({ name, ok: true, info });
  } catch (e) {
    console.error(e);
    window.harness.done({ name, ok: false, error: String(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e) });
  }
});
window.addEventListener('error', (e) => {
  pageErrors.push(e.message);
  const stack = e.error && e.error.stack ? e.error.stack.split('\n').slice(1, 7).map((l) => l.trim().replace(/\(?file:\S*\/(renderer|test)\//, '($1/')).join(' < ') : `${e.filename}:${e.lineno}`;
  window.harness.log('window error:', e.message, stack);
});
window.addEventListener('unhandledrejection', (e) => { pageErrors.push(String(e.reason)); window.harness.log('unhandled rejection:', String(e.reason && e.reason.stack ? e.reason.stack : e.reason)); });
window.harness.ready();
