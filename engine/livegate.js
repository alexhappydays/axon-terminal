'use strict';
// Live-trading gate. Live trading stays locked until EVERY check below holds, and even then it is
// limited to a hard dollar cap, one position at a time and a person approving each trade.
//
// This module decides and explains; it cannot trade. It holds no key, signs nothing and talks to no
// exchange. Each order-sending adapter reports `ready` only after an end-to-end validation on a test
// venue (check 'adapter'): engine/hl/live.js on Hyperliquid TESTNET, engine/ibkr/gateway.js on an IBKR
// paper account. The overnight desk passes its own, owner-chosen cap ceiling (capMaxUsd).
// Pure functions; tested.

const CAP_MAX_USD = 500;          // the hard dollar cap can be set lower, never higher, in this stage
const LIMITS = Object.freeze({ maxPositions: 1, approval: 'every trade', capMaxUsd: CAP_MAX_USD });

const usd = (v) => `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/**
 * track:    trackrecord.trackRecord() result (or null)
 * account:  Account.get() result (or null when never read)
 * settings: { liveCapUsd, liveAuthorized }
 * adapter:  { ready: boolean, detail?: string } — the order-sending adapter's own self-report
 */
function readiness({ track = null, account = null, settings = {}, adapter = null } = {}, { capMaxUsd = CAP_MAX_USD } = {}) {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail });

  const rows = (track && track.rows) || [];
  const passing = rows.filter((r) => r.gate && r.gate.pass);
  const best = rows.slice().sort((a, b) => ((b.gate && b.gate.passed) || 0) - ((a.gate && a.gate.passed) || 0))[0];
  add('track', 'A paper strategy has passed the go-live gate', passing.length > 0,
    passing.length ? `passing: ${passing.map((r) => r.label).join(', ')}`
      : best && best.gate ? `no strategy has passed the paper track-record gate yet (closest: ${best.label}, ${best.gate.passed} of ${best.gate.of} checks)`
        : 'no strategy has passed the paper track-record gate yet (no paper track record available)');

  const acctOk = !!(account && account.configured && !account.error && account.perps && account.perps.accountValue != null);
  add('account', 'Your exchange account is connected read-only and readable', acctOk,
    acctOk ? `account ${account.address} read at ${new Date(account.asOf).toISOString().slice(11, 19)} UTC`
      : !account || !account.configured ? 'no exchange account is connected (add your public wallet address in Settings for the read-only view)'
        : `the exchange account could not be read: ${account.error || 'no balance returned'}`);

  const cap = Number(settings.liveCapUsd);
  const capOk = Number.isFinite(cap) && cap > 0 && cap <= capMaxUsd;
  add('cap', 'A hard dollar cap is set', capOk,
    capOk ? `at most ${usd(cap)} at risk in live positions, one position at a time` : `no hard dollar cap is set (up to ${usd(capMaxUsd)} in this stage)`);

  const funded = acctOk && capOk && account.perps.accountValue >= cap;
  add('funds', 'The account holds at least the cap', funded,
    funded ? `account value ${usd(account.perps.accountValue)} covers the ${usd(cap)} cap`
      : !acctOk || !capOk ? 'cannot be checked until the account is readable and a cap is set'
        : `account value ${usd(account.perps.accountValue)} is below the ${usd(cap)} cap`);

  add('authorized', 'You have explicitly authorized live trading', settings.liveAuthorized === true,
    settings.liveAuthorized === true ? 'authorized in Settings' : 'explicit user authorization for live trading has not been given');

  const adapterOk = !!(adapter && adapter.ready === true);
  add('adapter', 'A live order adapter has been validated on the exchange test network', adapterOk,
    adapterOk ? (adapter.detail || 'validated') : (adapter && adapter.detail) || 'the Hyperliquid adapter has not been validated on testnet yet (NEWS TRADER › VALIDATE ON TESTNET, with a testnet API wallet key in Settings)');

  const blockers = checks.filter((c) => !c.ok).map((c) => c.detail);
  return {
    available: blockers.length === 0, blockers, checks,
    limits: { ...LIMITS, capMaxUsd, capUsd: capOk ? cap : null },
    strategies: passing.map((r) => r.id),
  };
}

/**
 * Per-order guard for a live order. Every live order must pass this in addition to the normal risk
 * engine. ctx: { ready: readiness() result, livePositions: number, liveOrders: number, approved: boolean }
 * order: { strategyId, notionalUsd, marginUsd, riskUsd, riskLabel? }
 */
function guardOrder(order, ctx = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const r = ctx.ready;
  if (!r || r.available !== true) return fail(`live trading is locked: ${r && r.blockers.length ? r.blockers[0] : 'readiness unknown'}`);
  if (!order || typeof order !== 'object') return fail('no order');
  if (!r.strategies.includes(order.strategyId)) return fail(`strategy ${order.strategyId} has not passed the go-live gate`);
  const cap = r.limits.capUsd;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const margin = n(order.marginUsd), risk = n(order.riskUsd);
  if (margin == null || risk == null) return fail('order has no margin or risk figure');
  if (margin > cap + 1e-9) return fail(`margin ${usd(margin)} is above the hard cap of ${usd(cap)}`);
  if (risk > cap + 1e-9) return fail(`${order.riskLabel || 'loss at the stop'} ${usd(risk)} is above the hard cap of ${usd(cap)}`);
  if ((ctx.livePositions || 0) + (ctx.liveOrders || 0) >= LIMITS.maxPositions) return fail('a live position or order is already open (one at a time)');
  if (ctx.approved !== true) return fail('this trade has not been approved by you');
  return { ok: true, reason: '' };
}

module.exports = { readiness, guardOrder, LIMITS, CAP_MAX_USD };
