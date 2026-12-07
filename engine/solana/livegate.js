'use strict';
// Live gate for the Solana memecoin desk. Same stage rules as engine/livegate.js (perps): live stays
// locked until EVERY check holds; then a hard cap, one position at a time, and a person approving
// each ENTRY. Exits run automatically (getting out must never wait for a click). Pure; tested.
const HARD_CAP_SOL = 1;   // the cap can be set lower, never higher, in this stage
const TRACK_GATE = Object.freeze({ minTrades: 100, minPf: 1.2, minNetSol: 0, maxDdPct: 30 });

/**
 * perf:     paper book performance() for the current strategy version
 * wallet:   { set, address, error }      balanceSol: number|null
 * cfg:      { liveCapSol, liveAuthorized } adapter: { ready, t, detail }|null    killed, paused: booleans
 */
function readiness({ perf = null, wallet = {}, balanceSol = null, cfg = {}, adapter = null, killed = false, now = Date.now() } = {}) {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail });
  const g = TRACK_GATE;
  const p = perf || { trades: 0 };
  const trackOk = p.trades >= g.minTrades && (p.pfInfinite || (p.pf != null && p.pf >= g.minPf)) && p.netSol > g.minNetSol && (p.maxDdPct == null || p.maxDdPct <= g.maxDdPct);
  add('track', `Paper record: ${g.minTrades}+ closed trades, profit factor ≥ ${g.minPf}, net positive, drawdown ≤ ${g.maxDdPct}%`, trackOk,
    `${p.trades} trades, PF ${p.pfInfinite ? '∞' : p.pf == null ? 'n/a' : p.pf.toFixed(2)}, net ${p.netSol == null ? 'n/a' : p.netSol.toFixed(3)} SOL, max DD ${p.maxDdPct == null ? 'n/a' : p.maxDdPct.toFixed(1)}%`);
  add('wallet', 'A dedicated hot wallet key is stored', wallet.set && !wallet.error && !!wallet.address,
    wallet.error ? `wallet key invalid: ${wallet.error}` : wallet.address ? `wallet ${wallet.address}` : 'no wallet key (Settings › API keys › Solana hot wallet)');
  const cap = Number(cfg.liveCapSol);
  const capOk = Number.isFinite(cap) && cap > 0 && cap <= HARD_CAP_SOL;
  add('cap', 'A hard SOL cap per trade is set', capOk, capOk ? `at most ${cap} SOL per trade, one position at a time` : `set a cap up to ${HARD_CAP_SOL} SOL`);
  const fundsOk = capOk && balanceSol != null && balanceSol >= cap + 0.06;
  add('funds', 'The wallet holds the cap plus fees and reserve', fundsOk, balanceSol == null ? 'wallet balance not read yet' : `${balanceSol.toFixed(4)} SOL`);
  add('authorized', 'You have explicitly authorized live memecoin trading', cfg.liveAuthorized === true, cfg.liveAuthorized === true ? 'authorized' : 'not authorized');
  const fresh = adapter && adapter.ready && now - adapter.t < 24 * 3600e3;
  add('adapter', 'Swap adapter self-test passed in the last 24h (order built + signed, not sent)', fresh, adapter ? adapter.detail : 'self-test not run');
  add('kill', 'Kill switch is armed', !killed, killed ? 'kill switch is tripped' : 'armed');
  const blockers = checks.filter((c) => !c.ok).map((c) => c.detail);
  return { available: blockers.length === 0, blockers, checks, limits: { hardCapSol: HARD_CAP_SOL, capSol: capOk ? cap : null, maxPositions: 1, approval: 'every entry' } };
}

/** Per-entry guard, in addition to the risk gate. */
function guardEntry({ sizeSol, approved, approvalT, quoteT }, ctx) {
  const r = ctx.ready;
  if (!r || !r.available) return { ok: false, reason: `live is locked: ${r && r.blockers[0] ? r.blockers[0] : 'readiness unknown'}` };
  if (!(sizeSol > 0) || sizeSol > r.limits.capSol + 1e-9) return { ok: false, reason: `size ${sizeSol} SOL is above the ${r.limits.capSol} SOL cap` };
  if (ctx.livePositions >= 1) return { ok: false, reason: 'a live position is already open (one at a time)' };
  if (approved !== true) return { ok: false, reason: 'this entry has not been approved by you' };
  if (!approvalT || ctx.now - approvalT > 60000) return { ok: false, reason: 'approval expired (60 s)' };
  if (quoteT && ctx.now - quoteT > 90000) return { ok: false, reason: 'proposal is too old; a fresh one will be offered' };
  return { ok: true, reason: '' };
}

module.exports = { readiness, guardEntry, HARD_CAP_SOL, TRACK_GATE };
