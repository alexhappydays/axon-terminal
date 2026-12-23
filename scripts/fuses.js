// Electron fuses for the packaged AXIOM executable (audit SEC-1).
//
//   node scripts/fuses.js <path to AXIOM Terminal.exe>          flip the fuses, then verify them
//   node scripts/fuses.js <path to AXIOM Terminal.exe> --check  only read and verify
//
// RunAsNode off            ELECTRON_RUN_AS_NODE=1 can no longer turn the exe into a Node runtime
// NodeOptions env off      NODE_OPTIONS cannot inject code or flags
// Node CLI inspect off     --inspect / --inspect-brk are refused
// OnlyLoadAppFromAsar on   the app only loads from resources/app.asar (no app/ folder override)
// Asar integrity on        app.asar is checked against the hash packager embedded in the exe
// Cookie encryption on     cookies on disk are encrypted with the OS key store
'use strict';
const path = require('path');
const fs = require('fs');
const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options, FuseState } = require('@electron/fuses');

// Every fuse is set explicitly (strictlyRequireAllFuses), so an Electron upgrade that adds a fuse
// fails loudly here instead of shipping with an unreviewed default.
const FUSES = Object.freeze({
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  // The renderer is loaded from file:// with ES modules; keep Electron's default file:// privileges.
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: true,
  [FuseV1Options.WasmTrapHandlers]: true,
});

const name = (k) => FuseV1Options[k] || `fuse ${k}`;

// Reads the fuse wire and compares it with FUSES. Returns { ok, rows: [{ fuse, want, got }] }.
async function verify(exe) {
  const wire = await getCurrentFuseWire(exe);
  const rows = [];
  for (const [k, want] of Object.entries(FUSES)) {
    const raw = wire[k];
    const got = raw === FuseState.ENABLE ? true : raw === FuseState.DISABLE ? false
      : raw === undefined ? 'missing' : raw === FuseState.REMOVED ? 'removed' : raw === FuseState.INHERIT ? 'inherit' : `unknown(${raw})`;
    rows.push({ fuse: name(k), want, got });
  }
  return { ok: rows.every((r) => r.got === r.want), rows };
}

async function apply(exe) {
  if (!fs.existsSync(exe)) throw new Error(`executable not found: ${exe}`);
  await flipFuses(exe, { version: FuseVersion.V1, strictlyRequireAllFuses: true, resetAdHocDarwinSignature: process.platform === 'darwin', ...FUSES });
  const v = await verify(exe);
  if (!v.ok) throw new Error(`fuses did not take effect: ${JSON.stringify(v.rows.filter((r) => r.got !== r.want))}`);
  return v;
}

module.exports = { FUSES, apply, verify };

if (require.main === module) {
  const exe = process.argv[2] && path.resolve(process.argv[2]);
  const checkOnly = process.argv.includes('--check');
  if (!exe) { console.error('usage: node scripts/fuses.js <exe> [--check]'); process.exit(2); }
  (checkOnly ? verify(exe) : apply(exe)).then((v) => {
    for (const r of v.rows) console.log(`${r.got === r.want ? 'ok  ' : 'BAD '} ${r.fuse.padEnd(40)} ${String(r.got)}`);
    process.exit(v.ok ? 0 : 1);
  }, (e) => { console.error(`fuses: ${e.message}`); process.exit(1); });
}
