'use strict';
// Solana hot-wallet signer with no third-party dependency: base58, the transaction wire format and
// ed25519 via node:crypto. Used only by the live swap adapter (engine/solana/live.js).
//
// Rules:
// - The secret never leaves this module's closure: the returned wallet exposes the public address and
//   sign(), nothing else. The KeyObject is not exportable through the wallet object.
// - sign() refuses a transaction unless this wallet is one of the required signers, and only fills
//   its own signature slot. It never alters the message bytes it was given.
const crypto = require('crypto');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP = new Map([...ALPHABET].map((c, i) => [c, i]));

function b58encode(bytes) {
  const src = Uint8Array.from(bytes);
  let zeros = 0;
  while (zeros < src.length && src[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < src.length; i++) {
    let carry = src[i];
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join('');
}

function b58decode(str) {
  if (typeof str !== 'string' || !str) throw new Error('base58: empty input');
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const v = MAP.get(str[i]);
    if (v === undefined) throw new Error('base58: invalid character');
    let carry = v;
    for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 0xff; carry >>= 8; }
    while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes.reverse()]);
}

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const isAddress = (s) => typeof s === 'string' && ADDRESS_RE.test(s) && (() => { try { return b58decode(s).length === 32; } catch { return false; } })();

// compact-u16 (Solana "shortvec")
function readShortVec(buf, off) {
  let len = 0, size = 0;
  for (;;) {
    if (off + size >= buf.length) throw new Error('tx: truncated length prefix');
    const b = buf[off + size];
    len |= (b & 0x7f) << (size * 7);
    size++;
    if ((b & 0x80) === 0) break;
    if (size > 3) throw new Error('tx: bad length prefix');
  }
  return { len, size };
}

/** Parses the parts of a wire transaction the signer needs. Works for legacy and v0 messages. */
function parseWire(buf) {
  const sigs = readShortVec(buf, 0);
  const sigStart = sigs.size;
  const msgStart = sigStart + sigs.len * 64;
  if (msgStart > buf.length) throw new Error('tx: truncated signatures');
  let p = msgStart;
  const versioned = (buf[p] & 0x80) !== 0;
  if (versioned) { if ((buf[p] & 0x7f) !== 0) throw new Error(`tx: unsupported message version ${buf[p] & 0x7f}`); p++; }
  const numRequired = buf[p];
  p += 3; // header: numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned
  const keys = readShortVec(buf, p);
  p += keys.size;
  if (p + keys.len * 32 > buf.length) throw new Error('tx: truncated account keys');
  const signers = [];
  for (let i = 0; i < Math.min(numRequired, keys.len); i++) signers.push(b58encode(buf.subarray(p + i * 32, p + (i + 1) * 32)));
  if (sigs.len !== numRequired) throw new Error(`tx: ${sigs.len} signature slots for ${numRequired} required signers`);
  return { sigStart, msgStart, numRequired, signers, versioned, message: buf.subarray(msgStart) };
}

/** Accepts the base58 64-byte secret that Phantom/Axiom export. (JSON byte arrays are refused: they contain spaces/commas the key store rejects.) */
function parseSecret(secret) {
  const s = String(secret || '').trim();
  const bytes = b58decode(s);
  if (bytes.length !== 64) throw new Error(`wallet secret decodes to ${bytes.length} bytes, expected 64 (base58 private key)`);
  return bytes;
}

function loadWallet(secret) {
  const bytes = parseSecret(secret);
  const seed = bytes.subarray(0, 32), pub = bytes.subarray(32);
  // PKCS#8 wrapper for a raw ed25519 seed (RFC 8410).
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
  const derivedPub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (!Buffer.from(pub).equals(derivedPub)) throw new Error('wallet secret is inconsistent: its public half does not match its private half');
  const address = b58encode(derivedPub);
  bytes.fill(0);
  return Object.freeze({
    address,
    /** Signs a base64 wire transaction (as returned by Jupiter /order with taker) and returns the signed base64. */
    signBase64(txBase64) {
      const buf = Buffer.from(String(txBase64 || ''), 'base64');
      const w = parseWire(buf);
      const idx = w.signers.indexOf(address);
      if (idx < 0) throw new Error('tx: this wallet is not a required signer of the transaction');
      const sig = crypto.sign(null, w.message, privateKey);
      const out = Buffer.from(buf);
      sig.copy(out, w.sigStart + idx * 64);
      return out.toString('base64');
    },
  });
}

/** Verifies the signature in slot `idx` (tests and the adapter self-check). */
function verifySlot(txBase64, address) {
  const buf = Buffer.from(txBase64, 'base64');
  const w = parseWire(buf);
  const idx = w.signers.indexOf(address);
  if (idx < 0) return false;
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(b58decode(address))]);
  return crypto.verify(null, w.message, crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), buf.subarray(w.sigStart + idx * 64, w.sigStart + idx * 64 + 64));
}

module.exports = { b58encode, b58decode, isAddress, parseWire, parseSecret, loadWallet, verifySlot };
