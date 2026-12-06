// ON-CHAIN view helpers (renderer/views/onchain.js) on a real OnChain module snapshot captured from the
// live engine modules (test/fixtures/f2-engine-snapshot.json): observed facts and AI inferences never mix.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitObserved, addrText, sourceRows } from '../renderer/views/onchain.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const ENGINE = JSON.parse(fs.readFileSync(path.join(dir, 'f2-engine-snapshot.json'), 'utf8'));
const OC = ENGINE.onchain;

test('observed on-chain items are grouped by kind, deduped and newest first', () => {
  const S = splitObserved(OC);
  const n = OC.items.filter((i) => i.observed !== false).length;
  assert.equal(S.transfer.length + S.stable.length + S.tvl.length + S.other.length, n);
  assert.ok(S.transfer.every((x) => x.kind === 'btc-transfer' && x.observed === true));
  for (const k of ['transfer', 'stable', 'tvl']) for (let i = 1; i < S[k].length; i++) assert.ok(S[k][i - 1].t >= S[k][i].t);
  const dup = splitObserved({ items: [...OC.items, ...OC.items] });
  assert.equal(dup.transfer.length, S.transfer.length, 'the same item id is shown once');
});

test('AI explanations are kept apart from observations, linked by refId or listed as unlinked', () => {
  const ref = OC.items[0]?.id || 'btc:none';
  const snap = { ...OC, items: [...OC.items, { id: 'x1', kind: 'btc-transfer', observed: false, refId: ref, text: 'model guess' }],
    explanations: [{ id: 'e1', refId: ref, text: 'probably an exchange cold wallet', agent: 'A05', confidence: 0.4, t: 1 }, { id: 'e2', text: 'general note', agent: 'A05', t: 2 }] };
  const S = splitObserved(snap);
  assert.equal(S.transfer.length + S.stable.length + S.tvl.length + S.other.length, OC.items.length, 'an observed:false item is never counted as observed');
  assert.equal(S.inferred.get(ref).length, 2);
  assert.ok(S.inferred.get(ref).every((e) => e.observed === false));
  assert.deepEqual(S.unlinked.map((e) => e.id), ['e2']);
});

test('addresses are "unlabelled" unless the label carries its public source', () => {
  const tx = OC.items.find((i) => i.kind === 'btc-transfer');
  if (tx) for (const a of [...tx.from, ...tx.to]) assert.match(addrText(a), a.label && a.label.source ? /\(/ : /unlabelled/);
  assert.equal(addrText({ addr: 'bc1qxyz0000000000000000000000000000abcd', label: { label: 'Exchange X', source: 'public attestation' } }), 'Exchange X (public attestation)');
  assert.match(addrText({ addr: 'bc1qxyz0000000000000000000000000000abcd', label: { label: 'Exchange X' } }), /unlabelled/, 'a label without a source is ignored');
  assert.equal(addrText(null), 'unlabelled');
});

test('source rows come from the module feed status; stopped failover sockets are hidden', () => {
  const rows = sourceRows(OC, ENGINE.whales, ENGINE.capturedAt);
  const feeds = OC.status.feeds.filter((f) => f.state !== 'stopped');
  assert.equal(rows.length, feeds.length + 1);
  assert.ok(rows.every((r) => typeof r.state === 'string'));
  assert.equal(rows.at(-1).id, 'whales');
  assert.deepEqual(sourceRows(null, null), []);
});
