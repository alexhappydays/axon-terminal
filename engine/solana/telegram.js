'use strict';
// Telegram listener for the callout sniper: reads channels you have joined, AS YOU (a user login over
// MTProto via GramJS). A bot cannot read channels it does not administer.
//
// - Login: you type your API id + hash (my.telegram.org), phone, the code Telegram sends and your
//   2-step password if you have one. Nothing here sends a message, joins, leaves or reads private chats
//   beyond the channels you pick; every other update is dropped on arrival.
// - The session string is a full login to your Telegram account. It leaves this process only to main,
//   which stores it with safeStorage (never to the renderer, logs or audit).
// - Telegram's own HTML parser in GramJS (htmlparser2/domutils) is never used: nothing is sent.
const MAX_TEXT = 4000;

/** Pure: the text and every URL (link entities and URL buttons) of a GramJS message. */
function messageParts(m) {
  const text = String((m && m.message) || '').slice(0, MAX_TEXT);
  const urls = [];
  for (const e of (m && m.entities) || []) if (e && typeof e.url === 'string') urls.push(e.url.slice(0, 300));
  for (const row of (m && m.replyMarkup && m.replyMarkup.rows) || []) for (const b of (row && row.buttons) || []) if (b && typeof b.url === 'string') urls.push(b.url.slice(0, 300));
  return { text, urls: urls.slice(0, 20) };
}

class TgListener {
  /**
   * getSecret(name): tgApiId, tgApiHash, tgSession.   onMessage({ chatId, chatTitle, id, date, text, urls })
   * saveSession(str): hands the session to main for encrypted storage ('' = remove).
   * watch(): Set of chat ids (strings) to listen to.   lib: injectable GramJS (tests).
   */
  constructor({ getSecret, onMessage, saveSession, watch = () => new Set(), log = () => {}, lib = null, emit = () => {} }) {
    Object.assign(this, { getSecret, onMessage, saveSession, watch, log, emit });
    this.lib = lib;
    this.client = null; this.state = 'off'; this.error = null; this.me = null;
    this.login = null;            // { phone, phoneCodeHash, needPassword }
    this.titles = new Map();
    this.last = null; this.count = 0;
  }

  L() {
    if (!this.lib) {
      const t = require('telegram');
      this.lib = { TelegramClient: t.TelegramClient, Api: t.Api, StringSession: require('telegram/sessions').StringSession, NewMessage: require('telegram/events').NewMessage };
    }
    return this.lib;
  }
  creds() {
    const id = Number(this.getSecret('tgApiId')), hash = this.getSecret('tgApiHash');
    if (!Number.isInteger(id) || id <= 0 || !hash) return null;
    return { apiId: id, apiHash: hash };
  }
  set(state, error = null) { this.state = state; this.error = error ? String(error).slice(0, 200) : null; this.emit(); }

  async makeClient(session) {
    const c = this.creds();
    if (!c) throw new Error('add your Telegram API id and hash first (from my.telegram.org)');
    const { TelegramClient, StringSession } = this.L();
    const client = new TelegramClient(new StringSession(session || ''), c.apiId, c.apiHash, { connectionRetries: 5, autoReconnect: true });
    if (client.setLogLevel) client.setLogLevel('error');
    await client.connect();
    return client;
  }

  /** Connects with the stored session (on start and after login). */
  async connect() {
    const sess = this.getSecret('tgSession');
    if (!sess) { this.set(this.creds() ? 'logged-out' : 'no-keys'); return { ok: false, reason: 'not logged in' }; }
    await this.disconnect();
    this.set('connecting');
    try {
      const client = await this.makeClient(sess);
      if (!(await client.checkAuthorization())) { await client.disconnect().catch(() => {}); this.set('logged-out', 'the stored Telegram session is no longer valid; log in again'); return { ok: false, reason: this.error }; }
      this.client = client;
      const me = await client.getMe();
      this.me = me ? (me.username ? `@${me.username}` : me.firstName || 'you') : 'you';
      const { NewMessage } = this.L();
      client.addEventHandler((ev) => this.handle(ev), new NewMessage({ incoming: true }));
      this.set('listening');
      this.log('info', `[telegram] listening as ${this.me}`);
      return { ok: true };
    } catch (e) { this.set('error', e.message); this.log('warn', `[telegram] connect: ${e.message}`); return { ok: false, reason: e.message }; }
  }

  async handle(ev) {
    try {
      const chatId = ev && ev.chatId != null ? String(ev.chatId) : null;
      if (!chatId || !this.watch().has(chatId)) return;       // only the channels you picked
      const m = ev.message;
      const { text, urls } = messageParts(m);
      this.count++; this.last = Date.now();
      await this.onMessage({ chatId, chatTitle: this.titles.get(chatId) || chatId, id: m && m.id, date: m && m.date ? m.date * 1000 : Date.now(), text, urls });
    } catch (e) { this.log('warn', `[telegram] message: ${e.message}`); }
  }

  /** Step 1: Telegram sends a login code to your Telegram app. */
  async sendCode(phone) {
    if (!/^\+\d{7,15}$/.test(String(phone || ''))) return { ok: false, reason: 'enter your phone number in international format, e.g. +447700900123' };
    try {
      await this.disconnect();
      this.client = await this.makeClient('');
      const c = this.creds();
      const r = await this.client.sendCode(c, phone);
      this.login = { phone, phoneCodeHash: r.phoneCodeHash };
      this.set('code-sent');
      return { ok: true };
    } catch (e) { this.set('error', e.message); return { ok: false, reason: e.message }; }
  }

  /** Step 2: the code (and your 2-step password if Telegram asks for it). */
  async verify(code, password) {
    if (!this.login || !this.client) return { ok: false, reason: 'request a code first' };
    const { Api } = this.L();
    try {
      try {
        await this.client.invoke(new Api.auth.SignIn({ phoneNumber: this.login.phone, phoneCodeHash: this.login.phoneCodeHash, phoneCode: String(code || '') }));
      } catch (e) {
        if (!/SESSION_PASSWORD_NEEDED/.test(String(e.errorMessage || e.message))) throw e;
        if (!password) { this.login.needPassword = true; this.set('password-needed'); return { ok: false, needPassword: true, reason: 'this account has a 2-step password: enter it too' }; }
        await this.client.signInWithPassword(this.creds(), { password: async () => String(password), onError: async (err) => { throw err; } });
      }
      const sess = this.client.session.save();
      this.login = null;
      await this.client.disconnect().catch(() => {});
      this.client = null;
      this.saveSession(sess);                 // main stores it encrypted and sends it back as a secret
      return { ok: true };
    } catch (e) { this.set('error', e.errorMessage || e.message); return { ok: false, reason: String(e.errorMessage || e.message).slice(0, 200) }; }
  }

  /** Your channels and groups, for picking which ones to snipe from. */
  async channels() {
    if (!this.client || this.state !== 'listening') return { ok: false, reason: 'connect Telegram first' };
    try {
      const ds = await this.client.getDialogs({ limit: 300 });
      const list = ds.filter((d) => d.isChannel || d.isGroup).map((d) => ({ id: String(d.id), title: String(d.title || d.name || '').slice(0, 64), kind: d.isChannel && !d.isGroup ? 'channel' : 'group' }));
      for (const c of list) this.titles.set(c.id, c.title);
      return { ok: true, channels: list };
    } catch (e) { return { ok: false, reason: e.message }; }
  }

  async logout() {
    try { if (this.client) await this.client.invoke(new (this.L().Api.auth.LogOut)()); } catch { /* session may already be gone */ }
    await this.disconnect();
    this.saveSession('');
    this.set(this.creds() ? 'logged-out' : 'no-keys');
    return { ok: true };
  }
  async disconnect() { const c = this.client; this.client = null; if (c) { try { await c.disconnect(); } catch { /* closed */ } try { await c.destroy(); } catch { /* closed */ } } }
  status() { return { state: this.state === 'off' ? (this.getSecret('tgSession') ? 'off' : this.creds() ? 'logged-out' : 'no-keys') : this.state, error: this.error, me: this.me, hasKeys: !!this.creds(), loggedIn: !!this.getSecret('tgSession'), messages: this.count, lastAt: this.last }; }
}

module.exports = { TgListener, messageParts };
