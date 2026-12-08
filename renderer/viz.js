// Canvas visuals: the welcome sequence (AXIOM identity), the Neural Core and the terminal's
// sector market map.
// Honesty rules: nothing here invents activity. The welcome animation is pure decoration and
// claims no status; NeuralCore pulses only when pulse() is called by a real event, and every
// label it draws comes from the data passed to setSources()/setTargets(). The market map draws
// only the tiles it is given; tile size and colour are the caller's real values.
const BLUE = '#2aa7ff', ORANGE = '#ff9a3c', MAG = '#ff2e88', GREEN = '#2dffa0', RED = '#ff3d77', GREY = '#5a5f68';

// Deterministic PRNG so the string layout is stable for a given id (layout only, never data).
export function rng(seed) {
  let a = 0;
  for (let i = 0; i < seed.length; i++) a = (Math.imul(a, 31) + seed.charCodeAt(i)) | 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bez(s, t, out) {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  out[0] = a * s.x0 + b * s.x1 + c * s.x2 + d * s.x3;
  out[1] = a * s.y0 + b * s.y1 + c * s.y2 + d * s.y3;
  return out;
}

// DPR-capped canvas sizing.
export function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// Horizontal colour ramps, hourglass style: warm at the edges, blue in the throat.
function ramps(ctx, w) {
  const mk = (stops) => { const g = ctx.createLinearGradient(0, 0, w, 0); stops.forEach(([p, c]) => g.addColorStop(p, c)); return g; };
  return [
    mk([[0, MAG], [0.2, ORANGE], [0.4, BLUE], [0.5, '#ffd0e6'], [0.6, BLUE], [0.8, ORANGE], [1, MAG]]),
    mk([[0, BLUE], [0.22, MAG], [0.4, ORANGE], [0.5, '#ffffff'], [0.62, ORANGE], [0.82, BLUE], [1, MAG]]),
    mk([[0, ORANGE], [0.25, MAG], [0.43, BLUE], [0.5, '#ff9ac8'], [0.57, BLUE], [0.78, MAG], [1, ORANGE]]),
  ];
}

// ------------------------------------------------------------------ welcome
// runWelcome(root) draws the data-strings hourglass; greet(name) types the greeting once the
// name is known from settings. It makes no claims about system state; the caller (boot.js)
// owns status text and exit timing. Returns { greet(name), exit(onDone), stop() }.
export function runWelcome(root) {
  const canvas = root.querySelector('#wcanvas');
  const title = root.querySelector('#wtitle');
  const r = rng('welcome');
  const N = 420;
  const strings = Array.from({ length: N }, (_, i) => ({
    side: i % 2, a: r(), b: r(), g: (r() * 3) | 0, delay: r() * 1.4, speed: 0.5 + r() * 0.6, alpha: 0.08 + r() * 0.24, phase: r() * 6.28,
  }));
  let running = true, raf = 0;
  const t0 = performance.now();
  const pt = [0, 0];

  function frame(now) {
    if (!running) return;
    const t = (now - t0) / 1000;
    const { ctx, w, h } = fit(canvas);
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    const grads = ramps(ctx, w);
    const cx = w / 2, cy = h * 0.44;
    ctx.lineWidth = 0.7;
    for (const s of strings) {
      const prog = Math.min(1, Math.max(0, (t - s.delay) * s.speed));
      if (prog <= 0) continue;
      const left = s.side === 0;
      const xe = left ? -20 : w + 20;
      // fan: wide spread at the edges, pinched at the centre
      const ye = cy + (s.a - 0.5) * h * (1.5 + 0.5 * s.b);
      const sway = Math.sin(t * 0.5 + s.phase) * 16;
      const seg = { x0: xe, y0: ye + sway, x1: xe + (cx - xe) * 0.55, y1: ye + sway * 0.6, x2: cx - (cx - xe) * 0.22, y2: cy + (ye - cy) * 0.03, x3: cx, y3: cy };
      ctx.strokeStyle = grads[s.g];
      ctx.globalAlpha = s.alpha * Math.min(1, t / 1.2);
      ctx.beginPath();
      const steps = 24;
      for (let i = 0; i <= steps; i++) {
        bez(seg, (i / steps) * prog, pt);
        i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1]);
      }
      ctx.stroke();
      // travelling particle along the string (decoration only)
      const pp = ((t * 0.22 * s.speed + s.b) % 1);
      if (pp < prog && s.a > 0.25) {
        bez(seg, pp, pt);
        ctx.globalAlpha = 0.8; ctx.fillStyle = '#fff';
        ctx.beginPath(); ctx.arc(pt[0], pt[1], 1, 0, 6.3); ctx.fill();
      }
    }
    const flare = Math.min(1, Math.max(0, (t - 1.2) / 1.2));
    if (flare > 0) {
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 220);
      g.addColorStop(0, `rgba(255,255,255,${0.42 * flare})`); g.addColorStop(0.12, `rgba(255,110,180,${0.18 * flare})`); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.fillRect(cx - 220, cy - 220, 440, 440);
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    raf = requestAnimationFrame(frame);
  }
  raf = requestAnimationFrame(frame);

  // Greeting: the name comes from settings; with no name set the greeting is just "Welcome".
  const timers = [];
  let greeted = false;
  function greet(name) {
    if (greeted) return;
    greeted = true;
    title.replaceChildren();
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    const text = clean ? `Welcome, ${clean}` : 'Welcome';
    const spans = [...text].map((ch) => { const s = document.createElement('span'); s.textContent = ch; title.appendChild(s); return s; });
    const dot = document.createElement('span'); dot.textContent = '.'; dot.className = 'gdot'; title.appendChild(dot); spans.push(dot);
    const lag = Math.max(0, 900 - (performance.now() - t0));
    spans.forEach((s, i) => timers.push(setTimeout(() => s.classList.add('in'), lag + i * 55)));
  }

  function stop() { running = false; cancelAnimationFrame(raf); timers.forEach(clearTimeout); }
  function exit(onDone) {
    timers.forEach(clearTimeout);
    root.classList.add('out');
    try { onDone && onDone(); } catch (e) { console.error(e); }
    setTimeout(() => { stop(); root.remove(); }, 900);
  }
  return { greet, exit, stop };
}

// ------------------------------------------------------------------ neural core
const TONE = { long: GREEN, short: RED, close: ORANGE };

// Status colour for an agent/source as reported by the registry. Unknown or never-run is grey:
// nothing is drawn green unless the data says its last task succeeded.
export function statusColor(status, lastOk) {
  if (status === 'running') return ORANGE;
  if (status === 'error') return RED;
  if (status === 'paused' || status === 'disabled') return GREY;
  if (status === 'idle' && lastOk === true) return GREEN;
  if (status === 'idle' && lastOk === false) return RED;
  return GREY;
}

// Strings drawn for a source (an agent): none until it has completed a run, then in proportion to
// its share of completed runs. An agent that is running its first cycle right now gets a few, so
// that run has something to pulse on. Nothing is drawn for an agent that has done nothing (UI-10).
export function sourceStrings(it) {
  const w = Number(it && it.weight);
  if (w > 0) return Math.round(8 + 58 * Math.min(1, w));
  return it && it.status === 'running' ? 4 : 0;
}

export class NeuralCore {
  // sources: [{ id, label, status, lastOk, weight 0..1 }]  targets: [{ id, label, score, pos }]
  // The picture is still unless something real is happening: it moves only while a pulse requested
  // by a real event is travelling, the centre is flashing from one, or `state` is 'thinking' (the
  // orchestrator is running). With nothing to animate the frame loop stops; the next real event or
  // data change (pulse, setSources, setTargets, state, selected, resize) draws again.
  constructor(canvas, onPick) {
    this.canvas = canvas; this.onPick = onPick;
    this.sources = []; this.targets = [];
    this.strings = []; this.pulses = []; this.groups = {};
    this._state = 'idle'; this._selected = '';
    this.energy = 0;              // 0 = still; eases to 1 only while real activity is shown
    this.dirty = true; this.size = [0, 0];
    this.running = false; this.raf = 0; this.visible = true;
    canvas.addEventListener('click', (e) => this.click(e));
    canvas.addEventListener('mousemove', (e) => { canvas.style.cursor = this.hit(e) ? 'pointer' : 'default'; });
    // Draw only while the canvas is on screen (no hidden rAF work).
    if (typeof IntersectionObserver !== 'undefined') {
      this.io = new IntersectionObserver((es) => { this.visible = es.some((e) => e.isIntersecting); if (this.visible) this.start(); });
      this.io.observe(canvas);
    }
    if (typeof ResizeObserver !== 'undefined') { this.ro = new ResizeObserver(() => this.start()); this.ro.observe(canvas); }
    this.start();
  }

  get state() { return this._state; }
  set state(v) { if (v !== this._state) { this._state = v; this.start(); } }
  get selected() { return this._selected; }
  set selected(v) { if (v !== this._selected) { this._selected = v; this.start(); } }

  /** True while there is real activity left to animate. */
  active() { return this.pulses.length > 0 || (this.flash || 0) > 0.001 || this._state === 'thinking' || this.energy > 0; }

  start() {
    if (this.running) return;
    this.running = true;
    let lastDraw = 0;
    const loop = (now) => {
      if (!this.running) return;
      if (!this.visible || document.hidden || !this.canvas.isConnected) { this.running = false; return; }
      if (now - lastDraw >= 33) { // ~30 fps cap
        lastDraw = now; this.draw(now / 1000);
        // Nothing left to animate: stop here. No ambient motion, no idle frames.
        if (!this.active()) { this.running = false; this.last = 0; return; }
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  stop() { this.running = false; cancelAnimationFrame(this.raf); }
  destroy() { this.stop(); this.io?.disconnect(); this.ro?.disconnect(); }

  setSources(list) { this.sources = list || []; this.dirty = true; this.start(); }
  setTargets(list) { this.targets = list || []; this.dirty = true; this.start(); }

  hit(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < r.width - 140) return null;
    let best = null, bd = 22;
    for (const t of this.targets) { const g = this.groups['coin:' + t.id]; if (g && Math.abs(g.y - y) < bd) { bd = Math.abs(g.y - y); best = t; } }
    return best;
  }
  click(e) { const t = this.hit(e); if (t && this.onPick) this.onPick(t.id); }

  layout(w, h) {
    this.strings = []; this.groups = {};
    const cx = w / 2, cy = h / 2;
    this.cx = cx; this.cy = cy;
    const padL = 150, padR = 130, top = 14, bot = h - 14;
    const mk = (list, left, prefix) => {
      const n = list.length || 1;
      const band = (bot - top) / n;
      list.forEach((it, k) => {
        const id = prefix + it.id;
        const r = rng(id);
        const gy = top + band * (k + 0.5);
        const step = ((k * 2) % 3) * w * 0.022;
        const xe = left ? padL + step : w - padR - step;
        // Sources: strings only for work actually done. Targets exist only for a real, recent signal.
        const count = left ? sourceStrings(it) : Math.round(12 + 62 * Math.min(1, Math.abs(it.score || 0) * 1.6 + (it.pos ? 0.4 : 0)));
        this.groups[id] = { x: xe, y: gy, left, strings: [], item: it };
        for (let i = 0; i < count; i++) {
          const off = (r() - 0.5) * band * 0.86;
          const ye = gy + off;
          const xj = xe + (left ? -1 : 1) * r() * 22;
          const s = {
            x0: xj, y0: ye, x1: xj + (cx - xj) * (0.45 + r() * 0.15), y1: ye,
            x2: cx - (cx - xj) * (0.18 + r() * 0.1), y2: cy + (ye - cy) * 0.035, x3: cx, y3: cy,
            g: (r() * 3) | 0, alpha: 0.1 + r() * 0.26, phase: r() * 6.28, left, id,
          };
          this.strings.push(s); this.groups[id].strings.push(s);
        }
      });
    };
    mk(this.sources, true, '');
    mk(this.targets, false, 'coin:');
  }

  // Called only by real events (agent task finished, signal emitted, order filled...).
  // from/to: a source id, 'brain' (the centre) or a target id. n = number of pulse particles.
  pulse(from, to, n = 6, tone = '') {
    // A pulse shows activity happening now: one requested while the canvas is off screen is dropped,
    // not queued and replayed later as if it had just happened.
    if (!this.visible || (typeof document !== 'undefined' && document.hidden)) return false;
    // Sources may have changed since the last frame (an agent's first run): lay out before looking up.
    if (this.dirty && this.size[0] && this.size[1]) { this.layout(this.size[0], this.size[1]); this.dirty = false; }
    const inbound = to === 'brain';
    const g = this.groups[inbound ? from : 'coin:' + to] || this.groups[inbound ? from : to];
    if (!g || !g.strings.length) return false;
    for (let i = 0; i < n; i++) {
      const s = g.strings[(i * 7919 + this.pulses.length) % g.strings.length];
      this.pulses.push({ s, t: -i * 0.05, v: 0.5 + (i % 3) * 0.12, out: !inbound, color: TONE[tone] || '#fff', size: tone ? 2.4 : 1.6 });
    }
    if (inbound) this.flash = Math.min(1.5, (this.flash || 0) + 0.25);
    if (this.pulses.length > 500) this.pulses.splice(0, this.pulses.length - 500);
    this.start();
    return true;
  }

  draw(time) {
    const { ctx, w, h } = fit(this.canvas);
    if (!w || !h) return;
    if (this.dirty || this.size[0] !== w || this.size[1] !== h) { this.layout(w, h); this.size = [w, h]; this.dirty = false; this.grads = null; }
    if (!this.grads) this.grads = ramps(ctx, w);
    const dt = Math.min(0.05, time - (this.last || time)); this.last = time;
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    const pt = [0, 0];
    const think = this.state === 'thinking';
    // Motion follows real activity only: the strings sway while a pulse is travelling, the centre is
    // flashing from one, or the orchestrator is running; `energy` eases in and out and is exactly 0
    // (strings drawn at rest, loop stopped) otherwise.
    const live = this.pulses.length > 0 || think || (this.flash || 0) > 0.001;
    this.energy += ((live ? 1 : 0) - this.energy) * Math.min(1, dt * 3);
    if (!live && this.energy < 0.01) this.energy = 0;
    const energy = this.energy;

    ctx.lineWidth = 0.7;
    const STEPS = 18;
    for (const s of this.strings) {
      ctx.strokeStyle = this.grads[s.g];
      ctx.globalAlpha = s.alpha * (think ? 1.35 : 1);
      ctx.beginPath();
      for (let i = 0; i <= STEPS; i++) {
        const t = i / STEPS;
        bez(s, t, pt);
        const sw = energy ? Math.sin(time * 0.7 + s.phase + t * 5) * 3.2 * Math.sin(Math.PI * t) * energy : 0;
        i ? ctx.lineTo(pt[0], pt[1] + sw) : ctx.moveTo(pt[0], pt[1]);
      }
      ctx.stroke();
    }

    // pulses (each one was requested by a real event)
    for (let i = this.pulses.length - 1; i >= 0; i--) {
      const p = this.pulses[i];
      p.t += p.v * dt;
      if (p.t >= 1) { this.pulses.splice(i, 1); continue; }
      if (p.t < 0) continue;
      ctx.fillStyle = p.color;
      for (let k = 0; k < 6; k++) {
        const tt = p.t - k * 0.012;
        if (tt < 0) break;
        bez(p.s, p.out ? 1 - tt : tt, pt); // strings are stored edge -> centre
        ctx.globalAlpha = (1 - k / 6) * 0.9;
        ctx.beginPath(); ctx.arc(pt[0], pt[1], p.size * (1 - k / 9), 0, 6.3); ctx.fill();
      }
    }

    const cx = this.cx, cy = this.cy;
    this.flash = Math.max(0, (this.flash || 0) - dt * 0.8);
    const beat = 1 + this.flash * 0.25;
    const R = 78 * beat;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(0.1, 'rgba(255,170,215,0.55)');
    g.addColorStop(0.35, think ? 'rgba(255,46,136,0.22)' : 'rgba(42,167,255,0.16)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.textBaseline = 'middle';
    const MONO = '"Cascadia Mono", Consolas, monospace';
    for (const s of this.sources) {
      const gr = this.groups[s.id]; if (!gr) continue;
      ctx.fillStyle = statusColor(s.status, s.lastOk);
      ctx.beginPath(); ctx.arc(5, gr.y, 2.6, 0, 6.3); ctx.fill();
      ctx.textAlign = 'left';
      ctx.font = `11px ${MONO}`; ctx.fillStyle = 'rgba(230,230,230,.8)';
      ctx.fillText(String(s.label ?? s.id), 14, gr.y);
    }
    for (const t of this.targets) {
      const gr = this.groups['coin:' + t.id]; if (!gr) continue;
      const sel = t.id === this.selected;
      const x = w - 2, ty = t.pos ? gr.y - 7 : gr.y;
      const img = this.logo ? this.logo(t.id) : null;
      if (img) {
        ctx.save(); ctx.beginPath(); ctx.arc(x - 10, ty, 9, 0, 6.3); ctx.clip();
        try { ctx.drawImage(img, x - 19, ty - 9, 18, 18); } catch { /* not decodable */ }
        ctx.restore();
      }
      ctx.textAlign = 'right';
      ctx.font = `${sel ? 600 : 400} 11.5px ${MONO}`;
      ctx.fillStyle = sel ? '#f5a623' : 'rgba(230,230,230,.75)';
      ctx.fillText(String(t.label ?? t.id), x - 26, ty);
      if (t.pos && Number.isFinite(t.pos.pnl)) {
        ctx.font = `10.5px ${MONO}`;
        ctx.fillStyle = t.pos.side === 'long' ? GREEN : RED;
        ctx.fillText(`${t.pos.side} ${t.pos.pnl >= 0 ? '+' : ''}${t.pos.pnl.toFixed(1)}%`, x - 26, gr.y + 9);
      }
    }
    if (think) {
      ctx.textAlign = 'center'; ctx.font = `11px ${MONO}`; ctx.fillStyle = '#ff6fb0';
      ctx.fillText('thinking', cx, cy + 64);
    }
  }
}

// ------------------------------------------------------------------ market map (treemap)
// Squarified treemap (Bruls, Huizing, van Wijk). items: [{ v > 0, ... }] -> the same items with
// { x, y, w, h } added, areas proportional to v, filling the rectangle. Pure; tested.
export function squarify(items, x, y, w, h) {
  const list = (items || []).filter((i) => i && Number.isFinite(i.v) && i.v > 0).sort((a, b) => b.v - a.v);
  const total = list.reduce((a, i) => a + i.v, 0);
  const out = [];
  if (!total || !(w > 0) || !(h > 0)) return out;
  const scale = (w * h) / total;
  const nodes = list.map((item) => ({ item, a: item.v * scale }));
  let rx = x, ry = y, rw = w, rh = h, row = [];
  const worst = (r, side) => {
    let s = 0, max = 0, min = Infinity;
    for (const n of r) { s += n.a; if (n.a > max) max = n.a; if (n.a < min) min = n.a; }
    const s2 = s * s, side2 = side * side;
    return Math.max((side2 * max) / s2, s2 / (side2 * min));
  };
  const place = (r) => {
    const s = r.reduce((a, n) => a + n.a, 0);
    if (rw >= rh) { // column along the left edge
      const cw = Math.min(rw, s / rh); let yy = ry;
      for (const n of r) { const hh = n.a / cw; out.push({ ...n.item, x: rx, y: yy, w: cw, h: hh }); yy += hh; }
      rx += cw; rw -= cw;
    } else {        // row along the top edge
      const ch = Math.min(rh, s / rw); let xx = rx;
      for (const n of r) { const ww = n.a / ch; out.push({ ...n.item, x: xx, y: ry, w: ww, h: ch }); xx += ww; }
      ry += ch; rh -= ch;
    }
  };
  let i = 0;
  while (i < nodes.length) {
    const side = Math.min(rw, rh);
    if (!row.length || worst([...row, nodes[i]], side) <= worst(row, side)) { row.push(nodes[i]); i++; }
    else { place(row); row = []; }
  }
  if (row.length) place(row);
  return out;
}

// Diverging performance colour: t in [-1, 1] (already scaled by the caller). Red down, green up,
// near-black at zero, so a flat market reads as dark rather than as a colour.
export function heatColor(t) {
  if (t == null || !Number.isFinite(t)) return '#16181c';
  const a = Math.pow(Math.min(1, Math.abs(t)), 0.75);
  const base = [26, 29, 34], to = t >= 0 ? [14, 150, 96] : [196, 38, 50];
  const c = base.map((b, k) => Math.round(b + (to[k] - b) * a));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

// Canvas market map. setData({ groups: [{ key, label, chg, items: [{ id, label, v, chg }] }], range })
// draws groups (sector header + tiles) sized by v and coloured by chg / range. onPick(id) on click;
// title text for the hovered tile comes from tip(item, group).
export class MarketMap {
  constructor(canvas, { onPick, tip } = {}) {
    this.canvas = canvas; this.onPick = onPick; this.tip = tip;
    this.data = { groups: [], range: 5 }; this.tiles = []; this.heads = []; this.hover = null;
    canvas.addEventListener('mousemove', (e) => this.move(e));
    canvas.addEventListener('mouseleave', () => { this.hover = null; this.canvas.title = ''; this.draw(); });
    canvas.addEventListener('click', (e) => { const t = this.hit(e); if (t && this.onPick) this.onPick(t.id); });
    this.ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => this.draw()) : null;
    this.ro?.observe(canvas);
  }
  setData(d) { this.data = d || { groups: [], range: 5 }; this.draw(); }
  hit(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    return this.tiles.find((t) => x >= t.x && x < t.x + t.w && y >= t.y && y < t.y + t.h) || null;
  }
  move(e) {
    const t = this.hit(e);
    if (t !== this.hover) { this.hover = t; this.draw(); }
    const tip = t && this.tip ? this.tip(t, t.group) : '';
    if (this.canvas.title !== tip) this.canvas.title = tip;
    this.canvas.style.cursor = t ? 'pointer' : 'default';
  }
  draw() {
    const { ctx, w, h } = fit(this.canvas);
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    const groups = (this.data.groups || []).map((g) => ({ ...g, v: g.items.reduce((a, i) => a + (i.v > 0 ? i.v : 0), 0) })).filter((g) => g.v > 0);
    const range = this.data.range || 5;
    const HEAD = 14;
    this.tiles = []; this.heads = [];
    const MONO = '"Cascadia Mono", Consolas, monospace';
    for (const g of squarify(groups, 0, 0, w, h)) {
      const showHead = this.data.flat !== true && g.h > HEAD * 2.4 && g.w > 44;
      const hh = showHead ? HEAD : 0;
      for (const t of squarify(g.items, g.x, g.y + hh, g.w, g.h - hh)) this.tiles.push({ ...t, group: g });
      if (showHead) this.heads.push({ g, x: g.x, y: g.y, w: g.w });
    }
    ctx.textBaseline = 'middle';
    for (const t of this.tiles) {
      ctx.fillStyle = heatColor(Number.isFinite(t.chg) ? t.chg / range : null);
      ctx.fillRect(t.x, t.y, t.w, t.h);
      ctx.strokeStyle = '#000'; ctx.lineWidth = 1; ctx.strokeRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
      if (t === this.hover) { ctx.strokeStyle = '#f5a623'; ctx.strokeRect(t.x + 1, t.y + 1, t.w - 2, t.h - 2); }
      if (t.w < 26 || t.h < 13) continue;
      const big = t.w > 70 && t.h > 34;
      const fs = big ? Math.min(15, Math.max(10, Math.sqrt(t.w * t.h) / 7)) : 9.5;
      const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,255,255,.95)';
      ctx.font = `700 ${fs}px ${MONO}`;
      const lab = String(t.label);
      const twoLines = t.h >= fs * 2.6 && Number.isFinite(t.chg);
      ctx.save(); ctx.beginPath(); ctx.rect(t.x + 1, t.y + 1, t.w - 2, t.h - 2); ctx.clip();
      ctx.fillText(lab, cx, twoLines ? cy - fs * 0.55 : cy);
      if (twoLines) {
        ctx.font = `${Math.max(9, fs * 0.8)}px ${MONO}`; ctx.fillStyle = 'rgba(255,255,255,.8)';
        ctx.fillText(`${t.chg > 0 ? '+' : ''}${t.chg.toFixed(2)}%`, cx, cy + fs * 0.6);
      }
      ctx.restore();
    }
    for (const hd of this.heads) {
      ctx.fillStyle = 'rgba(0,0,0,.82)'; ctx.fillRect(hd.x, hd.y, hd.w, HEAD);
      ctx.strokeStyle = '#000'; ctx.strokeRect(hd.x + 0.5, hd.y + 0.5, hd.w - 1, HEAD - 1);
      ctx.save(); ctx.beginPath(); ctx.rect(hd.x + 2, hd.y, hd.w - 4, HEAD); ctx.clip();
      ctx.textAlign = 'left'; ctx.font = `600 10px ${MONO}`; ctx.fillStyle = '#f5a623';
      const label = `${hd.g.label}`;
      ctx.fillText(label, hd.x + 4, hd.y + HEAD / 2 + 0.5);
      if (Number.isFinite(hd.g.chg)) {
        const lw = ctx.measureText(label).width;
        ctx.fillStyle = hd.g.chg > 0 ? '#16c784' : hd.g.chg < 0 ? '#ea3943' : '#8b929e';
        ctx.fillText(`${hd.g.chg > 0 ? '+' : ''}${hd.g.chg.toFixed(2)}%`, hd.x + 10 + lw, hd.y + HEAD / 2 + 0.5);
      }
      ctx.restore();
    }
  }
  destroy() { this.ro?.disconnect(); }
}
