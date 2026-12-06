// Renderer side of the "ui" audit fixes. Everything here is a pure helper the views render from,
// plus source checks that the helpers are wired into the window (no DOM is needed).
// AG-03, AG-04, AG-08, AG-09, REL-1, RV-1, RV-4, RV-6, RV-7, UI-1, UI-3, UI-6, UI-7, UI-8, UI-9,
// UI-12, UPG-1, DATA-STALE-WINDOW. The engine side is in ui-fixes.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from '../renderer/views/agents.js';
import * as S from '../renderer/views/settings.js';
import * as P from '../renderer/views/portfolio.js';
import * as R from '../renderer/views/research.js';
import { engineBannerModel } from '../renderer/ui/shellstate.js';
import { headFoldCount, headLabel } from '../renderer/chart/headfit.js';
import { clipTitle } from '../renderer/ui/layout.js';
import { bookAge, BOOK_STALE_MS } from '../renderer/chart/depth.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ------------------------------------------------------------------ AG-08
test('AG-08: a signal is shown as a 0-1 score with an explanation, never as a percentage that reads as a probability', () => {
  assert.equal(A.signalScoreText({ confidence: 0.58 }), 'score 0.58');
  assert.equal(A.signalScoreText({}), 'score —');
  assert.ok(!/%/.test(A.signalScoreText({ confidence: 0.6 })));
  assert.match(A.SCORE_TITLE, /not a probability/);
});

// ------------------------------------------------------------------ AG-03
test('AG-03: the permissions row says what is enforced and what was stopped', () => {
  assert.match(A.PERMISSION_NOTE, /Enforced by the engine/);
  assert.match(A.PERMISSION_NOTE, /Closing and cancelling are never blocked/);
  const t = A.permissionsText({ permissions: { assets: ['BTC', 'ETH'], strategies: 'all' }, blocked: { signals: 3, intents: 1, last: { t: 1, kind: 'signals', what: 'SOL', reason: 'signal for SOL not published' } } });
  assert.match(t, /^assets: BTC, ETH · strategies: all · enforced/);
  assert.match(t, /stopped this session: 3 signal\(s\), 1 order\(s\)/);
  assert.match(t, /signal for SOL not published/);
  assert.equal(A.permissionsText({ permissions: { assets: 'all', strategies: 'all' } }), 'assets: all · strategies: all · unrestricted');
});

// ------------------------------------------------------------------ AG-04
test('AG-04: the Ask panel is wired to the engine, sends only real turns as history and labels the answer', () => {
  const code = src('renderer/views/agents.js');
  assert.match(code, /invoke\('ask', \{ q, history \}\)/, 'the panel calls the ask channel');
  assert.ok(!/innerHTML/.test(code.replace(/\/\/.*$/gm, '')), 'answers are rendered as text');
  assert.deepEqual(A.askHistory([{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'error', text: 'c' }, { role: 'user', text: 'd' }]),
    [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'd' }], 'a refusal shown in the log is not sent back as conversation');
  const meta = A.askAnswerMeta({ ok: true, model: 'claude-x', usd: 0.0123 });
  assert.match(meta, /^A09 Orchestrator · claude-x · cost \$0\.012/);
  assert.match(meta, /AI inference, not advice; it cannot place orders/);
  assert.match(A.askAnswerMeta({ ok: true }), /model not reported · cost not reported/, 'missing figures are stated, not invented');
});

// ------------------------------------------------------------------ RV-1
test('RV-1: a proposal the build cannot apply is labelled before the decision and reported truthfully after it', () => {
  assert.match(A.recordOnlyNote({ action: { type: 'adopt-genome' } }), /records your decision only/);
  assert.match(A.recordOnlyNote({ action: { type: 'review-signal-weight' } }), /records your decision only/);
  assert.equal(A.recordOnlyNote({ action: { type: 'retire-lesson' } }), null);
  assert.equal(A.recordOnlyNote({ action: { type: 'constructor' } }), null);
  assert.deepEqual(A.proposalOutcome({ status: 'approved', applied: { applied: true, note: 'lesson #3 retired' } }), { cls: 'up', text: 'Applied: lesson #3 retired' });
  assert.deepEqual(A.proposalOutcome({ status: 'approved', applied: { applied: false, note: 'approval recorded' } }), { cls: 'warn', text: 'Recorded only, nothing changed: approval recorded' });
  assert.match(A.proposalOutcome({ status: 'approved' }).text, /did not report what this approval changed/);
  assert.equal(A.proposalOutcome({ status: 'pending' }), null);
  assert.equal(A.proposalOutcome({ status: 'rejected' }), null);
  assert.deepEqual(A.decisionToast({ applied: { applied: false, note: 'approval recorded' } }, true), { text: 'Proposal approved. Recorded only, nothing changed: approval recorded', level: 'warn', ms: 12000 });
  assert.equal(A.decisionToast({ applied: { applied: true, note: 'done' } }, true).level, 'info');
  assert.match(A.decisionToast({}, false).text, /rejected: nothing changes/);
});

// ------------------------------------------------------------------ AG-09
test('AG-09: Settings shows the cadence that is really running next to each cycle field', () => {
  const news = S.LLM_FIELDS.find((x) => x.key === 'newsEveryMin'), brain = S.LLM_FIELDS.find((x) => x.key === 'brainEveryMin');
  assert.equal(news.agent, 'news'); assert.equal(brain.agent, 'orchestrator');
  assert.deepEqual([news.min, news.max], [2, 120]);
  assert.deepEqual(S.cycleNote(news, { newsEveryMin: 10 }, [{ key: 'news', id: 'A02', freqMs: 600000 }]), { text: 'in effect now: A02 runs every 10 min', cls: 'dim' });
  const diff = S.cycleNote(news, { newsEveryMin: 10 }, [{ key: 'news', id: 'A02', freqMs: 180000 }]);
  assert.equal(diff.cls, 'warn');
  assert.match(diff.text, /A02 runs every 3 min.*this field shows 10/);
  assert.match(S.cycleNote(news, { newsEveryMin: 10 }, [{ key: 'news', id: 'A02', freqMs: 600000, paused: true }]).text, /A02 is paused/);
  assert.deepEqual(S.cycleNote(news, { newsEveryMin: 10 }, []), { text: '', cls: '' }, 'no claim before the agent list arrives');
});

// ------------------------------------------------------------------ UI-6 + UI-7
test('UI-6: clearing the Telegram chat ID is reported as "alerts off", an invalid ID is not saved', () => {
  const cleared = S.tgChatSave('   ');
  assert.deepEqual([cleared.ok, cleared.value, cleared.cleared, cleared.level], [true, '', true, 'warn']);
  assert.match(cleared.text, /cleared: Telegram alerts are off/);
  assert.deepEqual(S.tgChatSave(' -1001234567890 '), { ok: true, value: '-1001234567890', cleared: false, text: 'Telegram chat ID saved', level: 'info' });
  assert.equal(S.tgChatSave('@my_channel').ok, true);
  const bad = S.tgChatSave('hello world');
  assert.equal(bad.ok, false);
  assert.match(bad.text, /^Not saved/);
});

test('UI-7: disabled controls say why', () => {
  assert.match(S.killButtonTitles('armed').reset, /Nothing to acknowledge/);
  assert.match(S.killButtonTitles('unknown').reset, /Waiting for the risk engine/);
  assert.match(S.killButtonTitles('tripped').kill, /Already tripped: re-arm first/);
  assert.match(S.killButtonTitles('tripped').reset, /Acknowledge the trip/);
  const code = src('renderer/views/research.js');
  for (const w of ['Run A08 now', 'Run backtest', 'Retrain', 'Run evolution']) assert.ok(code.includes(w), w);
});

// ------------------------------------------------------------------ UI-3 + UPG-1 + UI-12
test('UI-3: the Returns table shows calendar periods with their real length, and says when a period is partial', () => {
  const now = Date.UTC(2026, 11, 2, 15);
  const rows = P.calendarRows({ calendar: {
    day: { r: 0.94, from: Date.UTC(2026, 11, 2), boundary: Date.UTC(2026, 11, 2), partial: false, days: 0.625 },
    week: { r: 7, from: Date.UTC(2026, 11, 1, 8), boundary: Date.UTC(2026, 10, 30), partial: true, days: 1.29 }, month: null, asOf: now } });
  assert.deepEqual(rows.map((r) => r.key), ['day', 'week', 'month']);
  assert.equal(rows[0].label, 'Today (UTC)');
  assert.equal(rows[0].days, 0.625, 'the real length so far, not a fixed "1"');
  assert.match(rows[0].title, /last equity point before 2026-12-02 00:00 UTC/);
  assert.equal(rows[1].label, 'This week (UTC, from Mon) · partial, since 12-01 08:00');
  assert.match(rows[1].title, /Partial period/);
  assert.deepEqual([rows[2].r, rows[2].days], [null, null]);
  assert.ok(P.calendarRows({}).every((r) => r.r === null), 'no calendar data gives empty rows, not rolling ones under a calendar label');
  // perfDisplay keeps the engine's calendar block for the table.
  const d = P.perfDisplay({ equity: 100, calendar: { day: { r: 0.01, from: 1, boundary: 1, partial: false, days: 0.5 }, week: null, month: null, asOf: now } });
  assert.ok(d.calendar && d.calendar.day, 'calendar block is passed to the view');
  assert.ok(Math.abs(d.calendar.day.r - 1) < 1e-9, 'as a percentage');
});

test('UPG-1 / UI-12: the equity note, drawdown axis and date fields are truthful and consistent', () => {
  assert.equal(P.equityNote({ trades: 13, ledgerOnlyTrades: 13 }, [{ t: 1, v: 1 }]), '', 'with the ledger trades counted there is no "0 trades" note');
  assert.match(P.equityNote({ trades: 0, equity: 10030 }, [{ t: 1, v: 10000 }, { t: 2, v: 10030 }]), /equity change comes from trades outside it, fees or funding/);
  assert.match(P.equityNote({ trades: 0, equity: 10000 }, [{ t: 1, v: 10000 }]), /equity is the starting balance/);
  assert.match(src('renderer/views/portfolio.js'), /ledgerOnlyTrades/, 'the view states how many trades came from the ledger');
  assert.deepEqual([P.ddAxisLabel(-12.34), P.ddAxisLabel(-0.02), P.ddAxisLabel(0), P.ddAxisLabel(-0.004)], ['-12.3%', '-0.02%', '0.00%', '0.00%']);
  assert.deepEqual(P.parseUtcDate('2026-12-02'), { ok: true, value: '2026-12-02' });
  assert.deepEqual(P.parseUtcDate(''), { ok: true, value: '' });
  for (const bad of ['02/12/2026', '2026-13-40', '2026-02-30', '2026-2-3']) assert.equal(P.parseUtcDate(bad).ok, false, bad);
});

// ------------------------------------------------------------------ RV-4 + RV-6 + RV-7
test('RV-4: a backtest row with a flat spread ({ min, max, mean, n }) shows its phase range and count', () => {
  const b = R.btRow({ profile: 'composite', name: 'Composite', spread: { min: -1.2, max: 3.4, mean: 0.8, sd: 1.1, n: 4 }, positivePhases: 3 });
  assert.deepEqual([b.min, b.max, b.nPhases, b.returnPct], [-1.2, 3.4, 4, 0.8]);
  assert.equal(R.phaseCell(b), '3/4');
  const nested = R.btRow({ profile: 'x', spread: { returnPct: { min: -2, max: 5, mean: 1, n: 3 } }, positivePhases: 2 });
  assert.deepEqual([nested.min, nested.max, R.phaseCell(nested)], [-2, 5, '2/3'], 'the nested shape still works');
  assert.equal(R.phaseCell(R.btRow({ profile: 'y' })), '—');
});

test('RV-6 / RV-7: a used-up holdout reads "none available until", load errors read as sentences', () => {
  assert.equal(R.holdoutWindowText({ from: Date.UTC(2026, 11, 5), to: Date.UTC(2026, 11, 4, 9), fresh: false, reason: 'used', nextAt: Date.UTC(2026, 11, 19) }), 'none available until 2026-12-19 · the data up to here was already tested');
  assert.equal(R.holdoutWindowText({ from: Date.UTC(2026, 10, 20), to: Date.UTC(2026, 11, 4), fresh: true }), '2026-11-20 → 2026-12-04 · unseen');
  assert.equal(R.holdoutWindowText(null), '—');
  assert.equal(R.manifestErrorText({ coin: 'SOL', what: 'funding', message: 'HTTP 429 from api.hyperliquid.xyz', status: 429 }), 'SOL funding: HTTP 429 from api.hyperliquid.xyz');
  assert.equal(R.manifestErrorText({ coin: 'ETH', what: 'candles', message: 'timed out', status: 504 }), 'ETH candles: timed out (HTTP 504)');
  assert.equal(R.manifestErrorText('boom'), 'boom');
  assert.equal(R.manifestErrorText(null), 'failed, no reason recorded');
  assert.ok(!/[{}]/.test(R.manifestErrorText({ coin: 'BTC', message: 'x' })), 'never raw JSON');
});

// ------------------------------------------------------------------ REL-1
test('REL-1: a stopped or restarting engine is stated in the window; a running one shows nothing', () => {
  assert.equal(engineBannerModel({ engine: 'running' }), null);
  assert.equal(engineBannerModel(null), null);
  const stopped = engineBannerModel({ engine: 'stopped', canRestart: true, detail: 'The engine stopped 5 times in 10 minutes.', lastExit: { code: 1, t: Date.UTC(2026, 11, 2, 15) } });
  assert.deepEqual([stopped.level, stopped.badge, stopped.canRestart], ['error', 'ENGINE STOPPED', true]);
  assert.equal(stopped.title, 'ENGINE STOPPED · PAPER DESK NOT RUNNING');
  assert.match(stopped.text, /Stops, targets, working orders and the risk loop are not being managed/);
  assert.match(stopped.text, /last one received, not live/);
  assert.match(stopped.text, /stopped at 15:00:00 UTC/);
  assert.match(stopped.text, /5 times in 10 minutes/);
  const re = engineBannerModel({ engine: 'restarting', detail: 'd' });
  assert.deepEqual([re.level, re.badge, re.canRestart], ['warn', 'ENGINE RESTARTING', false]);
  assert.equal(engineBannerModel({ engine: 'starting' }).badge, 'ENGINE STARTING');
  assert.equal(engineBannerModel({ engine: 'down' }).level, 'error');
  // Wired: the banner is mounted at start-up, the topbar badge follows it, and the button asks the shell to restart.
  assert.match(src('renderer/app.js'), /mountEngineBanner\(\)/);
  assert.match(src('renderer/ui/topbar.js'), /bus\.on\('shell', renderRisk\)/);
  const ss = src('renderer/ui/shellstate.js');
  assert.match(ss, /invoke\('engine:control', 'restart'\)/);
  assert.ok(!/innerHTML/.test(ss));
  assert.ok(!/h\([`'][a-z0-9]*#/.test(ss), "h() has no '#id' shorthand: the banner sets its id as an attribute");
  assert.match(ss, /id: 'engine-banner'/);
  assert.match(src('main.js'), /sendRenderer\('shell', shellEngineState\(/);
});

// ------------------------------------------------------------------ UI-1
test('UI-1: chart toolbar controls that do not fit are folded into an overflow menu instead of being cut off', () => {
  const items = [50, 50, 50, 50, 50, 50, 50];
  assert.equal(headFoldCount(600, 200, items, 24), 0, 'everything fits: no overflow button');
  assert.equal(headFoldCount(400, 200, items, 24), 4, 'room for three controls plus the overflow button');
  assert.equal(headFoldCount(100, 200, [50, 50], 24), 2, 'no room at all: everything foldable is folded');
  assert.equal(headFoldCount(0, 200, [50], 24), 0, 'an unmeasured header (width 0) is left alone');
  for (let avail = 220; avail <= 620; avail += 7) {
    const n = headFoldCount(avail, 200, items, 24);
    const used = 200 + items.slice(n).reduce((a, b) => a + b, 0) + (n ? 24 : 0);
    assert.ok(n === items.length || used <= avail, `at ${avail}px the visible controls fit (${used})`);
  }
  assert.deepEqual([headLabel('ind', 1000), headLabel('ind', 500), headLabel('cmp', 900), headLabel('cmp', 500)], ['INDICATORS ▾', 'IND ▾', 'COMPARE', 'CMP']);
  const js = src('renderer/chart/chart.js'), css = src('renderer/chart/chart.css');
  assert.match(js, /_fitHead\(\)/);
  assert.match(js, /headFoldCount\(/);
  assert.match(js, /axc-more/);
  assert.match(css, /\.axc-btn\.axc-folded \{ display: none; \}/);
});

// ------------------------------------------------------------------ UI-8
test('UI-8: clipped text gets a tooltip, an author-written title is never replaced', () => {
  assert.deepEqual(clipTitle({ tag: 'SPAN', scrollWidth: 92, clientWidth: 90, text: ' HL CB KR  BUS MP ', title: '' }), { set: 'HL CB KR BUS MP' });
  assert.equal(clipTitle({ tag: 'SPAN', scrollWidth: 90, clientWidth: 90, text: 'x', title: '' }), null, 'text that fits gets no title');
  assert.equal(clipTitle({ tag: 'SPAN', scrollWidth: 99, clientWidth: 90, text: 'x', title: 'written by the panel' }), null);
  assert.deepEqual(clipTitle({ tag: 'SPAN', scrollWidth: 90, clientWidth: 90, text: 'x', title: 'x', auto: true }), { clear: true }, 'removed again once the text fits');
  assert.equal(clipTitle({ tag: 'SPAN', scrollWidth: 99, clientWidth: 90, text: 'x', title: 'x', auto: true }), null, 'unchanged text is not rewritten');
  assert.deepEqual(clipTitle({ tag: 'SELECT', selectedText: 'ALL SYMBOLS', title: '' }), { set: 'ALL SYMBOLS' });
  assert.deepEqual(clipTitle({ tag: 'INPUT', value: '', placeholder: 'Filter', title: '' }), { set: 'Filter' });
  assert.equal(clipTitle({ tag: 'DIV', scrollWidth: 500, clientWidth: 90, text: 'x', title: '', clips: false }), null, 'a scrolling container is not "clipped text"');
  assert.match(src('renderer/app.js'), /installClipTitles\(\)/);
  assert.match(src('renderer/ui/layout.js'), /el\.type !== 'password'/, 'a password field is never copied into a title');
});

// ------------------------------------------------------------------ UI-9
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
test('UI-9: dim label text reaches 4.5:1 on the dark panels, and badges are at least 10 px', () => {
  const css = src('renderer/styles.css');
  const tok = (name) => { const m = new RegExp(`--${name}: (#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})(?![0-9a-fA-F])`).exec(css)[1]; return m.length === 4 ? `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}` : m; };
  for (const bg of ['bg', 'panel', 'panel2', 'head']) assert.ok(contrast(tok('dim'), tok(bg)) >= 4.5, `--dim on --${bg}: ${contrast(tok('dim'), tok(bg)).toFixed(2)}`);
  const bdg = /^\.bdg \{[^}]*font: 700 (\d+(?:\.\d+)?)px/m.exec(css);
  assert.ok(bdg && +bdg[1] >= 10, `.bdg font size ${bdg && bdg[1]}`);
  const vb = /^\.vbadge \{[^}]*font: 700 (\d+(?:\.\d+)?)px/m.exec(src('renderer/views/views.css'));
  assert.ok(vb && +vb[1] >= 10);
  assert.ok(!/#5a616d/i.test(css), 'the old 3:1 dim colour is not hard-coded anywhere in the shell stylesheet');
});

// ------------------------------------------------------------------ DATA-STALE-WINDOW
test('DATA-STALE-WINDOW: the depth chart measures the book age on the exchange clock', () => {
  // r is stamped with the engine's exchange-corrected time; with the local clock 1.93 s behind,
  // "Date.now() - r" showed a book 1.9 s younger than it is and flagged STALE at 6.9 s.
  const r = 1_000_000, offset = 1930;
  const localNow = r + 5100 - offset;                  // 5.1 s after the stamp on the exchange clock
  assert.deepEqual(bookAge({ r }, localNow + offset), { age: 5100, stale: true });
  assert.equal(bookAge({ r }, localNow).stale, false, 'the raw local clock would still call it fresh');
  assert.deepEqual(bookAge({ r }, r + BOOK_STALE_MS), { age: 5000, stale: false });
  assert.deepEqual(bookAge({}, 5), { age: null, stale: false });
  assert.equal(bookAge({ r: 2000 }, 1000).age, 0, 'never negative');
  const code = src('renderer/chart/depth.js');
  assert.ok(!/Date\.now\(\) - book\.r/.test(code));
  assert.match(code, /nowMs\(\)/);
});
