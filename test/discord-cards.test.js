'use strict';
// Discord trade cards: a real paper-ledger position and trade become embeds that carry every
// number from the ledger, are labelled PAPER, cannot ping anyone, never leak the webhook URL, and
// do not double-post with the one-line text alerts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../engine/store');
const { Paper } = require('../engine/paper');
const { Alerts, tradeEmbed } = require('../engine/alerts');
const { validateSettings, defaultSettings } = require('../engine/engine');

const HOOK = 'https://discord.com/api/webhooks/123456789012345678/abcDEF_ghi-JKL';
const field = (e, name) => (e.fields.find((f) => f.name === name) || {}).value;

function ledger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-cards-'));
  const book = new Paper(new Store(dir, null), 10000, 'paper');
  return { dir, book };
}

test('open, partial and close cards carry the ledger numbers and say PAPER', () => {
  const { dir, book } = ledger();
  try {
    const t0 = Date.UTC(2026, 11, 3, 12);
    const res = book.open({ coin: 'BTC', side: 'long', margin: 500, lev: 4, stopPct: 2, tpPct: 5, meta: { thesis: 'Breakout above range @everyone [x](http://evil) <@123>' } }, 100000, t0);
    const p = res.position || book.s.positions.BTC;
    assert.ok(p, 'position opened');
    const open = tradeEmbed('open', p, { now: t0 });
    assert.match(open.title, /^PAPER TRADE · Opened LONG BTC 4x$/);
    assert.equal(field(open, 'Token'), 'BTC');
    assert.equal(field(open, 'Side'), 'LONG');
    assert.equal(field(open, 'Leverage'), '4x');
    assert.ok(field(open, 'Position size').includes(String(+p.size.toPrecision(5))), 'size in coins');
    assert.ok(field(open, 'Position size').includes('$2,000.00'), 'notional in dollars');
    assert.equal(field(open, 'Margin'), '$500.00');
    assert.equal(field(open, 'Entry'), String(+p.entry.toPrecision(6)));
    assert.ok(field(open, 'Stop-loss').startsWith(String(+p.stop.toPrecision(6))));
    assert.ok(field(open, 'Take-profit').startsWith(String(+p.tp.toPrecision(6))));
    assert.match(field(open, 'Risk if stopped'), /^\$\d/);
    assert.match(open.footer.text, /paper trading, simulated money/);
    assert.ok(!/[@\[\]<>]/.test(open.description), 'no mentions or links from model text');
    assert.match(open.description, /Breakout above range/);

    const d = book.reduceDetail('BTC', 0.5, 103000);
    const part = tradeEmbed('partial', { position: book.s.positions.BTC, ev: d }, { now: t0 + 3600e3 });
    assert.match(part.title, /^PAPER TRADE · Partial take-profit LONG BTC$/);
    assert.ok(field(part, 'Closed').includes('(50%)'));
    assert.match(field(part, 'Banked (after fees)'), /^\+\$/);

    const t = book.close('BTC', 99000, 'stop', t0 + 2 * 3600e3);
    const trade = t && t.trade ? t.trade : t;
    assert.ok(trade && Number.isFinite(trade.pnl), 'trade closed');
    const close = tradeEmbed('close', trade, { now: t0 + 2 * 3600e3 });
    assert.ok(close.title.startsWith('PAPER TRADE · Closed LONG BTC · '));
    assert.equal(field(close, 'Exit'), String(+trade.exit.toPrecision(6)));
    assert.equal(field(close, 'P&L (after fees)').replace(/[^0-9.]/g, ''), Math.abs(trade.pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/,/g, ''));
    assert.equal(field(close, 'P&L (after fees)')[0], trade.pnl >= 0 ? '+' : '-');
    assert.equal(field(close, 'Closed by'), 'stop-loss hit');
    assert.equal(field(close, 'Held for'), '2 h 0 min');
    assert.equal(close.color, trade.pnl >= 0 ? 0x30a46c : 0xe5484d);
    assert.throws(() => tradeEmbed('nope', {}), /unknown trade card/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing numbers show n/a, never a guess', () => {
  const e = tradeEmbed('open', { coin: 'ETH', side: 'short', lev: 3, openedAt: 1 });
  assert.equal(field(e, 'Entry'), 'n/a');
  assert.equal(field(e, 'Liquidation price'), 'n/a');
  assert.equal(field(e, 'Margin'), 'n/a');
  assert.equal(e.description, undefined);
});

test('cards post once, respect the switches, and failures are recorded without the URL', async () => {
  const posts = [];
  let ok = true;
  const fetch = async (url, opts) => { posts.push({ url, body: JSON.parse(opts.body) }); return { ok, status: ok ? 204 : 404, text: async () => `Unknown Webhook ${HOOK}` }; };
  const settings = { alerts: { desktop: false, trade: true }, discordTradesOnly: true };
  const secrets = { discord: HOOK };
  const logs = [];
  const a = new Alerts({ getSettings: () => settings, getSecrets: () => secrets, notify: () => {}, log: (l, m) => logs.push(m), fetch });
  const pos = { coin: 'SOL', side: 'long', lev: 2, size: 10, notional: 2000, margin: 1000, entry: 200, stop: 196, tp: 210, riskUsd: 40, liqPx: 110, openedAt: Date.now(), meta: {} };

  // Trades-only: text alerts of any kind stay out of Discord, the card goes in.
  assert.deepEqual(a.send('risk', 'Claude spend cap reached', 'x').sent, []);
  const card = a.tradeCard('open', pos);
  assert.equal(card.sent, true);
  assert.deepEqual(a.send('trade', 'Opened LONG SOL 2x', 'Filled', { discord: !card.sent }).sent, []);
  await a.inflight;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, HOOK);
  assert.deepEqual(posts[0].body.allowed_mentions, { parse: [] });
  assert.equal(posts[0].body.embeds.length, 1);
  assert.equal(posts[0].body.content, undefined);
  assert.equal(a.status().channels.discord.ok, 1);

  // Trades-only off: other alerts post as text, but a carded trade is still not posted twice.
  settings.discordTradesOnly = false;
  assert.deepEqual(a.send('risk', 'Kill switch tripped', 'y').sent, ['discord']);
  assert.deepEqual(a.send('trade', 'Win: long SOL +$5.00', 'Closed', { discord: false }).sent, []);
  await a.inflight;
  assert.equal(posts.length, 2);

  // Trade alerts off, no webhook, bad webhook.
  settings.alerts.trade = false;
  assert.equal(a.tradeCard('open', pos).skipped, 'trade alerts are off');
  settings.alerts.trade = true;
  secrets.discord = '';
  assert.equal(a.tradeCard('open', pos).skipped, 'no Discord webhook saved');
  assert.deepEqual(await a.test(), { ok: false, error: 'No Discord webhook URL is saved. Add it under API keys first.' });
  secrets.discord = 'https://evil.example/api/webhooks/1/x';
  assert.equal(a.tradeCard('open', pos).sent, false);
  assert.equal((await a.test()).ok, false);
  assert.equal(posts.length, 2, 'nothing sent to a non-Discord host');

  // Delivery failure is reported and the webhook URL is scrubbed from every surface.
  secrets.discord = HOOK;
  assert.deepEqual(await a.test(), { ok: true });
  ok = false;
  const r = await a.test();
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTP 404/);
  assert.ok(!r.error.includes(HOOK));
  assert.ok(!JSON.stringify(a.status()).includes(HOOK));
  assert.ok(!logs.join('\n').includes(HOOK));
  assert.equal(a.status().channels.discord.fail >= 1, true);
});

test('discordTradesOnly is a validated boolean setting that defaults to on', () => {
  const cur = defaultSettings('T');
  assert.equal(cur.discordTradesOnly, true);
  assert.equal(validateSettings(cur, { discordTradesOnly: false }).settings.discordTradesOnly, false);
  assert.ok(validateSettings(cur, { discordTradesOnly: 'no' }).rejected.includes('discordTradesOnly: not a boolean'));
});
