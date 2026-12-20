'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmp');
const { recycle, restoreFromBin, removeFromBin, binRecordOf, binReachable, macTrashDir, findInMacTrash } = require('../../src/recycle-bin.mts');
const { isRecycleBinPath } = require('../../src/shared/helpers.mts');
const { systemBinOf } = require('../../src/shared/primary-key.mts');

function macSetup() {
  const root = tmpDir('notes-mac-trash-');
  const home = path.join(root, 'home');
  const trash = path.join(home, '.Trash');
  const vault = path.join(home, 'Notes');
  fs.mkdirSync(trash, { recursive: true });
  fs.mkdirSync(vault, { recursive: true });
  const host = { platform: 'darwin', home, uid: 501 };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, home, trash, vault, host, cleanup };
}

function write(file, text, mtime) {
  fs.writeFileSync(file, text);
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

const moveInto = (dir, name) => async (p) => { fs.renameSync(p, path.join(dir, name || path.basename(p))); };

function asUserWithoutRootReads(fn) {
  if (process.geteuid?.() !== 0) return fn();
  process.seteuid(65534);
  try { return fn(); } finally { process.seteuid(0); }
}

test('systemBinOf: the Recycle Bin on Windows, the Trash on a Mac, none elsewhere', () => {
  assert.equal(systemBinOf('win32'), 'Recycle Bin');
  assert.equal(systemBinOf('Win32'), 'Recycle Bin');
  assert.equal(systemBinOf('darwin'), 'Trash');
  assert.equal(systemBinOf('MacIntel'), 'Trash');
  assert.equal(systemBinOf('linux'), null);
  assert.equal(systemBinOf('Linux x86_64'), null);
  assert.equal(systemBinOf(''), null);
});

test('isRecycleBinPath knows the Recycle Bin and the macOS Trash of the home and of other volumes', () => {
  assert.equal(isRecycleBinPath('C:\\$Recycle.Bin\\S-1-5\\$RAB12.md'), true);
  assert.equal(isRecycleBinPath('d:/$recycle.bin/S-1/$R1.md'), true);
  assert.equal(isRecycleBinPath('/Users/ana/.Trash/Plan.md'), true);
  assert.equal(isRecycleBinPath('/Volumes/Work/.Trashes/501/Plan 2.md'), true);
});

test('isRecycleBinPath is false for Notes\' own trash, a deeper path, a lookalike and nothing', () => {
  for (const p of ['/Users/ana/Notes/.trash/Plan.md', '/Users/ana/.Trash/folder/Plan.md', '/Users/ana/.Trashy/Plan.md', '/Volumes/Work/.Trashes/abc/Plan.md', 'C:\\Notes\\Plan.md', 'C:\\Notes\\$Recycle.Bin\\x.md', '', null, undefined]) {
    assert.equal(isRecycleBinPath(p), false, String(p));
  }
});

test('macTrashDir: the home Trash for files on the start-up disk, the volume\'s own Trash for others', () => {
  const host = { platform: 'darwin', home: '/Users/ana', uid: 501 };
  assert.equal(macTrashDir('/Users/ana/Notes/Plan.md', host), '/Users/ana/.Trash');
  assert.equal(macTrashDir('/Volumes/Work/Notes/Plan.md', host), '/Volumes/Work/.Trashes/501');
  assert.equal(macTrashDir('/Volumes/Work', host), '/Volumes/Work/.Trashes/501');
});

test('binRecordOf names the Windows $I record of a $R file, and nothing for a Mac Trash file', () => {
  assert.equal(binRecordOf(path.join('C:\\$Recycle.Bin\\S-1', '$RAB12.md')), path.join('C:\\$Recycle.Bin\\S-1', '$IAB12.md'));
  assert.equal(binRecordOf('/Users/ana/.Trash/Plan.md'), null);
  assert.equal(binRecordOf('/Users/ana/.Trash/$Plan.md'), null);
  assert.equal(binRecordOf('/Users/ana/.Trash/$Rent.md'), null, 'a Mac file named like a Windows bin file has no record');
  assert.equal(binRecordOf(path.join('C:\\Notes', '$Rent.md')), null, 'outside the Recycle Bin a $R name is just a name');
});

test('recycle on a Mac: the file goes to the Trash and Notes knows where it landed', async () => {
  const s = macSetup();
  try {
    const file = write(path.join(s.vault, 'Plan.md'), 'plan text', new Date('2026-12-01T10:00:00Z'));
    const result = await recycle(file, moveInto(s.trash), s.host);
    assert.deepEqual(result, { recycled: true, from: file, binPath: path.join(s.trash, 'Plan.md') });
    assert.equal(fs.existsSync(file), false);
  } finally { s.cleanup(); }
});

test('recycle on a Mac finds the file when the Trash renamed it, and not an older file of the same name', async () => {
  const s = macSetup();
  try {
    write(path.join(s.trash, 'Plan.md'), 'an older plan', new Date('2025-01-01T00:00:00Z'));
    const file = write(path.join(s.vault, 'Plan.md'), 'plan text', new Date('2026-12-01T10:00:00Z'));
    const result = await recycle(file, moveInto(s.trash, 'Plan 10.24.31 AM.md'), s.host);
    assert.equal(result.binPath, path.join(s.trash, 'Plan 10.24.31 AM.md'));
  } finally { s.cleanup(); }
});

test('recycle on a Mac reports the file as sent but not found when the Trash cannot be read', async () => {
  const s = macSetup();
  try {
    const file = write(path.join(s.vault, 'Plan.md'), 'plan text');
    const elsewhere = path.join(s.root, 'unreadable');
    fs.mkdirSync(elsewhere);
    const result = await recycle(file, moveInto(elsewhere), s.host);
    assert.deepEqual(result, { recycled: true, from: file, binPath: null });
  } finally { s.cleanup(); }
});

test('recycle on a Mac is not a recycle when the move fails, the file stays, or the file is gone already', async () => {
  const s = macSetup();
  try {
    const file = write(path.join(s.vault, 'Plan.md'), 'plan text');
    assert.deepEqual(await recycle(file, async () => { throw new Error('denied'); }, s.host), { recycled: false });
    assert.deepEqual(await recycle(file, async () => {}, s.host), { recycled: false });
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(await recycle(path.join(s.vault, 'missing.md'), moveInto(s.trash), s.host), { recycled: false });
  } finally { s.cleanup(); }
});

test('recycle on Linux never moves the file', async () => {
  const s = macSetup();
  try {
    const file = write(path.join(s.vault, 'Plan.md'), 'plan text');
    let called = 0;
    assert.deepEqual(await recycle(file, async () => { called++; }, { ...s.host, platform: 'linux' }), { recycled: false });
    assert.equal(called, 0);
  } finally { s.cleanup(); }
});

test('findInMacTrash matches name, extension, size and modified time, and takes the newest match', () => {
  const s = macSetup();
  try {
    const when = new Date('2026-12-01T10:00:00Z');
    const original = path.join(s.vault, 'Plan.md');
    write(original, 'plan text', when);
    const before = fs.statSync(original);
    write(path.join(s.trash, 'Plan.txt'), 'plan text', when);
    write(path.join(s.trash, 'Planner.md'), 'plan text', when);
    write(path.join(s.trash, 'Plan copy.md'), 'other size text', when);
    write(path.join(s.trash, 'Plan 2.md'), 'plan text', new Date('2026-11-01T10:00:00Z'));
    fs.mkdirSync(path.join(s.trash, 'Plan 3.md'));
    assert.equal(findInMacTrash(s.trash, original, before), null);
    write(path.join(s.trash, 'Plan 4.md'), 'plan text', when);
    assert.equal(findInMacTrash(s.trash, original, before), path.join(s.trash, 'Plan 4.md'));
    assert.equal(findInMacTrash(path.join(s.root, 'no-such-trash'), original, before), null);
  } finally { s.cleanup(); }
});

test('restoreFromBin and removeFromBin work on a Mac Trash file, which has no $I record', () => {
  const s = macSetup();
  try {
    const inTrash = write(path.join(s.trash, 'Plan.md'), 'plan text');
    const back = path.join(s.vault, 'sub', 'Plan.md');
    restoreFromBin(inTrash, back);
    assert.equal(fs.readFileSync(back, 'utf8'), 'plan text');
    assert.equal(fs.existsSync(inTrash), false);
    const again = write(path.join(s.trash, 'Plan 2.md'), 'x');
    const neighbour = write(path.join(s.trash, '$I Plan.md'), 'not ours');
    removeFromBin(again);
    assert.equal(fs.existsSync(again), false);
    assert.equal(fs.existsSync(neighbour), true, 'no stray record file is removed next to it');
  } finally { s.cleanup(); }
});

test('binReachable is true only while the bin folder can be opened', () => {
  const s = macSetup();
  try {
    assert.equal(binReachable(path.join(s.trash, 'Plan.md')), true);
    assert.equal(binReachable(path.join(s.root, 'gone', 'Plan.md')), false);
  } finally { s.cleanup(); }
});

test('binReachable is false for a bin folder this user may not read, as with a Trash behind Full Disk Access', { skip: process.platform === 'win32' && 'folder modes do not block reading on Windows' }, () => {
  const s = macSetup();
  try {
    fs.chmodSync(s.root, 0o755);
    const plan = path.join(s.trash, 'Plan.md');
    assert.equal(asUserWithoutRootReads(() => binReachable(plan)), true);
    fs.chmodSync(s.trash, 0o000);
    assert.equal(asUserWithoutRootReads(() => binReachable(plan)), false);
  } finally {
    fs.chmodSync(s.trash, 0o755);
    s.cleanup();
  }
});

test('findInMacTrash takes the match the Trash changed last when two look the same', async () => {
  const s = macSetup();
  try {
    const when = new Date('2026-12-01T10:00:00Z');
    const original = write(path.join(s.vault, 'Plan.md'), 'plan text', when);
    const before = fs.statSync(original);
    write(path.join(s.trash, 'Plan 1.md'), 'plan text', when);
    await new Promise((r) => setTimeout(r, 50));
    write(path.join(s.trash, 'Plan 2.md'), 'plan text', when);
    assert.equal(findInMacTrash(s.trash, original, before), path.join(s.trash, 'Plan 2.md'));
  } finally { s.cleanup(); }
});

test('findInMacTrash matches a name the Trash lists in decomposed form', () => {
  const s = macSetup();
  try {
    const when = new Date('2026-12-01T10:00:00Z');
    const original = write(path.join(s.vault, 'Caf\u00e9.md'), 'menu', when);
    const before = fs.statSync(original);
    const decomposed = path.join(s.trash, 'Cafe\u0301 2.md');
    write(decomposed, 'menu', when);
    const found = findInMacTrash(s.trash, original, before);
    assert.ok(found, 'found the decomposed name');
    assert.equal(path.basename(found).normalize('NFC'), 'Caf\u00e9 2.md');
  } finally { s.cleanup(); }
});
