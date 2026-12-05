'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ReleaseUpdater, describeRelease, markStartHidden, takeStartHidden, RELEASES_URL, START_HIDDEN_FILE } = require('../../src/release-update.mts');
const { tmpDir } = require('../helpers/tmp');

function fakeClient({ version = '1.0.0', result = null, fail = null } = {}) {
  const client = {
    autoDownload: null,
    autoInstallOnAppQuit: null,
    currentVersion: { version },
    checks: 0,
    installs: [],
    async checkForUpdates() {
      client.checks += 1;
      if (fail) throw fail;
      return typeof result === 'function' ? result() : result;
    },
    quitAndInstall(isSilent, isForceRunAfter) { client.installs.push([isSilent, isForceRunAfter]); },
  };
  return client;
}

function updater(client, platform = 'win32') {
  const opened = [];
  const u = new ReleaseUpdater({ client, installsInPlace: platform === 'win32', openUrl: (url) => opened.push(url) });
  return { u, opened };
}

const available = (version, downloadPromise = Promise.resolve(['file'])) => ({ isUpdateAvailable: true, updateInfo: { version, files: [] }, downloadPromise });

test('an in-place updater downloads and installs; one that cannot does neither', () => {
  const win = fakeClient();
  assert.equal(updater(win, 'win32').u.installsInPlace, true);
  assert.equal(win.autoDownload, true);
  assert.equal(win.autoInstallOnAppQuit, true);
  const mac = fakeClient();
  assert.equal(updater(mac, 'darwin').u.installsInPlace, false);
  assert.equal(mac.autoDownload, false);
  assert.equal(mac.autoInstallOnAppQuit, false);
});

test('before any check the status is unknown and nothing is pending', () => {
  const { u } = updater(fakeClient());
  assert.deepEqual(u.current(), { state: 'unknown' });
  assert.equal(u.pending(), null);
  assert.equal(u.status(true).state, 'unknown');
});

test('no update when the feed has nothing newer', async () => {
  const { u } = updater(fakeClient({ version: '1.2.0', result: { isUpdateAvailable: false, updateInfo: { version: '1.2.0', files: [] } } }));
  assert.deepEqual(await u.check(), { state: 'current', version: '1.2.0' });
  assert.equal(u.pending(), null);
  assert.deepEqual(u.status(true), { state: 'current', message: 'Notes 1.2.0 is the latest version.', failed: false, apply: 'restart' });
});

test('a null check result (no feed configured) counts as current', async () => {
  const { u } = updater(fakeClient({ version: '1.0.0', result: null }));
  assert.equal((await u.check()).state, 'current');
});

test('on Windows a newer release downloads, then is ready and installs silently with a restart', async () => {
  const client = fakeClient({ version: '1.0.0', result: available('1.1.0') });
  const { u, opened } = updater(client);
  assert.deepEqual(await u.check(), { state: 'ready', running: '1.0.0', target: '1.1.0' });
  assert.equal(u.pending(), '1.1.0');
  const status = u.status(true);
  assert.equal(status.state, 'behind');
  assert.equal(status.apply, 'restart');
  assert.match(status.message, /1\.1\.0 is ready to install\. It restarts on its own while hidden\./);
  assert.match(u.status(false).message, /Restart when you are ready\./);
  assert.deepEqual(u.apply(), { ok: true, error: null });
  assert.deepEqual(client.installs, [[true, true]]);
  assert.deepEqual(opened, []);
});

test('while a download runs the status says so, nothing is pending, and a second check does not start another', async () => {
  let finish;
  const download = new Promise((r) => { finish = r; });
  const client = fakeClient({ result: available('2.0.0', download) });
  const { u } = updater(client);
  const first = u.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(u.current().state, 'downloading');
  assert.equal(u.pending(), null);
  assert.equal(u.status(true).state, 'current');
  assert.match(u.status(true).message, /2\.0\.0 is downloading/);
  assert.equal((await u.check()).state, 'downloading');
  assert.equal(client.checks, 1);
  finish(['file']);
  assert.equal((await first).state, 'ready');
  assert.equal((await u.check()).state, 'ready');
  assert.equal(client.checks, 1);
});

test('a failed download is an error, and apply then refuses', async () => {
  const client = fakeClient({ result: available('1.5.0', Promise.reject(new Error('network down'))) });
  const { u } = updater(client);
  const check = await u.check();
  assert.equal(check.state, 'error');
  assert.match(check.error, /download of 1\.5\.0 failed: network down/);
  assert.equal(u.pending(), null);
  const res = u.apply();
  assert.equal(res.ok, false);
  assert.match(res.error, /network down/);
  assert.deepEqual(client.installs, []);
});

test('an update with no download on Windows is an error, not a silent pass', async () => {
  const { u } = updater(fakeClient({ result: available('1.5.0', null) }));
  const check = await u.check();
  assert.equal(check.state, 'error');
  assert.match(check.error, /did not start/);
});

test('a check that throws is reported in words and can be retried', async () => {
  const client = fakeClient({ fail: new Error('HttpError: 404') });
  const { u } = updater(client);
  assert.deepEqual(await u.check(), { state: 'error', error: 'HttpError: 404' });
  assert.equal(u.status(true).state, 'error');
  assert.equal(u.status(true).message, 'Could not check for updates: HttpError: 404');
  await u.check();
  assert.equal(client.checks, 2);
});

test('a thrown non-Error is still turned into text', async () => {
  const { u } = updater(fakeClient({ fail: 'offline' }));
  assert.deepEqual(await u.check(), { state: 'error', error: 'offline' });
});

test('on the Mac a newer release is offered as a download from the releases page', async () => {
  const client = fakeClient({ version: '1.0.0', result: available('1.1.0', null) });
  const { u, opened } = updater(client, 'darwin');
  assert.deepEqual(await u.check(), { state: 'available', running: '1.0.0', target: '1.1.0' });
  assert.equal(u.pending(), '1.1.0');
  const status = u.status(true);
  assert.equal(status.state, 'behind');
  assert.equal(status.apply, 'download');
  assert.match(status.message, /Notes 1\.1\.0 is out \(you have 1\.0\.0\)/);
  assert.deepEqual(u.apply(), { ok: true, error: null });
  assert.deepEqual(opened, [RELEASES_URL]);
  assert.deepEqual(client.installs, []);
});

test('on the Mac each check asks the feed again, so a newer release replaces an older offer', async () => {
  let version = '1.1.0';
  const client = fakeClient({ result: () => available(version, null) });
  const { u } = updater(client, 'darwin');
  await u.check();
  version = '1.2.0';
  assert.equal((await u.check()).target, '1.2.0');
  assert.equal(client.checks, 2);
});

test('apply with nothing to install refuses with the current state in words', async () => {
  const client = fakeClient({ version: '3.0.0', result: { isUpdateAvailable: false, updateInfo: { version: '3.0.0', files: [] } } });
  const { u } = updater(client);
  assert.deepEqual(u.apply(), { ok: false, error: 'Notes has not checked for updates yet.' });
  await u.check();
  assert.deepEqual(u.apply(), { ok: false, error: 'Notes 3.0.0 is the latest version.' });
  assert.deepEqual(client.installs, []);
});

test('the releases page is the public repository', () => {
  assert.equal(RELEASES_URL, 'https://github.com/celestinryf/notes-desktop/releases/latest');
});

test('describeRelease covers every state', () => {
  assert.equal(describeRelease({ state: 'unknown' }, true), 'Notes has not checked for updates yet.');
  assert.equal(describeRelease({ state: 'current', version: '1.0.0' }, true), 'Notes 1.0.0 is the latest version.');
  assert.equal(describeRelease({ state: 'downloading', running: '1.0.0', target: '1.1.0' }, true), 'Notes 1.1.0 is downloading.');
  assert.equal(describeRelease({ state: 'error', error: 'x' }, true), 'Could not check for updates: x');
});

test('a hidden update restart starts the next launch hidden, once', () => {
  const dir = tmpDir('notes-release-hidden-');
  assert.equal(takeStartHidden(dir), false);
  markStartHidden(dir);
  assert.ok(fs.existsSync(path.join(dir, START_HIDDEN_FILE)));
  assert.equal(takeStartHidden(dir), true);
  assert.equal(takeStartHidden(dir), false);
});

test('a missing data folder means not hidden, not a crash', () => {
  assert.equal(takeStartHidden(path.join(tmpDir('notes-release-gone-'), 'nope')), false);
});
