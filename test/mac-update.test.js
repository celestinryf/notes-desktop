'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { MacZipInstaller, sha512Of, bundleVersion, SWAP_SCRIPT_TEXT, QUARANTINE } = require('../src/mac-update.mts');
const { tmpDir } = require('./helpers/tmp');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require('../package.json').version;
const ARCH = process.arch;
const ZIP_NAME = 'Notes-' + VERSION + '-mac-' + ARCH + '.zip';
const ZIP = path.join(ROOT, 'release', ZIP_NAME);
const onMac = process.platform === 'darwin' || 'runs on the Mac release job';

const hasQuarantine = (p) => { try { execFileSync('xattr', ['-p', QUARANTINE, p], { stdio: 'pipe' }); return true; } catch (_) { return false; } };

let server;
let base;

test.before(async () => {
  if (process.platform !== 'darwin') return;
  server = http.createServer((req, res) => {
    if (req.url !== '/v' + VERSION + '/' + ZIP_NAME) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-length': fs.statSync(ZIP).size });
    fs.createReadStream(ZIP).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => { if (server) server.close(); });

test('a real update download is unpacked into a working, signed app with no quarantine', { skip: onMac !== true && onMac }, async () => {
  const root = tmpDir('notes-macupdate-real-');
  const installer = new MacZipInstaller({
    execPath: path.join(root, 'Applications', 'Notes.app', 'Contents', 'MacOS', 'Notes'),
    arch: ARCH, workDir: path.join(root, 'work'), pid: process.pid, quit: () => {},
    assetUrl: (version, file) => base + '/v' + version + '/' + file,
  });
  const info = { version: VERSION, files: [{ url: ZIP_NAME, sha512: await sha512Of(ZIP), size: fs.statSync(ZIP).size }] };
  const staged = await installer.prepare(info);
  assert.equal(bundleVersion(staged), VERSION);
  assert.equal(hasQuarantine(staged), false, 'the staged app carries no quarantine flag');
  execFileSync('codesign', ['--verify', '--deep', '--strict', staged], { stdio: 'pipe' });
  assert.ok(fs.lstatSync(path.join(staged, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework')).isSymbolicLink(), 'framework symlinks survive');
});

test('the swap script replaces a real installed app and reopens it', { skip: onMac !== true && onMac }, () => {
  const root = tmpDir('notes-swap-real-');
  const apps = path.join(root, 'Applications');
  const app = path.join(apps, 'Notes.app');
  const staged = path.join(root, 'staged', 'Notes.app');
  const built = path.join(ROOT, 'release', ARCH === 'arm64' ? 'mac-arm64' : 'mac', 'Notes.app');
  fs.mkdirSync(apps, { recursive: true });
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  execFileSync('ditto', [built, app]);
  execFileSync('ditto', [built, staged]);
  fs.writeFileSync(path.join(staged, 'Contents', 'marker'), 'new');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/bash\necho "$1" > "' + path.join(root, 'opened') + '"\n', { mode: 0o755 });
  const script = path.join(root, 'swap.sh');
  fs.writeFileSync(script, SWAP_SCRIPT_TEXT, { mode: 0o755 });
  execFileSync('/bin/bash', [script, '999999', staged, app], { env: Object.assign({}, process.env, { PATH: bin + ':' + process.env.PATH }) });
  assert.equal(fs.readFileSync(path.join(app, 'Contents', 'marker'), 'utf8'), 'new');
  assert.equal(fs.existsSync(app + '.replaced'), false);
  assert.equal(fs.readFileSync(path.join(root, 'opened'), 'utf8').trim(), app);
});
