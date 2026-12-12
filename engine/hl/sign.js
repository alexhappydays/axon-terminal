'use strict';
// Hyperliquid L1 action signing: a port of hyperliquid-python-sdk/hyperliquid/utils/signing.py
// (sign_l1_action, action_hash, float_to_wire, order wire format). It is checked byte for byte against
// that SDK's own published test vectors in test/hl-sign.test.js; change nothing here without re-running them.
//
//   hash      = keccak256( msgpack(action) ‖ nonce:u64be ‖ (0x00 | 0x01 ‖ vault:20) [‖ 0x00 ‖ expiresAfter:u64be] )
//   agent     = { source: 'a' (mainnet) | 'b' (testnet), connectionId: hash }
//   signature = secp256k1( EIP-712 digest of Agent under domain { Exchange, 1, chainId 1337, 0x0 } )
//
// The key signing here should be an API (agent) wallet: Hyperliquid lets an agent trade for the account
// but never withdraw or transfer. This module never logs or returns the key.
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { keccak_256 } = require('@noble/hashes/sha3.js');
const { encode } = require('@msgpack/msgpack');

const enc = new TextEncoder();
const hex = (u8) => Buffer.from(u8).toString('hex');
const fromHex = (s) => Uint8Array.from(Buffer.from(String(s).replace(/^0x/, ''), 'hex'));
const cat = (...xs) => { const n = xs.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };
const u64be = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
const u256be = (n) => { const b = new Uint8Array(32); new DataView(b.buffer).setBigUint64(24, BigInt(n)); return b; };
/** Python's to_hex(int): no leading zeros. The SDK sends r and s this way. */
const minHex = (u8) => `0x${BigInt(`0x${hex(u8)}`).toString(16)}`;

/** float_to_wire: at most 8 decimals, no trailing zeros, refuses values that would be rounded. */
function floatToWire(x) {
  const v = Number(x);
  if (!Number.isFinite(v)) throw new Error(`floatToWire: not a number (${x})`);
  const rounded = v.toFixed(8);
  if (Math.abs(Number(rounded) - v) >= 1e-12) throw new Error(`floatToWire: ${x} would be rounded`);
  let s = rounded.replace(/\.?0+$/, '');
  if (s === '-0' || s === '') s = '0';
  return s;
}
function floatToIntForHashing(x) { const w = x * 1e8; if (Math.abs(Math.round(w) - w) >= 1e-3) throw new Error('rounding'); return Math.round(w); }

/** Perp price rule: at most 5 significant figures and at most (6 - szDecimals) decimals. Integers are always allowed. */
function roundPx(px, szDecimals) {
  if (!(px > 0)) throw new Error('price must be positive');
  if (Number.isInteger(px)) return px;
  const sig = Number(px.toPrecision(5));
  const d = Math.max(0, 6 - szDecimals);
  return Number(sig.toFixed(d));
}
/** Size rounded DOWN to szDecimals (never more than asked). */
function roundSz(sz, szDecimals) { const f = 10 ** szDecimals; return Math.floor(sz * f + 1e-9) / f; }

/** order type: { limit: { tif: 'Gtc'|'Ioc'|'Alo' } } | { trigger: { triggerPx, isMarket, tpsl: 'tp'|'sl' } } */
function orderTypeToWire(t) {
  if (t && t.limit) return { limit: { tif: t.limit.tif } };
  if (t && t.trigger) return { trigger: { isMarket: !!t.trigger.isMarket, triggerPx: floatToWire(t.trigger.triggerPx), tpsl: t.trigger.tpsl } };
  throw new Error('invalid order type');
}
/** Key order matters (it is hashed): a, b, p, s, r, t[, c]. */
function orderWire({ asset, isBuy, limitPx, sz, reduceOnly = false, orderType, cloid = null }) {
  const w = { a: asset, b: !!isBuy, p: floatToWire(limitPx), s: floatToWire(sz), r: !!reduceOnly, t: orderTypeToWire(orderType) };
  if (cloid) w.c = cloid;
  return w;
}
function orderAction(wires, grouping = 'na') { return { type: 'order', orders: wires, grouping }; }

function actionHash(action, vaultAddress, nonce, expiresAfter = null) {
  const parts = [encode(action), u64be(nonce)];
  if (vaultAddress == null) parts.push(Uint8Array.of(0)); else parts.push(Uint8Array.of(1), fromHex(vaultAddress));
  if (expiresAfter != null) parts.push(Uint8Array.of(0), u64be(expiresAfter));
  return keccak_256(cat(...parts));
}

const DOMAIN_TYPE = keccak_256(enc.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
const AGENT_TYPE = keccak_256(enc.encode('Agent(string source,bytes32 connectionId)'));
const L1_DOMAIN = keccak_256(cat(DOMAIN_TYPE, keccak_256(enc.encode('Exchange')), keccak_256(enc.encode('1')), u256be(1337), new Uint8Array(32)));
function l1Digest(hash, isMainnet) {
  const struct = keccak_256(cat(AGENT_TYPE, keccak_256(enc.encode(isMainnet ? 'a' : 'b')), hash));
  return keccak_256(cat(Uint8Array.of(0x19, 0x01), L1_DOMAIN, struct));
}

function parseKey(k) {
  const s = String(k || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error('an API wallet private key is 64 hex characters (optionally starting with 0x)');
  const u8 = fromHex(s);
  if (!secp256k1.utils.isValidSecretKey(u8)) throw new Error('not a valid secp256k1 private key');
  return u8;
}
/** 0x-address of a key (Ethereum style: last 20 bytes of keccak of the uncompressed public key). */
function addressOf(key) {
  const pub = secp256k1.getPublicKey(parseKey(key), false).slice(1);
  return `0x${hex(keccak_256(pub).slice(-20))}`;
}

function signL1Action(key, action, vaultAddress, nonce, expiresAfter, isMainnet) {
  const digest = l1Digest(actionHash(action, vaultAddress, nonce, expiresAfter), isMainnet);
  const rec = secp256k1.sign(digest, parseKey(key), { prehash: false, format: 'recovered' });
  return { r: minHex(rec.slice(1, 33)), s: minHex(rec.slice(33, 65)), v: 27 + rec[0] };
}
/** Address that produced a signature (used to self-check before sending anything). */
function recoverL1Signer(action, sig, vaultAddress, nonce, expiresAfter, isMainnet) {
  const digest = l1Digest(actionHash(action, vaultAddress, nonce, expiresAfter), isMainnet);
  const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
  const bytes = cat(Uint8Array.of(sig.v - 27), fromHex(pad(sig.r)), fromHex(pad(sig.s)));
  const pub = secp256k1.Signature.fromBytes(bytes, 'recovered').recoverPublicKey(digest).toBytes(false).slice(1);
  return `0x${hex(keccak_256(pub).slice(-20))}`;
}

/** 16-byte client order id as 0x + 32 hex chars. Deterministic from a seed, so the same intent never gets two ids. */
function cloidFrom(seed) { return `0x${hex(keccak_256(enc.encode(String(seed))).slice(0, 16))}`; }

module.exports = { floatToWire, floatToIntForHashing, roundPx, roundSz, orderWire, orderAction, actionHash, l1Digest, signL1Action, recoverL1Signer, addressOf, parseKey, cloidFrom, hex };
