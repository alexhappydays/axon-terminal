// Intelligence stream (right panel): news, analysis, whale, on-chain, anomaly, signal, macro,
// risk and liquidation items from the engine's 'intel' events. Observed facts and AI inferences
// are badged differently; every item shows its source and age. Titles/bodies are untrusted
// external text and only ever reach the DOM as text nodes. Links open in the system browser.
import { h, setText, state, bus, select, invoke, fmtAge, fmtTime, perFrame } from './core.js';
import { panel, nowMs, registerState } from './layout.js';

export const KINDS = [
  ['news', 'NEWS'], ['analysis', 'ANLS'], ['signal', 'SIG'], ['whale', 'WHALE'], ['onchain', 'ONCH'],
  ['anomaly', 'ANOM'], ['macro', 'MACRO'], ['risk', 'RISK'], ['liquidation', 'LIQ'],
];
// Global news topics (the second chip row). An item can be in more than one.
export const TOPICS = [
  ['breaking', 'BREAKING', 'News from the last 6 hours rated notable or high'],
  ['econ', 'ECONOMY', 'Central banks, economic releases and macro news'],
  ['reg', 'REGULATION', 'Regulators, courts, sanctions and legislation'],
  ['etf', 'ETF', 'ETF news: approvals, filings, launches and reported flows'],
  ['sec', 'SECURITY', 'Hacks, exploits and other security incidents'],
];
const BREAKING_MS = 6 * 3600e3;
// Topics an item belongs to. Pure; tested.
export function topicsOf(it, now = Date.now()) {
  const out = [];
  const cat = it && it.meta ? it.meta.category : null;
  if (!it) return out;
  if (it.kind === 'news' && it.severity !== 'info' && now - it.t <= BREAKING_MS && now - it.t >= -60e3) out.push('breaking');
  if (it.kind === 'macro' || cat === 'macro') out.push('econ');
  if (cat === 'regulation') out.push('reg');
  if (cat === 'etf') out.push('etf');
  if (cat === 'security') out.push('sec');
  return out;
}
const SEV_RANK = { info: 0, notable: 1, high: 2 };
const MAX_ITEMS = 600;

// Merge incoming items (array or single) into a list sorted newest first, deduped by id. Pure.
export function mergeIntel(list, incoming, max = MAX_ITEMS) {
  const add = Array.isArray(incoming) ? incoming : incoming ? [incoming] : [];
  if (!add.length) return list;
  const byId = new Map(list.map((x) => [x.id, x]));
  for (const it of add) if (it && it.id != null && Number.isFinite(+it.t)) byId.set(it.id, it);
  return [...byId.values()].sort((a, b) => b.t - a.t).slice(0, max);
}

// Apply the panel filters. Pure; tested.
export function filterIntel(list, { kinds = null, minSev = 'info', asset = null, observed = 'all', topic = null, now = Date.now() } = {}) {
  const min = SEV_RANK[minSev] ?? 0;
  return list.filter((it) => (!kinds || kinds.has(it.kind))
    && (!topic || topicsOf(it, now).includes(topic))
    && (SEV_RANK[it.severity] ?? 0) >= min
    && (!asset || (it.assets || []).includes(asset))
    && (observed === 'all' || (observed === 'observed' ? it.observed === true : it.observed === false)));
}

const safeLink = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : null);

// ------------------------------------------------------------------ panel
let list = [];
let f = { kinds: null, minSev: 'info', selOnly: false, observed: 'all', topic: null };
let box, countEl, chipsEl, topicsEl, sevSel, selBtn, obsSel;
const nodes = new Map(); // id -> { el, age }

function itemNode(it) {
  const link = safeLink(it.link);
  const age = h('span.it-age.num');
  const sevCls = it.severity === 'high' ? 'sev-high' : it.severity === 'notable' ? 'sev-notable' : 'sev-info';
  const obs = it.observed === true
    ? h('span.bdg.obs', { title: 'Observed fact from the named source' }, 'OBS')
    : h('span.bdg.ai', { title: `AI-inferred${it.agent ? ` by ${it.agent}` : ''}; not an observed fact${Number.isFinite(it.confidence) ? ` · confidence ${Math.round(it.confidence * 100)}%` : ''}` }, `AI${Number.isFinite(it.confidence) ? ' ' + Math.round(it.confidence * 100) : ''}`);
  const title = link
    ? h('a.it-title', { href: '#', title: `Open in browser: ${link}`, onclick: (e) => { e.preventDefault(); invoke('open:external', link).catch(() => {}); } }, String(it.title || '').slice(0, 300))
    : h('span.it-title', String(it.title || '').slice(0, 300));
  const assets = (it.assets || []).slice(0, 6).map((a) => h('button.it-asset', { type: 'button', title: `Select ${a}`, onclick: () => select(String(a)) }, String(a)));
  const el = h(`article.it.${sevCls}`, { dataset: { id: String(it.id), kind: it.kind } },
    h('div.it-h', h('span.it-time.num', fmtTime(it.t, false)), h(`span.bdg.k-${it.kind}`, (KINDS.find((k) => k[0] === it.kind) || [0, String(it.kind || '?').toUpperCase()])[1]), obs,
      it.meta?.tier === 'P' ? h('span.bdg.off', { title: 'Official source: the institution\'s own press release' }, 'OFFICIAL') : null,
      h('span.it-src', String(it.source || 'unknown source').slice(0, 40)), age),
    title,
    it.body ? h('p.it-body', String(it.body).slice(0, 400)) : null,
    assets.length ? h('div.it-assets', assets) : null);
  return { el, age };
}

const render = perFrame(() => {
  if (!box) return;
  const asset = f.selOnly ? state.selected?.asset || null : null;
  const shown = filterIntel(list, { kinds: f.kinds, minSev: f.minSev, asset, observed: f.observed, topic: f.topic, now: nowMs() }).slice(0, 200);
  const want = shown.map((it) => {
    let n = nodes.get(it.id);
    if (!n || n.item !== it) { n = { ...itemNode(it), item: it }; nodes.set(it.id, n); }
    return n;
  });
  // Drop cached nodes for items that left the list.
  if (nodes.size > MAX_ITEMS + 50) { const keep = new Set(list.map((x) => x.id)); for (const id of nodes.keys()) if (!keep.has(id)) nodes.delete(id); }
  box.replaceChildren(...want.map((n) => n.el));
  if (!want.length) {
    box.appendChild(h('div.empty', list.length ? 'No items match the filters' : 'No intelligence items received from the engine yet'));
  }
  setText(countEl, `${shown.length}/${list.length}`);
  ages();
});

function ages() {
  const now = nowMs();
  for (const n of nodes.values()) if (n.el.isConnected) setText(n.age, fmtAge(n.item.t, now));
}

function renderChips() {
  chipsEl.replaceChildren(
    h(`button.chip${!f.kinds ? '.on' : ''}`, { type: 'button', onclick: () => { f.kinds = null; renderChips(); render(); } }, 'ALL'),
    ...KINDS.map(([k, label]) => h(`button.chip${f.kinds?.has(k) ? '.on' : ''}`, { type: 'button', title: `Show ${k} items (Ctrl+click: only this kind)`, onclick: (e) => {
      if (e.ctrlKey || !f.kinds) f.kinds = new Set([k]);
      else { f.kinds.has(k) ? f.kinds.delete(k) : f.kinds.add(k); if (!f.kinds.size) f.kinds = null; }
      renderChips(); render();
    } }, label)));
  topicsEl.replaceChildren(h('span.int-lbl', 'GLOBAL NEWS'),
    ...TOPICS.map(([k, label, tip]) => h(`button.chip${f.topic === k ? '.on' : ''}`, { type: 'button', title: `${tip} (click again to clear)`, onclick: () => { f.topic = f.topic === k ? null : k; renderChips(); render(); } }, label)));
  selBtn.classList.toggle('on', f.selOnly);
  setText(selBtn, f.selOnly ? `ONLY ${state.selected?.asset || '—'}` : 'ALL ASSETS');
}

export function createIntel() {
  countEl = h('span.pnl-count.num');
  sevSel = h('select', { 'aria-label': 'Minimum severity', title: 'Minimum severity' },
    h('option', { value: 'info' }, 'ALL SEV'), h('option', { value: 'notable' }, 'NOTABLE+'), h('option', { value: 'high' }, 'HIGH'));
  obsSel = h('select', { 'aria-label': 'Observed or AI-inferred', title: 'Observed facts vs AI inferences' },
    h('option', { value: 'all' }, 'OBS+AI'), h('option', { value: 'observed' }, 'OBSERVED'), h('option', { value: 'ai' }, 'AI ONLY'));
  selBtn = h('button.chip', { type: 'button', title: 'Show only items about the selected asset' });
  chipsEl = h('div.int-chips');
  topicsEl = h('div.int-chips.int-topics');
  box = h('div.int-list', { tabindex: '0', 'aria-label': 'Intelligence items' });
  const body = h('div.int', h('div.int-bar', chipsEl, selBtn), h('div.int-bar', topicsEl), box);
  const p = panel({ id: 'intel', title: 'INTELLIGENCE', code: 'INT', tools: [sevSel, obsSel, countEl], body });
  sevSel.addEventListener('change', () => { f.minSev = sevSel.value; render(); });
  obsSel.addEventListener('change', () => { f.observed = obsSel.value; render(); });
  selBtn.addEventListener('click', () => { f.selOnly = !f.selOnly; renderChips(); render(); });
  // Arrow keys move between items; Enter opens the focused item's link.
  box.addEventListener('keydown', (e) => {
    const items = [...box.querySelectorAll('.it')];
    const i = items.indexOf(document.activeElement?.closest?.('.it'));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (n) { n.tabIndex = -1; n.focus(); n.scrollIntoView({ block: 'nearest' }); }
    } else if (e.key === 'Enter' && i >= 0) items[i].querySelector('a.it-title')?.click();
  });

  // app.js accumulates 'intel' events into state.intelList from the first event on.
  bus.on('intelList', (l) => { list = l || []; render(); });
  bus.on('selected', () => { if (f.selOnly) { renderChips(); render(); } });
  registerState('intel', {
    get: () => ({ kinds: f.kinds ? [...f.kinds] : null, minSev: f.minSev, selOnly: f.selOnly, observed: f.observed, topic: f.topic }),
    set: (v) => { if (!v) return; f.kinds = Array.isArray(v.kinds) && v.kinds.length ? new Set(v.kinds) : null; f.minSev = v.minSev || 'info'; f.selOnly = !!v.selOnly; f.observed = v.observed || 'all'; f.topic = TOPICS.some((t) => t[0] === v.topic) ? v.topic : null; sevSel.value = f.minSev; obsSel.value = f.observed; renderChips(); render(); },
  });
  list = state.intelList || [];
  renderChips(); render();
  setInterval(ages, 5000);
  return { el: p.el };
}
