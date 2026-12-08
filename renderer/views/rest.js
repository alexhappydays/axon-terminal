// REST: a calm full-window scene to leave on screen. Nothing stops while it is shown: the engine,
// both desks, agents and alerts keep running exactly as before (a view only changes what is drawn).
// Desktop notifications still come from the main process; on top of that REST shows its own quiet
// cards for real events it receives (memecoin entries/exits, live approvals waiting, price alerts,
// the kill switch). Honesty rule carried from viz.js: the scene is decoration and claims nothing;
// the core pulses only when a real event arrives, and every status word comes from engine state.
// Esc (or the button, or any F-key) returns to the view you came from. F9 or command REST opens it.
import { h, mountKids, bus, state, showView, perFrame, registerView } from '../ui/core.js';

const BLUE = '#2aa7ff', ORANGE = '#ff9a3c', MAG = '#ff2e88', GREEN = '#2dffa0', RED = '#ff3d77';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export function rng(seed) {
  let a = 0;
  for (let i = 0; i < seed.length; i++) a = (Math.imul(a, 31) + seed.charCodeAt(i)) | 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Events worth a card, from two consecutive memecoin desk snapshots. First snapshot: none. */
export function memeEvents(prev, next) {
  if (!prev || !next) return [];
  const out = [];
  for (const env of ['paper', 'live']) {
    const a = prev[env], b = next[env];
    if (!a || !b) continue;
    // Compare OPEN positions: a live buy is PENDING first and only becomes OPEN when it lands.
    const had = new Set(a.positions.filter((p) => p.status === 'OPEN').map((p) => p.id)), closedBefore = new Set(a.closed.map((p) => p.id));
    for (const p of b.positions) if (!had.has(p.id) && p.status === 'OPEN') out.push({ tone: 'in', title: `${env === 'live' ? 'LIVE' : 'Paper'} entry · ${p.symbol}`, body: `${p.costSol == null ? '' : p.costSol.toFixed(4) + ' SOL · '}${p.strategy}` });
    for (const p of b.closed) if (!closedBefore.has(p.id)) out.push({ tone: p.pnlSol > 0 ? 'up' : 'dn', title: `${env === 'live' ? 'LIVE' : 'Paper'} exit · ${p.symbol}`, body: `${p.pnlSol == null ? '' : (p.pnlSol >= 0 ? '+' : '−') + Math.abs(p.pnlSol).toFixed(4) + ' SOL · '}${String(p.exitReason || '').split(' ')[0]}` });
  }
  const seen = new Set((prev.proposals || []).map((p) => p.id));
  for (const p of next.proposals || []) if (!seen.has(p.id)) out.push({ tone: 'act', title: `Live approval needed · ${p.symbol}`, body: `${p.sizeSol} SOL · open MEMECOINS within 60 s`, go: 'meme', sticky: true });
  if (!prev.killed && next.killed) out.push({ tone: 'dn', title: 'Kill switch tripped', body: 'New entries are blocked. Exits keep running.', sticky: true });
  return out;
}

/** One quiet line of real status. Missing data says so; nothing is filled in. */
export function statusLine(m) {
  if (!m) return 'memecoin desk · waiting for engine';
  const b = m[m.cfg.env];
  const feeds = Object.values(m.health || {});
  const ready = feeds.filter((f) => f.status === 'READY').length;
  const parts = [`memecoin desk · ${m.cfg.env.toUpperCase()} · ${m.running ? (m.cfg.paused ? 'paused' : 'running') : 'stopped'}`, `feeds ${ready}/${feeds.length}`];
  if (b) parts.push(`${b.positions.length} open`, `today ${b.todaySol >= 0 ? '+' : '−'}${Math.abs(b.todaySol).toFixed(3)} SOL`);
  if (m.killed) parts.push('KILL SWITCH');
  return parts.join(' · ');
}

// =====================================================================================
// Scene: strings drifting in from both edges into a slowly breathing core (the welcome
// sequence's language, made continuous and calm).
// =====================================================================================
function scene(canvas) {
  const r = rng('rest');
  const N = 300;
  const S = Array.from({ length: N }, (_, i) => ({ side: i % 2, a: r(), b: r(), g: (r() * 3) | 0, alpha: 0.07 + r() * 0.22, phase: r() * 6.283, sp: 0.35 + r() * 0.5, len: 0.55 + r() * 0.45 }));
  const stars = Array.from({ length: 140 }, () => ({ x: r(), y: r(), z: 0.2 + r() * 0.8, tw: r() * 6.283 }));
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let raf = 0, running = false, last = 0, pulse = 0, w = 0, h = 0, grads = null;
  const t0 = performance.now();
  const pt = [0, 0];
  const bez = (s, t) => { const u = 1 - t, A = u * u * u, B = 3 * u * u * t, C = 3 * u * t * t, D = t * t * t; pt[0] = A * s.x0 + B * s.x1 + C * s.x2 + D * s.x3; pt[1] = A * s.y0 + B * s.y1 + C * s.y2 + D * s.y3; };

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const mk = (stops) => { const g = ctx.createLinearGradient(0, 0, w, 0); stops.forEach(([p, c]) => g.addColorStop(p, c)); return g; };
    grads = [
      mk([[0, MAG], [0.22, ORANGE], [0.42, BLUE], [0.5, '#ffd0e6'], [0.58, BLUE], [0.78, ORANGE], [1, MAG]]),
      mk([[0, BLUE], [0.24, MAG], [0.42, ORANGE], [0.5, '#ffffff'], [0.6, ORANGE], [0.8, BLUE], [1, MAG]]),
      mk([[0, ORANGE], [0.26, MAG], [0.44, BLUE], [0.5, '#ff9ac8'], [0.56, BLUE], [0.76, MAG], [1, ORANGE]]),
    ];
    return ctx;
  }
  let ctx = null;
  function draw(now) {
    if (!running) return;
    raf = requestAnimationFrame(draw);
    if (now - last < 1000 / 45) return;   // ~45 fps is plenty for a slow scene and saves the CPU for trading
    last = now;
    if (canvas.clientWidth !== w || canvas.clientHeight !== h || !ctx) ctx = size();
    const t = reduce ? 8 : (now - t0) / 1000;
    pulse *= 0.965;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    // stars
    for (const s of stars) {
      const x = ((s.x + t * 0.004 * s.z) % 1) * w, y = s.y * h;
      ctx.globalAlpha = (0.15 + 0.35 * s.z) * (0.6 + 0.4 * Math.sin(t * 0.8 + s.tw));
      ctx.fillStyle = '#9fb4d0'; ctx.fillRect(x, y, s.z * 1.4, s.z * 1.4);
    }
    ctx.globalCompositeOperation = 'lighter';
    const cx = w / 2, cy = h * 0.47;
    const breathe = 0.5 + 0.5 * Math.sin(t * 0.42);      // ~15 s breathing cycle
    ctx.lineWidth = 0.7;
    for (const s of S) {
      const left = s.side === 0, xe = left ? -30 : w + 30;
      const spread = 1.25 + 0.35 * breathe + 0.4 * s.b;
      const ye = cy + (s.a - 0.5) * h * spread;
      const sway = Math.sin(t * 0.22 * s.sp + s.phase) * (18 + 10 * breathe);
      const pinch = 0.02 + 0.05 * (1 - breathe);
      const seg = { x0: xe, y0: ye + sway, x1: xe + (cx - xe) * 0.5, y1: ye + sway * 0.5, x2: cx - (cx - xe) * 0.2, y2: cy + (ye - cy) * pinch, x3: cx, y3: cy };
      ctx.strokeStyle = grads[s.g];
      ctx.globalAlpha = s.alpha * (0.75 + 0.25 * breathe) + pulse * 0.12;
      ctx.beginPath();
      for (let i = 0; i <= 20; i++) { bez(seg, (i / 20) * s.len); i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1]); }
      ctx.stroke();
      if (s.a > 0.3 && s.a < 0.7) {
        const pp = (t * 0.05 * s.sp + s.b) % 1;
        if (pp < s.len) { bez(seg, pp); ctx.globalAlpha = 0.55; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(pt[0], pt[1], 0.9, 0, 6.3); ctx.fill(); }
      }
    }
    // core
    const R = 150 + 60 * breathe + 120 * pulse;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    g.addColorStop(0, `rgba(255,255,255,${0.22 + 0.12 * breathe + 0.35 * pulse})`);
    g.addColorStop(0.14, `rgba(255,120,190,${0.10 + 0.06 * breathe + 0.15 * pulse})`);
    g.addColorStop(0.5, `rgba(42,167,255,${0.04 + 0.05 * pulse})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
    ctx.globalCompositeOperation = 'source-over';
    if (reduce) { running = false; cancelAnimationFrame(raf); }
  }
  return {
    start() { if (running) return; running = true; last = 0; ctx = null; raf = requestAnimationFrame(draw); },
    stop() { running = false; cancelAnimationFrame(raf); },
    pulse(k = 1) { pulse = Math.min(1, pulse + k); if (reduce && !running) { running = true; raf = requestAnimationFrame(draw); } },
  };
}

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, els: null, sc: null, prevView: 'terminal', lastMeme: null, clock: null, idle: null };

function card({ tone = 'in', title, body = '', go = null, sticky = false }) {
  const el = h(`div.rs-card.${tone}`, { role: 'status' }, h('b', title), body ? h('span', body) : null, go ? h('em', 'click to open') : null);
  if (go) el.addEventListener('click', () => showView(go));
  V.els.cards.prepend(el);
  while (V.els.cards.children.length > 5) V.els.cards.lastChild.remove();
  requestAnimationFrame(() => el.classList.add('in'));
  setTimeout(() => { el.classList.remove('in'); el.classList.add('out'); setTimeout(() => el.remove(), 600); }, sticky ? 30000 : 9000);
  if (V.sc) V.sc.pulse(tone === 'dn' || tone === 'act' ? 1 : 0.7);
}

function wake() {
  if (!V.els) return;
  V.els.root.classList.remove('idle');
  clearTimeout(V.idle);
  V.idle = setTimeout(() => V.els && V.els.root.classList.add('idle'), 4000);
}

function renderClock() {
  if (!V.visible || !V.els) return;
  const d = new Date();
  V.els.time.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  V.els.date.textContent = `${d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })} · ${d.toISOString().slice(11, 16)} UTC`;
  V.els.status.textContent = statusLine(state.meme);
}
const scheduleClock = perFrame(renderClock);

function mount(root) {
  const canvas = h('canvas.rs-canvas');
  const time = h('div.rs-time'), date = h('div.rs-date'), status = h('div.rs-status');
  const back = h('button.rs-back', { type: 'button', onclick: () => leave() }, 'RETURN', h('kbd', 'ESC'));
  const cards = h('div.rs-cards', { 'aria-live': 'polite' });
  const el = h('div.rs', h('div.rs-drag'), canvas, h('div.rs-center', time, date), cards,
    h('div.rs-foot', status, h('div.rs-hint', 'trading, agents and alerts keep running in the background'), back));
  mountKids(root, el);
  V.els = { root: el, canvas, time, date, status, cards };
  V.sc = scene(canvas);
  el.addEventListener('mousemove', wake);
}
function leave() { showView(V.prevView && V.prevView !== 'rest' ? V.prevView : 'terminal'); }

function show() {
  V.visible = true;
  V.lastMeme = state.meme || V.lastMeme;
  document.body.classList.add('resting');
  V.sc.start();
  renderClock();
  clearInterval(V.clock);
  V.clock = setInterval(scheduleClock, 1000);
  wake();
}
function hide() {
  V.visible = false;
  document.body.classList.remove('resting');
  V.sc && V.sc.stop();
  clearInterval(V.clock); V.clock = null;
  clearTimeout(V.idle);
}

// Listeners live at module load, not in mount(): F9 must work before REST has ever been opened, and
// the memecoin snapshot baseline must exist before the first diff.
// Real events only. The memecoin desk pushes 'meme' snapshots; diff them for entries/exits/approvals.
bus.on('meme', (m) => { const ev = memeEvents(V.lastMeme, m); V.lastMeme = m; if (V.visible && V.els) ev.forEach(card); });
bus.on('alert', (a) => { if (V.visible && V.els && a) card({ tone: 'act', title: a.title || 'Price alert', body: a.body || '' }); });
bus.on('view', (v) => { if (v && v !== 'rest') V.prevView = v; });
if (typeof window !== 'undefined') {
  // Capture phase: Esc leaves REST before the shell's own Esc handling runs.
  window.addEventListener('keydown', (e) => {
    if (document.getElementById('boot')) return;   // the loading screen owns the keyboard
    if (e.key === 'F9' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); V.visible ? leave() : showView('rest'); return; }
    if (V.visible && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); leave(); return; }
    if (V.visible) wake();
  }, true);
}

registerView({ id: 'rest', title: 'REST', key: '', mount, show, hide });
