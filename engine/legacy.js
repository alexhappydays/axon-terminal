'use strict';
// State files of the build before the rebuild (UPG-3, AG-13).
//
// The previous build kept its learned state in top-level JSON files this build does not read:
// decisions.json, weights.json, model.json, evolution.json, evolved.json, reactions.json. They are
// never deleted or changed. On the first start that finds any of them:
// - decisions.json (the owner's recorded decisions) is copied into the journal as 'decision' records
//   at their original times, marked `legacy: true` with their provenance, so they stay visible
//   (journal:query) instead of disappearing with the old decisions tab. They are history only:
//   nothing trades on them and they are not put into agent memory.
// - one line says which earlier-build files were found, that they are kept, and that this build does
//   not use them (no silent drop).
// A marker file (legacy-import.json) makes this happen once.
const fs = require('fs');
const path = require('path');

const LEGACY = [
  ['decisions', 'recorded decisions'],
  ['weights', 'learned composite weights; this build trades the fixed weights'],
  ['model', 'trained model; this build trains and validates its own in research'],
  ['evolution', 'evolution population; this build starts its own'],
  ['evolved', 'evolved strategy; this build validates its own'],
  ['reactions', 'news reaction statistics; this build measures its own'],
];
const MARKER = 'legacy-import';
const MAX_DECISIONS = 500;
const str = (x, n) => String(x == null ? '' : x).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n);

/**
 * -> { state: 'none' | 'done-before' | 'imported', files: [name], decisions: n, line: string|null }
 * `line` is the one message to log (null when there is nothing to say).
 */
function importLegacy({ dir, store, audit, now = Date.now } = {}) {
  if (!dir || !store || !audit) throw new TypeError('importLegacy needs dir, store and audit');
  const present = LEGACY.filter(([name]) => fs.existsSync(path.join(dir, `${name}.json`)));
  if (!present.length) return { state: 'none', files: [], decisions: 0, line: null };
  const before = store.load(MARKER, null);
  if (before && before.t) return { state: 'done-before', files: before.files || [], decisions: before.decisions || 0, line: null };

  let imported = 0, decisionsNote = '';
  if (present.some(([name]) => name === 'decisions')) {
    let rows = null;
    // Read directly: the store would move an unparseable file aside, and this file is not ours to move.
    try { rows = JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf8')); } catch (e) { decisionsNote = `decisions.json could not be read (${str(e.message, 80)}) and was not imported`; }
    if (rows && !Array.isArray(rows)) { decisionsNote = 'decisions.json is not a list and was not imported'; rows = null; }
    if (rows) {
      const T = now();
      const list = rows.filter((r) => r && typeof r === 'object').slice(-MAX_DECISIONS);
      list.forEach((r, i) => {
        const t = Number.isFinite(r.t) && r.t > Date.UTC(2015, 0, 1) && r.t <= T ? r.t : null;
        const conf = Number(r.confidence);
        audit.write('decision', {
          ...(t ? { t } : {}), decisionId: `legacy-${(t || T).toString(36)}-${i}`, legacy: true, agent: 'earlier build',
          provenance: 'earlier build (decisions.json), imported read-only; not used for trading or agent memory',
          by: str(r.by, 40) || 'unknown', timeKnown: !!t,
          actions: [{ coin: str(r.coin, 24), action: str(r.action, 24), confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : null,
            thesis: str(r.thesis, 240), drivers: Array.isArray(r.drivers) ? r.drivers.slice(0, 3).map((d) => str(d, 40)) : [], status: str(r.status, 24), note: str(r.note, 120) }],
        });
        imported++;
      });
      decisionsNote = `decisions.json: ${imported} decision(s) copied into the journal as earlier-build records${rows.length > list.length ? ` (the newest ${list.length} of ${rows.length})` : ''}`;
    }
  }
  const files = present.map(([name]) => `${name}.json`);
  store.writeNow(MARKER, { t: now(), files, decisions: imported });
  const unused = present.filter(([name]) => name !== 'decisions').map(([name, what]) => `${name}.json (${what})`);
  const line = `earlier-build files found and kept on disk unchanged: ${files.join(', ')}. ${decisionsNote ? decisionsNote + '. ' : ''}${unused.length ? `Not used by this build: ${unused.join('; ')}.` : ''}`.trim();
  return { state: 'imported', files, decisions: imported, line };
}

module.exports = { importLegacy, LEGACY, MARKER };
