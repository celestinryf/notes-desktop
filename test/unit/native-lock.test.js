'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { nativeHoldsLibrary, startUnlessNativeHolds, NATIVE_LOCK_FILE, NATIVE_HOLDS_MESSAGE } = require('../../src/native-lock.mts');
const { Store } = require('../../src/store.mts');
const { tmpDir } = require('../helpers/tmp');

const withLock = (text) => {
  const dir = tmpDir('notes-native-lock-');
  if (text !== null) fs.writeFileSync(path.join(dir, NATIVE_LOCK_FILE), text);
  return dir;
};
const failingProbe = (code) => () => { throw Object.assign(new Error(code), { code }); };

test('the native lock blocks only while it names a live process other than this one', async () => {
  assert.equal(nativeHoldsLibrary(withLock(null)), false, 'no file');
  assert.equal(nativeHoldsLibrary(withLock('')), false, 'an empty file');
  assert.equal(nativeHoldsLibrary(withLock('{"pid":')), false, 'damaged JSON');
  assert.equal(nativeHoldsLibrary(withLock('[]')), false, 'not an object');
  assert.equal(nativeHoldsLibrary(withLock('{}')), false, 'no pid');
  assert.equal(nativeHoldsLibrary(withLock('{"pid":"12"}')), false, 'a pid that is not a number');
  assert.equal(nativeHoldsLibrary(withLock('{"pid":-4}')), false, 'a pid that cannot be a process');
  assert.equal(nativeHoldsLibrary(withLock(JSON.stringify({ pid: process.pid }))), false, 'this process itself');
  assert.equal(nativeHoldsLibrary(withLock(JSON.stringify({ pid: process.ppid }))), true, 'the parent, which is alive');

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try { assert.equal(nativeHoldsLibrary(withLock(JSON.stringify({ pid: child.pid }))), true, 'a running child'); }
  finally { child.kill(); }
  await new Promise((r) => child.once('exit', r));
  assert.equal(nativeHoldsLibrary(withLock(JSON.stringify({ pid: child.pid }))), false, 'a child that has exited');
});

test('a process the probe may not signal counts as alive, any other probe failure as gone', () => {
  const dir = withLock('{"pid":4242}');
  assert.equal(nativeHoldsLibrary(dir, { probe: failingProbe('EPERM') }), true);
  assert.equal(nativeHoldsLibrary(dir, { probe: failingProbe('ESRCH') }), false);
  assert.equal(nativeHoldsLibrary(dir, { probe: () => true }), true);
});

test('a lock file that cannot be read because another process locks it counts as held', () => {
  const dir = withLock('{"pid":4242}');
  const reading = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(nativeHoldsLibrary(dir, { read: reading('EBUSY') }), true, 'Windows reports a locked range as EBUSY');
  assert.equal(nativeHoldsLibrary(dir, { read: reading('EACCES') }), false, 'a file Notes may not read names no process');
  assert.equal(nativeHoldsLibrary(dir, { read: reading('ENOENT') }), false);
});

test('start-up stops before the store writes while the native app holds the library, and starts as usual otherwise', (t) => {
  const write = t.mock.method(Store.prototype, 'save', () => {});
  const run = (dir) => {
    const refused = [];
    startUnlessNativeHolds(dir, {
      start: () => { const store = new Store(dir).load(); store.create({ title: 'Plan', body: 'plan' }); },
      refuse: (message) => refused.push(message),
    });
    return refused;
  };
  assert.deepEqual(run(withLock(JSON.stringify({ pid: process.ppid }))), [NATIVE_HOLDS_MESSAGE]);
  assert.equal(write.mock.callCount(), 0, 'nothing was written');
  assert.deepEqual(run(withLock(null)), []);
  assert.ok(write.mock.callCount() > 0, 'the store writes when the native app is not running');
  assert.equal(NATIVE_HOLDS_MESSAGE, 'The new Notes app is open on these notes. Quit it first, then start Notes again.');
});

test('on Windows, a lock file that another process holds with a byte-range lock counts as held', { skip: process.platform !== 'win32' && 'byte-range locks only stop readers on Windows' }, async () => {
  const dir = withLock(JSON.stringify({ pid: 4242 }));
  const file = path.join(dir, NATIVE_LOCK_FILE);
  const ready = path.join(dir, 'locked.txt');
  const quoted = (p) => "'" + p.replace(/'/g, "''") + "'";
  const script = '$f = [IO.File]::Open(' + quoted(file) + ", 'Open', 'ReadWrite', 'ReadWrite'); $f.Lock(0, 1); Set-Content -Path " + quoted(ready) + ' -Value ok; Start-Sleep -Seconds 60';
  const holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  try {
    for (let i = 0; i < 300 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(ready), 'the holder took the lock');
    assert.equal(nativeHoldsLibrary(dir), true, 'the pid is not alive, but the lock is');
  } finally {
    holder.kill();
  }
});
