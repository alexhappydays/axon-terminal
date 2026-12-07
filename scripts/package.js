// Packages AXIOM Terminal for Windows x64 into build/ (never dist/ or release/, which hold the
// user's existing builds), as an asar archive with an embedded integrity hash, then flips the
// Electron fuses (scripts/fuses.js) and verifies them.
//
//   npm run package            (node scripts/package.js)
//
// The packaged app is unsigned and has no installer (see the integration report).
'use strict';
const path = require('path');
const fs = require('fs');
const fuses = require('./fuses');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'build');
const APP_NAME = 'AXIOM Terminal';

// Paths are matched relative to the project root, with forward slashes and a leading '/'.
const IGNORE = Object.freeze([
  /^\/(dist|release|build)(\/|$)/,      // earlier and current build outputs
  /^\/(test|scripts|scratch)(\/|$)/,    // tests, harnesses, fixtures, build tooling
  /^\/\.(git|claude|vscode)(\/|$)/,
  /^\/[^/]+\.md$/i,
  /\.log$/i,
  /(^|\/)\.DS_Store$/,
]);

function assertOutDir(dir) {
  const rel = path.relative(ROOT, path.resolve(dir));
  if (rel.split(path.sep)[0] !== 'build') throw new Error(`refusing to package into ${dir}: output must be under build/ (dist/ and release/ are never overwritten)`);
  return dir;
}

async function main() {
  assertOutDir(OUT_DIR);
  const { packager } = await import('@electron/packager');   // ESM-only package
  const electronVersion = require('electron/package.json').version;
  const pkg = require(path.join(ROOT, 'package.json'));
  console.log(`[package] Electron ${electronVersion}, ${APP_NAME} ${pkg.version} -> ${OUT_DIR}`);
  const paths = await packager({
    dir: ROOT,
    out: OUT_DIR,
    name: APP_NAME,
    executableName: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    asar: true,
    prune: true,
    overwrite: true,               // only inside build/ (checked above)
    ignore: [...IGNORE],
    appVersion: pkg.version,
    win32metadata: { ProductName: APP_NAME, FileDescription: APP_NAME, CompanyName: APP_NAME, InternalName: 'axon-terminal', OriginalFilename: `${APP_NAME}.exe` },
    quiet: false,
  });
  for (const p of paths) {
    assertOutDir(p);
    const exe = path.join(p, `${APP_NAME}.exe`);
    const asar = path.join(p, 'resources', 'app.asar');
    if (!fs.existsSync(asar)) throw new Error(`no app.asar in ${p}`);
    if (fs.existsSync(path.join(p, 'resources', 'app'))) throw new Error('an unpacked resources/app folder exists; OnlyLoadAppFromAsar would be bypassed');
    const v = await fuses.apply(exe);
    for (const r of v.rows) console.log(`[package] fuse ${r.fuse.padEnd(40)} ${r.got}`);
    console.log(`[package] ${exe} (${(fs.statSync(asar).size / 1048576).toFixed(1)} MB app.asar)`);
  }
}

module.exports = { OUT_DIR, IGNORE, FUSES: fuses.FUSES, assertOutDir };

if (require.main === module) main().catch((e) => { console.error(`[package] FAILED: ${e && e.stack || e}`); process.exit(1); });
