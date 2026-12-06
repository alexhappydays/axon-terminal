'use strict';
// Shared fixtures for the agents-impl tests (also a test file itself: it checks the fixtures).
// The engine context is built from real module instances where they are cheap (AgentRegistry,
// Memory, Audit, Control, RiskEngine, ExecutionEngine, Paper books, News, LLM gateway) on a temp
// data folder. Market data comes from recorded Hyperliquid responses in test/fixtures. The only
// fakes are the network edges: a MarketHub stand-in that serves the recorded bars and contexts, and
// a fake Anthropic client injected into the real LLM gateway.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { AgentRegistry } = require('../engine/agents/registry');
const { Memory } = require('../engine/memory');
const { LLM } = require('../engine/llm');
const risk = require('./risk-helpers.test.js');

const AG = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agents-hl-candles.json'), 'utf8'));
// 1h/4h/1d candles end at 2026-12-03 20:00Z (1h bar closes 21:00Z).
const AG_NOW = Date.UTC(2026, 11, 3, 21, 5);
const RISK_NOW = Date.UTC(2026, 11, 3, 21, 1); // risk fixture 1h candles: last bar 20:00Z

const dirs = [];
function tmpDir(p = 'axon-agimpl-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; }
process.on('exit', () => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

const num = (b) => ({ t: Number(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v) });

// MarketHub stand-in over recorded candles. `ctxOf(coin)` gives asset contexts; history counts requests.
function fixtureHub({ candles, ctxOf, mids, now }) {
  const hub = new EventEmitter();
  hub.requests = [];
  hub.history = async (key, tf, { limit = 500 } = {}) => {
    hub.requests.push({ key, tf, limit });
    const coin = key.replace(/^hl:/, '');
    const all = (candles[coin] && candles[coin][tf]) || null;
    if (!all) throw new Error(`HTTP 500 for ${key} ${tf}`);
    const bars = all.map(num).filter((b) => b.t <= now());
    return { bars: bars.slice(-limit), source: { venue: 'Hyperliquid', feed: 'recorded candleSnapshot' }, complete: true };
  };
  hub.ctx = () => { const out = {}; for (const c of Object.keys(candles)) { const x = ctxOf(c); if (x) out[c] = x; } return out; };
  hub.mids = () => mids();
  hub.global = () => ({ mcapUsd: null, stale: true, src: 'CoinGecko', unavailable: 'not in tests' });
  return hub;
}

// Fake Anthropic client in the SDK shape llm.js uses; `handler(params)` returns a message.
function fakeClient(handler) {
  const calls = [];
  let n = 0;
  const api = (kind) => ({
    create(params) {
      calls.push({ kind, params });
      const pr = Promise.resolve().then(() => handler(params));
      return { withResponse: () => pr.then((data) => ({ data, request_id: `req_${++n}` })), then: (a, b) => pr.then(a, b) };
    },
    stream(params) { calls.push({ kind, params, stream: true }); const pr = Promise.resolve().then(() => handler(params)); return { request_id: `req_s${++n}`, finalMessage: () => pr }; },
  });
  return { calls, messages: api('messages'), beta: { messages: api('beta') } };
}
function message(json, { model = 'claude-opus-5-5', inTok = 1200, outTok = 300 } = {}) {
  return { id: `msg_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: typeof json === 'string' ? json : JSON.stringify(json) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: inTok, output_tokens: outTok, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
}
// Real gateway with a fake client (or no key at all when handler is null).
function makeLLM(handler, { settings = {}, now } = {}) {
  const records = [];
  if (!handler) return { llm: new LLM({ getKey: () => '', getSettings: () => settings, now }), records, client: null };
  const client = fakeClient(handler);
  const llm = new LLM({ apiKey: 'test-key-not-real', clientFactory: () => client, getSettings: () => settings, onRecord: (r) => records.push(r), now });
  return { llm, client, records };
}
const userJson = (params) => JSON.parse(params.messages[0].content);

// Engine context per the integration protocol, around a real paper desk (risk-helpers makeDesk).
function makeCtx({ desk = null, hub, llm = null, settings = {}, news = null, whales = null, onchain = null, research = null, calendar = null, unlocks = null, now } = {}) {
  const dir = desk ? desk.dir : tmpDir();
  const S = { ...settings };
  const intel = new Map(), events = [], logs = [], notes = [];
  const registry = new AgentRegistry({ log: (level, msg, key) => logs.push({ level, msg, key }), throttleMs: 0 });
  const memory = new Memory(dir, { flushMs: 0 });
  const clockNow = now || (desk ? desk.now : () => AG_NOW);
  const ctx = {
    dataDir: dir, settings: () => S, setSettings: (p) => Object.assign(S, p), secrets: () => ({}),
    emit: (type, data) => events.push({ type, data }), notify: (title, body) => notes.push({ title, body }),
    log: (k, level, msg) => logs.push({ key: k, level, msg }),
    intel: (it) => intel.set(it.id, it),
    hub, global: null, onchain, news, whales, calendar, unlocks, registry, memory,
    audit: desk ? desk.audit : null, control: desk ? desk.control : null, risk: desk ? desk.risk : null, execution: desk ? desk.exec : null,
    orders: desk ? desk.exec.om : null, books: desk ? desk.books : {}, research, llm, clock: { serverNow: clockNow }, http: null,
    isIdle: () => false, isBusy: () => false, recorder: null,
  };
  return { ctx, S, intel, events, logs, notes, registry, memory };
}

// Paper desk on the recorded risk fixtures plus a hub serving the same coins' 1h candles and contexts.
function makeDeskCtx({ settings = {}, llm = null, books = ['lead'], news = null, whales = null, research = null } = {}) {
  const desk = risk.makeDesk({ t0: RISK_NOW, books, settings });
  const candles = {};
  for (const c of Object.keys(risk.CANDLES)) candles[c] = { '1h': risk.CANDLES[c] };
  const hub = fixtureHub({
    candles, now: desk.now,
    ctxOf: (c) => {
      const x = risk.CTX[c]; if (!x) return null;
      const mark = Number(x.ctx.markPx), prev = Number(x.ctx.prevDayPx);
      return { markPx: mark, chg24h: (mark / prev - 1) * 100, fundingHr: Number(x.ctx.funding), fundingApr: Number(x.ctx.funding) * 24 * 365 * 100, oiUsd: Number(x.ctx.openInterest) * mark, volUsd: Number(x.ctx.dayNtlVlm), t: desk.clock.t, stale: false, src: 'hl' };
    },
    mids: () => Object.fromEntries(Object.entries(desk.market.mids).map(([k, v]) => [k, { p: v.p, t: v.t, src: 'hl', stale: false }])),
  });
  const c = makeCtx({ desk, hub, llm, settings, news, whales, research });
  Object.assign(desk.settings, c.S); // the desk's risk/execution settings object
  c.ctx.settings = () => desk.settings;
  c.S = desk.settings;
  return { desk, hub, ...c };
}

module.exports = { AG, AG_NOW, RISK_NOW, tmpDir, fixtureHub, fakeClient, message, makeLLM, userJson, makeCtx, makeDeskCtx, num };

if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  test('agents fixtures: 501 real Hyperliquid 1h/4h/1d candles for BTC, ETH and kPEPE ending 2026-12-03', () => {
    for (const c of ['BTC', 'ETH', 'kPEPE']) for (const tf of ['1h', '4h', '1d']) {
      const b = AG.coins[c][tf];
      assert.equal(b.length, 501);
      assert.ok(b.every((x) => Number(x.h) >= Number(x.l) && Number(x.c) > 0), `${c} ${tf}`);
    }
  });
}
