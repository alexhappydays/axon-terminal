'use strict';
// Alerts: desktop notifications (through the main process), Telegram and Discord, plus price
// alerts evaluated on live prices.
//
// Ported from the baseline extras.js alert() with the audit fixes (REL-5): every webhook send
// checks res.ok, failures are logged and kept in status() (never fire-and-forget), and each kind
// of alert can be switched off in settings.alerts. Hosts are pinned (api.telegram.org, discord.com
// / discordapp.com webhooks); secrets are never logged or included in error text.
//
// Price alerts { id, key, price, dir: 'above'|'below', note } are persisted (store 'alerts'),
// evaluated against fresh prices only, fire once, and are kept in the list as fired.
const KINDS = ['desktop', 'trade', 'stop', 'news', 'risk', 'whale', 'briefing', 'price'];
const THROTTLED = { news: 90e3, whale: 90e3 };
const DISCORD_RE = /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const KEY_RE = /^(hl|cb|kr|bus|us):[A-Za-z0-9./:_-]{1,40}$/;
const FOOTER = 'AXIOM Terminal · paper trading, simulated money · not financial advice';

// ---- trade card formatting (pure; tested)
const px = (n) => (Number.isFinite(n) && n > 0 ? String(+n.toPrecision(6)) : 'n/a');
const usd = (n) => (Number.isFinite(n) ? `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'n/a');
const signed = (n) => (Number.isFinite(n) ? `${n >= 0 ? '+' : '-'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'n/a');
const qty = (n) => (Number.isFinite(n) ? String(+n.toPrecision(5)) : 'n/a');
// Text from the model or a feed: no control characters, no markdown links or mentions.
const plain = (v, max) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').replace(/[@`\[\]<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const coinOf = (v) => plain(v, 20).replace(/[^A-Za-z0-9./:_-]/g, '') || '?';
function held(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a';
  const m = Math.round(ms / 60e3);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
}
const REASONS = { tp: 'take-profit hit', stop: 'stop-loss hit', breakeven: 'breakeven stop hit', trailing_stop: 'trailing stop hit', liquidated: 'liquidated', manual: 'closed by hand', reversed: 'reversed into the other side', flatten: 'flatten all', kill: 'kill switch' };

/**
 * Builds the Discord embed for one paper-trade event. Only values present on the ledger record
 * are shown; a missing number is 'n/a', never a guess.
 */
function tradeEmbed(type, d, { book = 'lead', now = Date.now() } = {}) {
  const f = (name, value, inline = true) => ({ name, value: String(value).slice(0, 1000) || 'n/a', inline });
  const desk = book === 'lead' ? '' : ` · ${plain(book, 20)} book`;
  if (type === 'open') {
    const p = d;
    const side = p.side === 'short' ? 'SHORT' : 'LONG';
    const coin = coinOf(p.coin);
    const stopPct = p.entry > 0 && p.stop > 0 ? Math.abs(p.stop / p.entry - 1) * 100 : null;
    const tpPct = p.entry > 0 && p.tp > 0 ? Math.abs(p.tp / p.entry - 1) * 100 : null;
    const fields = [
      f('Token', coin), f('Side', side), f('Leverage', `${qty(p.lev)}x`),
      f('Position size', `${qty(p.size)} ${coin} (${usd(p.notional)})`), f('Margin', usd(p.margin)), f('Entry', px(p.entry)),
      f('Stop-loss', stopPct == null ? px(p.stop) : `${px(p.stop)} (${stopPct.toFixed(2)}% away)`), f('Take-profit', tpPct == null ? px(p.tp) : `${px(p.tp)} (${tpPct.toFixed(2)}% away)`), f('Risk if stopped', usd(p.riskUsd)),
      f('Liquidation price', px(p.liqPx)),
    ];
    const thesis = plain(p.meta && p.meta.thesis, 600);
    return { title: `PAPER TRADE · Opened ${side} ${coin} ${qty(p.lev)}x${desk}`, description: thesis ? `Reasoning: ${thesis}` : undefined, color: p.side === 'short' ? 0xe5484d : 0x30a46c, fields, footer: { text: FOOTER }, timestamp: new Date(p.openedAt || now).toISOString() };
  }
  if (type === 'partial') {
    const { position: p, ev } = d;
    const side = p.side === 'short' ? 'SHORT' : 'LONG';
    const coin = coinOf(p.coin);
    return { title: `PAPER TRADE · Partial take-profit ${side} ${coin}${desk}`, color: 0x3e63dd, footer: { text: FOOTER }, timestamp: new Date(now).toISOString(), fields: [
      f('Token', coin), f('Side', side), f('Closed', `${qty(ev.size)} ${coin} (${Math.round((ev.fraction || 0) * 100)}%)`),
      f('Entry', px(p.entry)), f('Exit', px(ev.fill)), f('Banked (after fees)', signed(ev.net)),
      f('Still open', `${qty(p.size)} ${coin} (${usd(p.notional)})`), f('Stop-loss now', px(p.stop)), f('Take-profit', px(p.tp)),
    ] };
  }
  if (type === 'close') {
    const t = d;
    const side = t.side === 'short' ? 'SHORT' : 'LONG';
    const coin = coinOf(t.coin);
    const fields = [
      f('Token', coin), f('Side', side), f('Leverage', `${qty(t.lev)}x`),
      f('Entry', px(t.entry)), f('Exit', px(t.exit)), f('Size closed', `${qty(t.size)} ${coin}`),
      f('P&L (after fees)', signed(t.pnl)), f('Return on margin', Number.isFinite(t.pnlPct) ? `${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(2)}%` : 'n/a'), f('Fees', usd(t.fees)),
      f('Closed by', REASONS[t.reason] || plain(String(t.reason || '').replace(/_/g, ' '), 40) || 'n/a'), f('Held for', held((t.closedAt || now) - t.openedAt)),
    ];
    if (t.partialNet) fields.push(f('Of which banked earlier', signed(t.partialNet)));
    return { title: `PAPER TRADE · Closed ${side} ${coin} · ${signed(t.pnl)}${desk}`, color: t.pnl >= 0 ? 0x30a46c : 0xe5484d, fields, footer: { text: FOOTER }, timestamp: new Date(t.closedAt || now).toISOString() };
  }
  throw new Error(`unknown trade card type ${type}`);
}

class Alerts {
  /**
   * @param {object} o
   * @param {() => object} o.getSettings        { alerts: { kind: bool }, tgChat }
   * @param {() => object} o.getSecrets         { telegram, discord } (plaintext, engine-only)
   * @param {(title, body) => void} o.notify    desktop notification via main
   * @param {(type, data) => void} [o.emit]     renderer push ('alert', 'alerts')
   * @param {object} [o.audit]
   * @param {object} [o.store]                  persistence for price alerts
   * @param {(level,msg)=>void} [o.log]
   * @param {Function} [o.fetch]
   * @param {() => number} [o.now]
   */
  constructor({ getSettings, getSecrets, notify, emit = () => {}, audit = null, store = null, log = () => {}, fetch: f = globalThis.fetch, now = Date.now } = {}) {
    Object.assign(this, { getSettings, getSecrets, notify, emit, audit, store, log, now });
    this.fetch = f;
    this.last = {};               // kind -> last send time
    this.lastTitle = new Map();   // title -> time (duplicate suppression)
    this.channels = { desktop: { ok: 0, fail: 0, lastError: null, lastOkAt: null }, telegram: { ok: 0, fail: 0, lastError: null, lastOkAt: null }, discord: { ok: 0, fail: 0, lastError: null, lastOkAt: null } };
    const saved = store ? store.load('alerts', null) : null;
    this.price = Array.isArray(saved && saved.list) ? saved.list.filter((a) => a && a.id && KEY_RE.test(a.key)) : [];
    this.seq = Math.max(0, ...this.price.map((a) => Number(String(a.id).replace(/\D/g, '')) || 0));
  }

  settings() { try { return this.getSettings() || {}; } catch { return {}; } }
  secrets() { try { return this.getSecrets() || {}; } catch { return {}; } }

  // Error text with any secret value removed.
  scrub(msg) {
    let s = String(msg || '').slice(0, 300);
    for (const v of Object.values(this.secrets())) if (v && typeof v === 'string' && v.length > 6) s = s.split(v).join('[secret]');
    return s;
  }

  /**
   * Sends one alert of `kind` (trade, stop, news, risk, whale, briefing, price) to every enabled
   * channel. Returns { sent: [channels], skipped?: reason } synchronously; webhook results arrive
   * asynchronously and are recorded in status() and the log.
   */
  send(kind, title, body = '', opts = {}) {
    const s = this.settings();
    const a = s.alerts || {};
    if (a[kind] === false) return { sent: [], skipped: `${kind} alerts are off` };
    const now = this.now();
    const thr = THROTTLED[kind];
    if (thr && now - (this.last[kind] || 0) < thr) return { sent: [], skipped: `${kind} alerts are rate-limited (one per ${thr / 1000} s)` };
    title = String(title || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120);
    body = String(body || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 300);
    const dupAt = this.lastTitle.get(title + '|' + body);
    if (dupAt && now - dupAt < 60e3) return { sent: [], skipped: 'duplicate within 60 s' };
    this.lastTitle.set(title + '|' + body, now);
    if (this.lastTitle.size > 200) this.lastTitle.delete(this.lastTitle.keys().next().value);
    this.last[kind] = now;
    const sent = [];
    if (a.desktop !== false && typeof this.notify === 'function') {
      try { this.notify(title, body); sent.push('desktop'); this.mark('desktop', null); } catch (e) { this.mark('desktop', e); }
    }
    const text = `AXIOM · ${title}${body ? '\n' + body : ''}`;
    const sec = this.secrets();
    if (sec.telegram && s.tgChat) {
      if (!/^-?\d{3,20}$|^@[A-Za-z0-9_]{4,40}$/.test(String(s.tgChat))) this.mark('telegram', new Error('Telegram chat id is not a numeric id or @channel name'));
      else if (!/^\d+:[\w-]{20,}$/.test(sec.telegram)) this.mark('telegram', new Error('Telegram bot token has an unexpected format'));
      else { sent.push('telegram'); this.post('telegram', `https://api.telegram.org/bot${sec.telegram}/sendMessage`, { chat_id: String(s.tgChat), text, disable_web_page_preview: true }); }
    }
    // Discord gets text alerts only when "trade cards only" is off, and never for an event that
    // is posted as a trade card (opts.discord === false), so nothing is posted twice.
    if (sec.discord && opts.discord !== false && s.discordTradesOnly !== true) {
      if (!DISCORD_RE.test(sec.discord)) this.mark('discord', new Error('Discord webhook URL is not a discord.com/api/webhooks/... URL'));
      else { sent.push('discord'); this.post('discord', sec.discord, { content: text.slice(0, 1900), allowed_mentions: { parse: [] } }); }
    }
    return { sent };
  }

  // Resolves to null when delivered, or to the Error when not (also recorded in status()).
  post(channel, url, payload) {
    const p = Promise.resolve().then(() => this.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) }))
      .then(async (res) => {
        if (!res || !res.ok) {
          let detail = '';
          try { detail = (await res.text()).slice(0, 160); } catch { /* no body */ }
          throw new Error(`HTTP ${res ? res.status : '?'}${detail ? ': ' + detail : ''}`);
        }
        this.mark(channel, null);
        return null;
      })
      .catch((e) => { this.mark(channel, e); return e; });
    this.inflight = p;
    return p;
  }

  // ---------------------------------------------------------------- Discord trade cards
  /**
   * Posts one paper-trade event to the Discord webhook as an embed with the full position
   * details. type: 'open' (d = position), 'partial' (d = { position, ev }), 'close' (d = trade).
   * Every card says PAPER: these are simulated fills, and the card must never read as a real
   * trade or a signal. Returns { sent, skipped? } synchronously; delivery lands in status().
   */
  tradeCard(type, d, { book = 'lead' } = {}) {
    const s = this.settings();
    const a = s.alerts || {};
    const sec = this.secrets();
    if (!sec.discord) return { sent: false, skipped: 'no Discord webhook saved' };
    if (a.trade === false) return { sent: false, skipped: 'trade alerts are off' };
    if (!DISCORD_RE.test(sec.discord)) { this.mark('discord', new Error('Discord webhook URL is not a discord.com/api/webhooks/... URL')); return { sent: false, skipped: 'webhook URL rejected' }; }
    let embed;
    try { embed = tradeEmbed(type, d, { book, now: this.now() }); } catch (e) { this.mark('discord', new Error(`trade card not built: ${e.message}`)); return { sent: false, skipped: 'card not built' }; }
    this.post('discord', sec.discord, { embeds: [embed], allowed_mentions: { parse: [] } });
    return { sent: true };
  }

  // Sends a clearly labelled test card. Resolves to { ok, error? } once Discord has answered.
  async test() {
    const sec = this.secrets();
    if (!sec.discord) return { ok: false, error: 'No Discord webhook URL is saved. Add it under API keys first.' };
    if (!DISCORD_RE.test(sec.discord)) return { ok: false, error: 'The saved Discord webhook URL is not a discord.com/api/webhooks/... URL.' };
    const err = await this.post('discord', sec.discord, { embeds: [{ title: 'AXIOM Terminal is connected', description: 'This is a test post. Paper trades opened and closed by the lead desk will appear here. They are simulated: no real money is traded.', color: 0x5865f2, footer: { text: FOOTER }, timestamp: new Date(this.now()).toISOString() }], allowed_mentions: { parse: [] } });
    return err ? { ok: false, error: this.scrub(err.message || err) } : { ok: true };
  }

  mark(channel, err) {
    const c = this.channels[channel];
    if (!c) return;
    if (!err) { c.ok++; c.lastOkAt = this.now(); c.lastError = null; return; }
    c.fail++;
    c.lastError = { t: this.now(), error: this.scrub(err.message || err) };
    this.log('warn', `${channel} alert not delivered: ${c.lastError.error}`);
  }

  status() { return { channels: JSON.parse(JSON.stringify(this.channels)), price: this.price.length, active: this.price.filter((a) => !a.firedAt).length }; }

  // ---------------------------------------------------------------- price alerts
  list() { return this.price.map((a) => ({ ...a })); }

  add({ key, price, dir, note }) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error('alerts:add: key must be a market key like hl:BTC');
    const p = Number(price);
    if (!(p > 0) || !Number.isFinite(p)) throw new Error('alerts:add: price must be a positive number');
    if (dir !== 'above' && dir !== 'below') throw new Error("alerts:add: dir must be 'above' or 'below'");
    if (this.price.filter((a) => !a.firedAt).length >= 200) throw new Error('alerts:add: at most 200 active price alerts');
    const a = { id: `pa${++this.seq}`, key, price: p, dir, note: String(note || '').replace(/[<>]/g, '').slice(0, 120), t: this.now(), firedAt: null, firedPx: null };
    this.price.push(a);
    this.persist();
    if (this.audit) this.audit.write('alert', { action: 'add', id: a.id, key, price: p, dir, by: 'user' });
    this.emit('alerts', this.list());
    return { ...a };
  }

  remove(id) {
    const n = this.price.length;
    this.price = this.price.filter((a) => a.id !== String(id));
    if (this.price.length === n) throw new Error('alerts:remove: unknown alert id');
    this.persist();
    if (this.audit) this.audit.write('alert', { action: 'remove', id: String(id), by: 'user' });
    this.emit('alerts', this.list());
    return { ok: true };
  }

  persist() { if (this.store) this.store.save('alerts', { list: this.price.slice(-500) }); }

  /**
   * Evaluates active alerts. quote(key) -> { p, t } | null; maxAgeMs: older prices are ignored.
   * Returns the alerts that fired.
   */
  evaluate(quote, { maxAgeMs = 30e3 } = {}) {
    const now = this.now();
    const fired = [];
    for (const a of this.price) {
      if (a.firedAt) continue;
      let q = null;
      try { q = quote(a.key); } catch { q = null; }
      if (!q || !(q.p > 0) || !Number.isFinite(q.t) || now - q.t > maxAgeMs) continue;
      const hit = a.dir === 'above' ? q.p >= a.price : q.p <= a.price;
      if (!hit) continue;
      a.firedAt = now; a.firedPx = q.p; a.firedSrc = q.src || null;
      fired.push({ ...a });
    }
    if (!fired.length) return fired;
    this.persist();
    for (const a of fired) {
      const title = `${a.key} ${a.dir === 'above' ? '≥' : '≤'} ${a.price}`;
      const body = `Price ${a.firedPx} at ${new Date(now).toISOString().slice(11, 19)} UTC${a.note ? ` · ${a.note}` : ''}`;
      if (this.audit) this.audit.write('alert', { action: 'fired', id: a.id, key: a.key, price: a.price, dir: a.dir, px: a.firedPx, src: a.firedSrc });
      this.send('price', title, body);
      this.emit('alert', { kind: 'price', id: a.id, key: a.key, price: a.price, dir: a.dir, px: a.firedPx, t: now, title, body });
    }
    this.emit('alerts', this.list());
    return fired;
  }
}

module.exports = { Alerts, KINDS, KEY_RE, tradeEmbed };
