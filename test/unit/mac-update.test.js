'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MacZipInstaller, macReleaseClient, releaseAssetUrl, zipFor, bundleOf, replaceBlockedBy, bundleVersion, sha512Of, SWAP_SCRIPT_TEXT, QUARANTINE } = require('../../src/mac-update.mts');
const { tmpDir } = require('../helpers/tmp');

const EXEC = '/Applications/Notes.app/Contents/MacOS/Notes';
const plist = (version) => '<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>Notes</string><key>CFBundleShortVersionString</key>\n\t<string>' + version + '</string></dict></plist>';
const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest('base64');

function streamOf(buf, chunk = 7) {
  let at = 0;
  return new ReadableStream({ pull(c) { if (at >= buf.length) { c.close(); return; } c.enqueue(new Uint8Array(buf.subarray(at, at + chunk))); at += chunk; } });
}

function setup({ zipBytes = Buffer.from('pretend zip bytes'), stagedVersion = '1.1.0', status = 200, size, sha, arch = 'arm64' } = {}) {
  const workDir = path.join(tmpDir('notes-macupdate-'), 'mac-update');
  const calls = { fetched: [], ran: [], launched: [], quit: 0 };
  const installer = new MacZipInstaller({
    execPath: EXEC, arch, workDir, pid: 4242,
    quit: () => { calls.quit += 1; },
    fetch: async (url) => { calls.fetched.push(url); return { ok: status === 200, status, body: status === 200 ? streamOf(zipBytes) : null }; },
    run: async (file, args) => {
      calls.ran.push([file, ...args]);
      if (file === 'ditto') {
        const app = path.join(args[3], 'Notes.app', 'Contents');
        fs.mkdirSync(app, { recursive: true });
        if (stagedVersion) fs.writeFileSync(path.join(app, 'Info.plist'), plist(stagedVersion));
      }
    },
    launch: (script, args) => calls.launched.push([script, ...args]),
  });
  const file = { url: 'Notes-1.1.0-mac-arm64.zip', sha512: sha || sha512(zipBytes), size: size === undefined ? zipBytes.length : size };
  const info = { version: '1.1.0', files: [{ url: 'Notes-1.1.0-mac-x64.zip', sha512: 'x', size: 1 }, { url: 'Notes-1.1.0-mac-arm64.dmg', sha512: 'y', size: 1 }, file] };
  return { installer, calls, workDir, info };
}

test('zipFor picks the zip for this Mac, not the dmg or the other chip', () => {
  const files = [{ url: 'Notes-2.0.0-mac-x64.zip' }, { url: 'Notes-2.0.0-mac-arm64.dmg' }, { url: 'Notes-2.0.0-mac-arm64.zip' }];
  assert.equal(zipFor(files, 'arm64').url, 'Notes-2.0.0-mac-arm64.zip');
  assert.equal(zipFor(files, 'x64').url, 'Notes-2.0.0-mac-x64.zip');
  assert.equal(zipFor(files, 'ppc'), null);
  assert.equal(zipFor([], 'arm64'), null);
});

test('releaseAssetUrl points at the tagged release download', () => {
  assert.equal(releaseAssetUrl('1.2.3', 'Notes-1.2.3-mac-arm64.zip'), 'https://github.com/celestinryf/notes-desktop/releases/download/v1.2.3/Notes-1.2.3-mac-arm64.zip');
  assert.equal(releaseAssetUrl('1.0.0', 'a b.zip'), 'https://github.com/celestinryf/notes-desktop/releases/download/v1.0.0/a%20b.zip');
});

test('bundleOf finds the .app around the executable and nothing else', () => {
  assert.equal(bundleOf(EXEC), path.resolve('/Applications/Notes.app'));
  assert.equal(bundleOf('/usr/local/bin/electron'), null);
  assert.equal(bundleOf('/Applications/Notes.app/Contents/Resources/Notes'), null);
});

test('replaceBlockedBy refuses the disk image, a translocated copy and a folder Notes cannot write', () => {
  const ok = () => {};
  assert.match(replaceBlockedBy('/Volumes/Notes 1.0.0/Notes.app', ok), /disk image/);
  assert.match(replaceBlockedBy('/private/var/folders/x/AppTranslocation/ABC/d/Notes.app', ok), /temporary copy/);
  assert.match(replaceBlockedBy('/Applications/Notes.app', () => { throw new Error('EACCES'); }), /cannot write to/);
  const denyParent = (p) => { if (p === path.dirname('/Applications/Notes.app')) throw new Error('EACCES'); };
  assert.match(replaceBlockedBy('/Applications/Notes.app', denyParent), /cannot write to/);
  assert.equal(replaceBlockedBy('/Applications/Notes.app', ok), null);
});

test('bundleVersion reads CFBundleShortVersionString, and null when the plist is missing or has none', () => {
  const dir = tmpDir('notes-plist-');
  assert.equal(bundleVersion(dir), null);
  fs.mkdirSync(path.join(dir, 'Contents'));
  fs.writeFileSync(path.join(dir, 'Contents', 'Info.plist'), '<plist><dict></dict></plist>');
  assert.equal(bundleVersion(dir), null);
  fs.writeFileSync(path.join(dir, 'Contents', 'Info.plist'), plist('3.4.5'));
  assert.equal(bundleVersion(dir), '3.4.5');
});

test('sha512Of is the base64 SHA-512 electron-builder writes into the feed', async () => {
  const file = path.join(tmpDir('notes-sha-'), 'f');
  fs.writeFileSync(file, 'abc');
  assert.equal(await sha512Of(file), sha512(Buffer.from('abc')));
});

test('blockedBy says so when Notes is not inside an app bundle', () => {
  const installer = new MacZipInstaller({ execPath: '/usr/local/bin/electron', arch: 'arm64', workDir: tmpDir('x-'), pid: 1, quit: () => {} });
  assert.equal(installer.bundle, null);
  assert.match(installer.blockedBy(), /not running from an app bundle/);
});

test('prepare downloads this chip\'s zip, checks it, unpacks it with ditto, clears quarantine and stages the app', async () => {
  const { installer, calls, workDir, info } = setup();
  const staged = await installer.prepare(info);
  assert.equal(staged, path.join(workDir, 'staged', 'Notes.app'));
  assert.deepEqual(calls.fetched, ['https://github.com/celestinryf/notes-desktop/releases/download/v1.1.0/Notes-1.1.0-mac-arm64.zip']);
  assert.deepEqual(calls.ran[0], ['ditto', '-x', '-k', path.join(workDir, 'Notes-1.1.0-mac-arm64.zip'), path.join(workDir, 'staged')]);
  assert.deepEqual(calls.ran[1], ['xattr', '-dr', QUARANTINE, staged]);
  assert.equal(fs.existsSync(path.join(workDir, 'Notes-1.1.0-mac-arm64.zip')), false, 'the zip is removed once unpacked');
});

test('prepare clears what an earlier attempt left behind', async () => {
  const { installer, workDir, info } = setup();
  fs.mkdirSync(path.join(workDir, 'staged', 'Old.app'), { recursive: true });
  await installer.prepare(info);
  assert.equal(fs.existsSync(path.join(workDir, 'staged', 'Old.app')), false);
});

test('prepare refuses a release without a zip for this chip', async () => {
  const { installer, calls, info } = setup({ arch: 'riscv' });
  await assert.rejects(installer.prepare(info), /no Mac zip for riscv/);
  assert.deepEqual(calls.fetched, []);
});

test('prepare refuses a failed download', async () => {
  const { installer, info } = setup({ status: 404 });
  await assert.rejects(installer.prepare(info), /failed \(HTTP 404\)/);
});

test('prepare refuses a short download', async () => {
  const { installer, info, calls } = setup({ size: 999 });
  await assert.rejects(installer.prepare(info), /incomplete/);
  assert.deepEqual(calls.ran, []);
});

test('prepare refuses a download whose checksum does not match, before unpacking anything', async () => {
  const { installer, info, calls } = setup({ sha: 'not-the-hash' });
  await assert.rejects(installer.prepare(info), /does not match its checksum/);
  assert.deepEqual(calls.ran, []);
});

test('a feed entry without a size is checked by checksum alone', async () => {
  const { installer, info } = setup();
  delete info.files[2].size;
  await installer.prepare(info);
});

test('prepare refuses an unpacked app of another version, or one with no version', async () => {
  const wrong = setup({ stagedVersion: '1.0.9' });
  await assert.rejects(wrong.installer.prepare(wrong.info), /version 1\.0\.9, not 1\.1\.0/);
  const none = setup({ stagedVersion: null });
  await assert.rejects(none.installer.prepare(none.info), /version unknown, not 1\.1\.0/);
});

test('a failed ditto fails the update; a failed quarantine clean-up does not', async () => {
  const workDir = path.join(tmpDir('notes-macupdate-'), 'w');
  const zip = Buffer.from('z');
  const make = (failOn) => new MacZipInstaller({
    execPath: EXEC, arch: 'arm64', workDir, pid: 1, quit: () => {},
    fetch: async () => ({ ok: true, status: 200, body: streamOf(zip) }),
    run: async (file, args) => {
      if (file === failOn) throw new Error(file + ' failed: boom');
      if (file === 'ditto') { const c = path.join(args[3], 'Notes.app', 'Contents'); fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, 'Info.plist'), plist('1.1.0')); }
    },
  });
  const info = { version: '1.1.0', files: [{ url: 'Notes-1.1.0-mac-arm64.zip', sha512: sha512(zip), size: 1 }] };
  await assert.rejects(make('ditto').prepare(info), /ditto failed: boom/);
  assert.ok(await make('xattr').prepare(info));
});

test('install writes the swap script, starts it with the pid, the staged app and the bundle, then quits', async () => {
  const { installer, calls, workDir, info } = setup();
  const staged = await installer.prepare(info);
  installer.install();
  const script = path.join(workDir, 'swap.sh');
  assert.deepEqual(calls.launched, [[script, '4242', staged, path.resolve('/Applications/Notes.app')]]);
  assert.equal(fs.readFileSync(script, 'utf8'), SWAP_SCRIPT_TEXT);
  assert.equal(calls.quit, 1);
});

test('install with nothing staged throws and does not quit', async () => {
  const { installer, calls, info } = setup({ sha: 'bad' });
  assert.throws(() => installer.install(), /no update is ready/);
  await assert.rejects(installer.prepare(info));
  assert.throws(() => installer.install(), /no update is ready/);
  assert.equal(calls.quit, 0);
});

test('the swap script waits for Notes, keeps the old app until the new one is in place, puts it back on failure, and reopens Notes', () => {
  const lines = SWAP_SCRIPT_TEXT.split('\n');
  assert.equal(lines[0], '#!/bin/bash');
  assert.ok(lines.some((l) => l.includes('kill -0 "$pid"')));
  assert.ok(lines.some((l) => l.includes('mv "$app" "$old"')));
  assert.ok(lines.some((l) => l.includes('else mv "$old" "$app"')));
  assert.equal(lines[lines.length - 2], 'open "$app"');
});

test('macReleaseClient checks with electron-updater but downloads and installs with the zip installer', async () => {
  const inner = { autoDownload: true, autoInstallOnAppQuit: true, currentVersion: { version: '1.0.0' }, result: null, async checkForUpdates() { return this.result; }, quitAndInstall() { throw new Error('the inner updater must not install'); } };
  const prepared = [];
  let installed = 0;
  const installer = { prepare: async (info) => { prepared.push(info.version); return '/staged/Notes.app'; }, install: () => { installed += 1; } };
  const client = macReleaseClient(inner, installer);
  assert.equal(inner.autoDownload, false);
  assert.equal(inner.autoInstallOnAppQuit, false);
  assert.equal(client.currentVersion.version, '1.0.0');
  assert.equal(await client.checkForUpdates(), null);
  inner.result = { isUpdateAvailable: false, updateInfo: { version: '1.0.0', files: [] } };
  assert.equal((await client.checkForUpdates()).isUpdateAvailable, false);
  assert.deepEqual(prepared, []);
  inner.result = { isUpdateAvailable: true, updateInfo: { version: '1.1.0', files: [] }, downloadPromise: null };
  const res = await client.checkForUpdates();
  assert.equal(await res.downloadPromise, '/staged/Notes.app');
  assert.deepEqual(prepared, ['1.1.0']);
  client.quitAndInstall(true, true);
  assert.equal(installed, 1);
});

test('the swap script really swaps an app and reopens it', { skip: process.platform === 'win32' && 'needs a real bash with kill and mv; runs on the Mac release job' }, () => {
  const root = tmpDir('notes-swap-');
  const app = path.join(root, 'Applications', 'Notes.app');
  const staged = path.join(root, 'staged', 'Notes.app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'v'), 'old');
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(staged, 'v'), 'new');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/bash\necho "$1" > "' + path.join(root, 'opened') + '"\n', { mode: 0o755 });
  const script = path.join(root, 'swap.sh');
  fs.writeFileSync(script, SWAP_SCRIPT_TEXT, { mode: 0o755 });
  require('child_process').execFileSync('/bin/bash', [script, '999999', staged, app], { env: Object.assign({}, process.env, { PATH: bin + ':' + process.env.PATH }) });
  assert.equal(fs.readFileSync(path.join(app, 'v'), 'utf8'), 'new');
  assert.equal(fs.existsSync(app + '.replaced'), false);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.readFileSync(path.join(root, 'opened'), 'utf8').trim(), app);
});
