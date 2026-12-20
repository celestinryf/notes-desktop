'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Store, DEFAULT_SETTINGS, sanitizeSettings, readLibrary } = require('../../src/store.mts');
const { rng } = require('../helpers/rng');

function tmpDir() {
  return require('../helpers/tmp').tmpDir('notes-store-');
}

function makeStore(opts) {
  let t = 1_000_000;
  const clock = { now: () => t, tick: (ms) => { t += ms; } };
  const store = new Store(tmpDir(), Object.assign({ now: clock.now }, opts)).load();
  return { store, clock };
}

test('starts empty with default settings and creates the data file on first save', () => {
  const { store } = makeStore();
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.getSettings(), DEFAULT_SETTINGS);
  assert.equal(fs.existsSync(store.file), false);
  store.save();
  assert.equal(fs.existsSync(store.file), true);
  assert.equal(fs.existsSync(store.file + '.tmp'), false, 'temp file is renamed away');
});

test('create, update, and reload persist notes', () => {
  const { store, clock } = makeStore();
  const n = store.create({ title: 'Hello', body: 'world', tags: 'A, b' });
  assert.equal(n.title, 'Hello');
  assert.deepEqual(n.tags, ['a', 'b']);
  assert.equal(n.createdAt, n.updatedAt);
  clock.tick(1000);
  const u = store.update(n.id, { body: 'changed' });
  assert.equal(u.body, 'changed');
  assert.equal(u.updatedAt, n.createdAt + 1000);
  const reloaded = new Store(store.dir).load();
  assert.equal(reloaded.get(n.id).body, 'changed');
  assert.equal(reloaded.list().length, 1);
});

test('update with no effective change does not bump updatedAt or write', () => {
  const { store, clock } = makeStore();
  const n = store.create({ title: 'x', body: 'y', tags: ['t'] });
  const mtime = fs.statSync(store.file).mtimeMs;
  clock.tick(5000);
  store.update(n.id, { title: 'x', body: 'y', tags: 'T' });
  assert.equal(store.get(n.id).updatedAt, n.createdAt);
  assert.equal(fs.statSync(store.file).mtimeMs, mtime);
  assert.equal(store.update('missing', { title: 'z' }), null);
});

test('list filters by trash, pinned, tag, and query, and sorts pinned first', () => {
  const { store, clock } = makeStore();
  const a = store.create({ title: 'Alpha', body: 'first', tags: ['work'] });
  clock.tick(10);
  const b = store.create({ title: 'Beta', body: 'second', tags: ['home'] });
  clock.tick(10);
  const c = store.create({ title: 'Gamma', body: 'third', tags: ['work'] });
  store.togglePin(a.id);
  assert.deepEqual(store.list().map((n) => n.id), [a.id, c.id, b.id]);
  assert.deepEqual(store.list({ pinned: true }).map((n) => n.id), [a.id]);
  assert.deepEqual(store.list({ tag: 'WORK' }).map((n) => n.id), [a.id, c.id]);
  assert.deepEqual(store.list({ query: 'second' }).map((n) => n.id), [b.id]);
  store.trash(b.id);
  assert.deepEqual(store.list().map((n) => n.id), [a.id, c.id]);
  assert.deepEqual(store.list({ trashed: true }).map((n) => n.id), [b.id]);
  assert.deepEqual(store.list({ sort: 'title' }).map((n) => n.id), [a.id, c.id]);
});

test('trash keeps the pin, restore brings back, destroy removes, emptyTrash clears only trashed', () => {
  const { store } = makeStore();
  const a = store.create({ title: 'a' });
  const b = store.create({ title: 'b' });
  store.togglePin(a.id);
  store.trash(a.id);
  assert.equal(store.get(a.id).pinned, true, 'pin survives the trash');
  assert.ok(store.get(a.id).trashedAt);
  assert.deepEqual(store.list({ pinned: true }), [], 'but a trashed note is not in the pinned view');
  store.restore(a.id);
  assert.equal(store.get(a.id).trashedAt, null);
  assert.equal(store.get(a.id).pinned, true, 'restored note is pinned again');
  store.trash(a.id);
  store.trash(b.id);
  store.restore(b.id);
  assert.equal(store.emptyTrash(), 1);
  assert.equal(store.get(a.id), null);
  assert.ok(store.get(b.id));
  assert.equal(store.destroy(b.id), true);
  assert.equal(store.destroy(b.id), false);
  assert.deepEqual(store.counts(), { all: 0, pinned: 0, trash: 0, reminders: 0, overdue: 0 });
});

test('duplicate copies content, drops pin, and appends (copy)', () => {
  const { store } = makeStore();
  const a = store.create({ title: 'Orig', body: 'b', tags: ['t'], pinned: true });
  const d = store.duplicate(a.id);
  assert.equal(d.title, 'Orig (copy)');
  assert.equal(d.body, 'b');
  assert.deepEqual(d.tags, ['t']);
  assert.equal(d.pinned, false);
  assert.notEqual(d.id, a.id);
  assert.equal(store.duplicate('nope'), null);
});

test('tags counts exclude trashed notes and sort by count then name', () => {
  const { store } = makeStore();
  store.create({ tags: ['b', 'a'] });
  store.create({ tags: ['b'] });
  const t = store.create({ tags: ['z'] });
  store.trash(t.id);
  assert.deepEqual(store.tags(), [{ tag: 'b', count: 2 }, { tag: 'a', count: 1 }]);
});

test('settings are sanitized on load and on set', () => {
  assert.deepEqual(sanitizeSettings({ hotkey: 'garbage', theme: 'neon', fontSize: 'abc', sort: 'x', window: { width: 10 } }), DEFAULT_SETTINGS);
  assert.deepEqual(sanitizeSettings('bad'), DEFAULT_SETTINGS);
  assert.deepEqual(DEFAULT_SETTINGS.hintsShown, []);
  assert.deepEqual(sanitizeSettings({ hintsShown: ['a', 3, 'b'] }).hintsShown, ['a', 'b']);
  assert.deepEqual(sanitizeSettings({ hintsShown: 'a' }).hintsShown, []);
  assert.deepEqual(sanitizeSettings(['x']), DEFAULT_SETTINGS);
  assert.equal(sanitizeSettings({ fontSize: 900 }).fontSize, 28);
  assert.equal(sanitizeSettings({ fontSize: 3 }).fontSize, 12);
  assert.equal(sanitizeSettings({ ttsRate: 9 }).ttsRate, 2);
  assert.equal(sanitizeSettings({ ttsRate: 'fast' }).ttsRate, 1);
  assert.equal(sanitizeSettings({}).listCollapsed, false);
  assert.equal(sanitizeSettings({ listCollapsed: 'yes' }).listCollapsed, true);
  assert.equal(sanitizeSettings({}).lastFolderId, null);
  assert.equal(sanitizeSettings({ lastFolderId: 'f1' }).lastFolderId, 'f1');
  for (const bad of ['', 7, {}, ['f']]) assert.equal(sanitizeSettings({ lastFolderId: bad }).lastFolderId, null);
  assert.equal(sanitizeSettings({ ttsRate: 1.26 }).ttsRate, 1.3);
  assert.equal(sanitizeSettings({ ttsVoice: 42 }).ttsVoice, '');
  assert.equal(sanitizeSettings({ sidebarWidth: 50 }).sidebarWidth, 160);
  assert.equal(sanitizeSettings({ sidebarWidth: 9999 }).sidebarWidth, 420);
  assert.equal(sanitizeSettings({ listWidth: 'wide' }).listWidth, 300);
  assert.equal(sanitizeSettings({ listWidth: 333.6 }).listWidth, 334);
  assert.equal(sanitizeSettings({ window: { width: 1100, height: 720 } }).window, null, 'a rectangle without x/y is dropped');
  assert.equal(sanitizeSettings({ window: { x: 'a', y: 0, width: 1100, height: 720 } }).window, null);
  assert.deepEqual(sanitizeSettings({ window: { x: 10.4, y: 20.6, width: 800, height: 600 } }).window, { x: 10, y: 21, width: 800, height: 600 });
  assert.equal(sanitizeSettings({ fontSize: '18' }).fontSize, 18);
  assert.equal(sanitizeSettings({ hotkey: 'ctrl+alt+k' }).hotkey, 'Control+Alt+K');
  const { store } = makeStore();
  const s = store.setSettings({ theme: 'dark', window: { x: 1, y: 2, width: 800, height: 600 } });
  assert.equal(s.theme, 'dark');
  assert.deepEqual(s.window, { x: 1, y: 2, width: 800, height: 600 });
  assert.equal(new Store(store.dir).load().getSettings().theme, 'dark');
});

const damagedCopies = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('notes.json.corrupt-'));

function storeWithBackup() {
  const { store, clock } = makeStore();
  const kept = store.create({ title: 'keep me' });
  clock.tick(11 * 60 * 1000);
  const newest = store.create({ title: 'makes a backup' });
  return { store, clock, kept, newest };
}

test('corrupt data file is copied aside unchanged and the newest backup is used', () => {
  const { store, kept: a, newest } = storeWithBackup();
  assert.equal(fs.readdirSync(store.backupDir).length, 2, 'one backup after each of the two writes of notes.json');
  fs.writeFileSync(store.file, '{not json', 'utf8');
  const recovered = new Store(store.dir).load();
  assert.ok(recovered.loadError);
  assert.equal(recovered.saveBlocked, false);
  assert.equal(recovered.damage, null);
  assert.ok(recovered.get(a.id), 'note from backup survives');
  assert.ok(recovered.get(newest.id), 'the newer of the two backups is the one used');
  assert.ok(fs.readdirSync(store.dir).some((f) => f.startsWith('notes.json.corrupt-')));
  const copies = damagedCopies(store.dir);
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(store.dir, copies[0]), 'utf8'), '{not json', 'the damaged bytes are kept as they were');
  assert.ok(fs.existsSync(store.file), 'recovered data written back');
  assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.id === a.id));
  const relaunched = new Store(store.dir).load();
  assert.equal(relaunched.loadError, null);
  assert.ok(relaunched.get(a.id), 'relaunch after recovery keeps the notes');
});

function withCopyAsideFailing(run) {
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = (from, to, mode) => {
    if (String(to).includes('.corrupt-')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return realCopy(from, to, mode);
  };
  try { return run(); } finally { fs.copyFileSync = realCopy; }
}

test('a corrupt file that cannot be copied aside is never overwritten, backed up or pruned against', () => {
  const { store, kept: a } = storeWithBackup();
  const goodBackups = fs.readdirSync(store.backupDir);
  assert.equal(goodBackups.length, 2);
  fs.writeFileSync(store.file, '{broken', 'utf8');
  withCopyAsideFailing(() => {
    for (let launch = 0; launch < 3; launch++) {
      const s = new Store(store.dir).load();
      assert.ok(s.get(a.id), 'recovered from the good backup on launch ' + launch);
      assert.equal(s.saveBlocked, true);
      assert.equal(s.damage, 'notKept');
      assert.match(s.saveBlockedText(), /could not keep a copy/);
      assert.throws(() => s.create({ title: 'x' }), (err) => err.code === 'ESAVEBLOCKED' && /could not keep a copy/.test(err.message));
      assert.equal(fs.readFileSync(store.file, 'utf8'), '{broken', 'the damaged file is left as it was');
    }
  });
  const after = fs.readdirSync(store.backupDir);
  assert.deepEqual(after, goodBackups, 'no corrupt copy added, no good backup pruned');
  for (const f of after) assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(store.backupDir, f), 'utf8')));
  assert.deepEqual(damagedCopies(store.dir), []);
  const freed = new Store(store.dir).load();
  assert.equal(freed.saveBlocked, false, 'once a copy can be kept, saving resumes');
  assert.equal(damagedCopies(store.dir).length, 1);
  assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.id === a.id), 'recovered data written back');
});

test('a corrupt file that cannot be copied aside with no backup shows nothing and still saves nothing', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{broken', 'utf8');
  withCopyAsideFailing(() => {
    const s = new Store(dir).load();
    assert.deepEqual(s.notes, []);
    assert.equal(s.saveBlocked, true);
    assert.throws(() => s.create({ title: 'x' }), /could not keep a copy/);
  });
  assert.equal(fs.readFileSync(path.join(dir, 'notes.json'), 'utf8'), '{broken');
});

for (const text of ['[]', '[{"title":"x"}]', '5', '"notes"', 'null', 'true', '{"notes":[]}x']) {
  test('a notes file holding ' + text + ' instead of a library is kept aside and recovered from the backup', () => {
    const { store, kept } = storeWithBackup();
    fs.writeFileSync(store.file, text, 'utf8');
    const recovered = new Store(store.dir).load();
    assert.ok(recovered.loadError);
    assert.equal(recovered.recoveredFromBackup, true);
    assert.ok(recovered.get(kept.id), 'note from backup survives');
    const copies = damagedCopies(store.dir);
    assert.equal(copies.length, 1);
    assert.equal(fs.readFileSync(path.join(store.dir, copies[0]), 'utf8'), text);
    assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.id === kept.id), 'the library is written back');
  });
}

test('a notes file holding no library and no backup is kept aside before the empty library is saved', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'notes.json'), '[{"title":"from another app"}]', 'utf8');
  const s = new Store(dir).load();
  assert.match(String(s.loadError.message), /no notes library/);
  assert.deepEqual(s.notes, []);
  assert.equal(fs.readFileSync(path.join(dir, damagedCopies(dir)[0]), 'utf8'), '[{"title":"from another app"}]');
});

const backupFiles = (store) => fs.readdirSync(store.backupDir).filter((f) => f.endsWith('.json')).sort();
const H = require('../../src/shared/helpers.mts');
const writeBackup = (store, at, name = 'notes-' + H.fileStamp(at) + '.json') => {
  fs.mkdirSync(store.backupDir, { recursive: true });
  fs.writeFileSync(path.join(store.backupDir, name), JSON.stringify({ notes: [] }));
  return name;
};

test('the backup interval survives a relaunch', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'first' });
  assert.equal(backupFiles(store).length, 1);
  for (let launch = 0; launch < 15; launch++) {
    clock.tick(30 * 1000);
    const relaunched = new Store(store.dir, { now: clock.now }).load();
    relaunched.create({ title: 'launch ' + launch });
  }
  assert.equal(backupFiles(store).length, 1, 'relaunching inside ten minutes takes no new backup');
  clock.tick(11 * 60 * 1000);
  new Store(store.dir, { now: clock.now }).load().create({ title: 'later' });
  assert.equal(backupFiles(store).length, 2, 'a relaunch after ten minutes backs up again');
});

test('crash-looping relaunches cannot rotate the good backups away', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'seed' });
  for (let i = 0; i < 12; i++) {
    clock.tick(11 * 60 * 1000);
    store.create({ title: 'n' + i });
  }
  const good = backupFiles(store);
  assert.equal(good.length, 10);
  for (let launch = 0; launch < 20; launch++) {
    clock.tick(1000);
    new Store(store.dir, { now: clock.now }).load().create({ title: 'loop ' + launch });
  }
  assert.deepEqual(backupFiles(store), good);
});

test('backups stamped in the future neither stop new backups nor outlive them', () => {
  const { store, clock } = makeStore();
  const future = [];
  for (let i = 0; i < 10; i++) future.push(writeBackup(store, Date.UTC(2099, 0, 1 + i)));
  clock.tick(1000);
  const s = new Store(store.dir, { now: clock.now }).load();
  s.create({ title: 'clock was set back' });
  const after = backupFiles(store);
  assert.equal(after.length, 10);
  const written = after.filter((f) => !future.includes(f));
  assert.deepEqual(written, ['notes-' + H.fileStamp(clock.now()) + '.json'], 'the new backup is kept');
  assert.equal(after.filter((f) => future.includes(f)).length, 9, 'a future-stamped backup made room');
});

test('backups with names that are not stamps are pruned before dated ones', () => {
  const { store, clock } = makeStore();
  const dated = [];
  for (let i = 0; i < 8; i++) dated.push(writeBackup(store, 1000 + i));
  writeBackup(store, 0, 'notes-copy.json');
  writeBackup(store, 0, 'old.json');
  clock.tick(1000);
  new Store(store.dir, { now: clock.now }).load().create({ title: 'x' });
  const after = backupFiles(store);
  assert.equal(after.length, 10);
  assert.ok(!after.includes('notes-copy.json') || !after.includes('old.json'), 'one undated name made room');
  for (const name of dated) assert.ok(after.includes(name), name + ' kept');
});

test('a clock set back during a session backs up again instead of waiting for the old time', () => {
  let t = Date.UTC(2026, 11, 15);
  const store = new Store(tmpDir(), { now: () => t }).load();
  store.create({ title: 'a' });
  assert.equal(backupFiles(store).length, 1);
  t -= 24 * 60 * 60 * 1000;
  store.create({ title: 'b' });
  assert.equal(backupFiles(store).length, 2);
  assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.title === 'b'), 'the edit was compacted into notes.json, not left waiting in the journal');
});

test('the newest backup time ignores unreadable folders and names', () => {
  const { store } = makeStore();
  assert.equal(store._newestBackupAt(Date.now()), Number.NEGATIVE_INFINITY, 'no backup folder yet');
  writeBackup(store, 0, 'notes-not-a-stamp.json');
  writeBackup(store, 5000);
  writeBackup(store, Date.UTC(2099, 0, 1));
  assert.equal(store._newestBackupAt(10_000), 5000);
  assert.equal(store._newestBackupAt(4999), Number.NEGATIVE_INFINITY);
});

test('a clock inside the first ten minutes of 1970 still takes the first backup', () => {
  const store = new Store(tmpDir(), { now: () => 1000 }).load();
  store.create({ title: 'a' });
  assert.equal(backupFiles(store).length, 1);
});

test('recovery takes the newest dated backup, not a future-dated or undated name that sorts later', () => {
  const { store, kept, newest } = storeWithBackup();
  writeBackup(store, Date.UTC(2099, 0, 1));
  writeBackup(store, 0, 'notes-copy.json');
  fs.writeFileSync(store.file, '{broken', 'utf8');
  const recovered = new Store(store.dir).load();
  assert.ok(recovered.get(kept.id), 'the dated backup with the note wins');
  assert.ok(recovered.get(newest.id), 'and it is the newest dated one');
});

const writeBackupHolding = (store, name, title) => {
  fs.mkdirSync(store.backupDir, { recursive: true });
  fs.writeFileSync(path.join(store.backupDir, name), JSON.stringify({ notes: [{ id: title, title, body: '' }] }));
};

test('with only future-dated and undated backups, recovery takes the latest stamp and pruning drops undated, then the earliest future', () => {
  const dir = tmpDir();
  const now = Date.UTC(2026, 11, 15);
  const store = new Store(dir, { now: () => now }).load();
  const stamped = (at) => 'notes-' + H.fileStamp(at) + '.json';
  writeBackupHolding(store, 'notes-copy.json', 'undated');
  writeBackupHolding(store, stamped(Date.UTC(2099, 0, 2)), 'later future');
  writeBackupHolding(store, stamped(Date.UTC(2099, 0, 1)), 'earlier future');
  assert.deepEqual(store._backupsOldestFirst(now), ['notes-copy.json', stamped(Date.UTC(2099, 0, 1)), stamped(Date.UTC(2099, 0, 2))]);
  fs.writeFileSync(path.join(dir, 'notes.json'), '{broken', 'utf8');
  const recovered = new Store(dir, { now: () => now }).load();
  assert.ok(recovered.get('later future'));
  assert.equal(recovered.get('earlier future'), null);
});

test('backups that tie on rank are ordered by name, whatever order the folder lists them in', () => {
  const { store } = makeStore();
  for (const name of ['notes-zz.json', 'notes-aa.json', 'other.json']) writeBackup(store, 0, name);
  assert.deepEqual(store._backupsOldestFirst(Date.now()), ['notes-aa.json', 'notes-zz.json', 'other.json']);
});

test('an unreadable newest backup does not stop recovery from the next one', () => {
  const { store, kept } = storeWithBackup();
  fs.mkdirSync(path.join(store.backupDir, 'notes-' + H.fileStamp(Date.now() - 1000) + '.json'));
  fs.writeFileSync(store.file, '{broken', 'utf8');
  const recovered = new Store(store.dir).load();
  assert.ok(recovered.get(kept.id));
});

test('a copy aside that fails part way leaves no partial file and keeps the earlier copies', () => {
  const dir = tmpDir();
  const at = Date.UTC(2026, 11, 15);
  const earlier = path.join(dir, 'notes.json.corrupt-' + at);
  fs.writeFileSync(earlier, '{earlier damage', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.json'), '{later damage', 'utf8');
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = (from, to, mode) => {
    if (!String(to).includes('.corrupt-')) return realCopy(from, to, mode);
    if (fs.existsSync(to)) throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    fs.writeFileSync(to, '{la');
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  let s;
  try { s = new Store(dir, { now: () => at }).load(); } finally { fs.copyFileSync = realCopy; }
  assert.equal(s.damage, 'notKept');
  assert.equal(s.saveBlocked, true);
  assert.deepEqual(damagedCopies(dir), [path.basename(earlier)], 'the partial copy is gone and the earlier one stays');
  assert.equal(fs.readFileSync(earlier, 'utf8'), '{earlier damage');
  assert.equal(fs.readFileSync(path.join(dir, 'notes.json'), 'utf8'), '{later damage');
});

test('a copy aside that is busy once leaves one whole copy, not a partial one plus a -1', () => {
  const dir = tmpDir();
  const at = Date.UTC(2026, 11, 15);
  fs.writeFileSync(path.join(dir, 'notes.json'), '{damaged', 'utf8');
  const realCopy = fs.copyFileSync;
  let busyOnce = true;
  fs.copyFileSync = (from, to, mode) => {
    if (String(to).includes('.corrupt-') && busyOnce) {
      busyOnce = false;
      fs.writeFileSync(to, '{da');
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return realCopy(from, to, mode);
  };
  let s;
  try { s = new Store(dir, { now: () => at }).load(); } finally { fs.copyFileSync = realCopy; }
  assert.equal(s.damage, null);
  assert.deepEqual(damagedCopies(dir), ['notes.json.corrupt-' + at]);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.json.corrupt-' + at), 'utf8'), '{damaged');
});

test('a backup that fails part way is removed, so it neither counts as the newest backup nor takes a slot', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'first' });
  assert.equal(backupFiles(store).length, 1);
  clock.tick(11 * 60 * 1000);
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = (from, to, mode) => {
    if (String(to).startsWith(store.backupDir)) { fs.writeFileSync(to, '{"no'); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
    return realCopy(from, to, mode);
  };
  try { store.create({ title: 'second' }); } finally { fs.copyFileSync = realCopy; }
  assert.equal(backupFiles(store).length, 1, 'no partial backup left behind');
  clock.tick(60 * 1000);
  new Store(store.dir, { now: clock.now }).load().create({ title: 'after relaunch' });
  assert.equal(backupFiles(store).length, 2, 'the next launch backs up, as the failed one never counted');
});

test('a backup that cannot be deleted is skipped and the next oldest is pruned instead', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'seed' });
  for (let i = 0; i < 9; i++) {
    clock.tick(11 * 60 * 1000);
    store.create({ title: 'n' + i });
  }
  const before = backupFiles(store);
  assert.equal(before.length, 10);
  const [locked, nextOldest] = before;
  const realRm = fs.rmSync;
  fs.rmSync = (target, opts) => {
    if (path.basename(String(target)) === locked) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return realRm(target, opts);
  };
  try {
    clock.tick(11 * 60 * 1000);
    store.create({ title: 'one more' });
  } finally { fs.rmSync = realRm; }
  const after = backupFiles(store);
  assert.equal(after.length, 10);
  assert.ok(after.includes(locked), 'the locked one is still there');
  assert.ok(!after.includes(nextOldest), 'the next oldest made room instead');
});

function withLibraryUnreplaceable(file, run) {
  const realRename = fs.renameSync;
  const realCopy = fs.copyFileSync;
  const refuse = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
  fs.renameSync = (from, to) => (path.resolve(String(to)) === path.resolve(file) ? refuse() : realRename(from, to));
  fs.copyFileSync = (from, to, mode) => (path.resolve(String(to)) === path.resolve(file) ? refuse() : realCopy(from, to, mode));
  try { return run(); } finally { fs.renameSync = realRename; fs.copyFileSync = realCopy; }
}

test('a damaged file that cannot be replaced pauses saving, says why, and is copied aside only once', () => {
  const { store, kept } = storeWithBackup();
  fs.writeFileSync(store.file, '{read-only damage', 'utf8');
  withLibraryUnreplaceable(store.file, () => {
    for (let launch = 0; launch < 3; launch++) {
      const s = new Store(store.dir).load();
      assert.ok(s.get(kept.id), 'the backup is shown on launch ' + launch);
      assert.equal(s.saveBlocked, true);
      assert.equal(s.damage, 'notReplaced');
      assert.match(s.saveBlockedText(), /could not replace it with the newest backup/);
      assert.throws(() => s.create({ title: 'x' }), (err) => err.code === 'ESAVEBLOCKED' && /could not replace/.test(err.message));
    }
  });
  assert.equal(damagedCopies(store.dir).length, 1, 'relaunches reuse the identical copy');
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{read-only damage');
  const freed = new Store(store.dir).load();
  assert.equal(freed.saveBlocked, false, 'once the file can be replaced, recovery completes');
  assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.id === kept.id));
  assert.equal(damagedCopies(store.dir).length, 1);
});

test('damaged files that decode to the same text but differ in bytes are each kept', () => {
  const dir = tmpDir();
  const earlier = path.join(dir, 'notes.json.corrupt-1');
  fs.writeFileSync(earlier, Buffer.from([0x7b, 0x80]));
  fs.writeFileSync(path.join(dir, 'notes.json'), Buffer.from([0x7b, 0x81]));
  assert.equal(fs.readFileSync(earlier, 'utf8'), fs.readFileSync(path.join(dir, 'notes.json'), 'utf8'), 'both decode to the same text');
  new Store(dir, { now: () => Date.UTC(2026, 11, 15) }).load();
  const copies = damagedCopies(dir).map((name) => fs.readFileSync(path.join(dir, name)));
  assert.equal(copies.length, 2);
  assert.ok(copies.some((bytes) => bytes.equals(Buffer.from([0x7b, 0x81]))), 'the new damaged bytes are kept');
});

const INVALID_UTF8 = [[0xff], [0x80], [0xc3, 0x28], [0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]];
const hexOf = (sequence) => sequence.map((b) => b.toString(16).padStart(2, '0')).join(' ');
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const isUtf8 = (bytes) => { try { strictUtf8.decode(bytes); return true; } catch (_) { return false; } };
const holdsReplacement = (store) => store.notes.some((n) => (n.title + n.body).includes('\uFFFD'));

function insertBefore(bytes, marker, inserted) {
  const at = bytes.indexOf(marker);
  assert.ok(at >= 0, 'the file holds ' + marker);
  return Buffer.concat([bytes.subarray(0, at), Buffer.from(inserted), bytes.subarray(at)]);
}

for (const sequence of INVALID_UTF8) {
  test('a notes file that is valid JSON but holds invalid UTF-8 (' + hexOf(sequence) + ') in a note body is kept aside byte for byte and recovered from the backup', () => {
    const { store, kept } = storeWithBackup();
    const damagedNote = store.create({ title: 'damaged', body: 'text before the damage' });
    store.save();
    const damaged = insertBefore(fs.readFileSync(store.file), 'text before the damage', sequence);
    assert.doesNotThrow(() => JSON.parse(damaged.toString('utf8')), 'still parses when decoded loosely');
    fs.writeFileSync(store.file, damaged);
    const recovered = new Store(store.dir).load();
    assert.match(String(recovered.loadError && recovered.loadError.message), /not valid UTF-8/);
    assert.equal(recovered.recoveredFromBackup, true);
    assert.equal(recovered.saveBlocked, false);
    assert.equal(recovered.damage, null);
    assert.ok(recovered.get(kept.id), 'note from backup survives');
    assert.equal(holdsReplacement(recovered), false, 'no note took replacement characters');
    assert.equal(recovered.get(damagedNote.id), null, 'the damaged note is not loaded from the damaged file');
    const copies = damagedCopies(store.dir);
    assert.equal(copies.length, 1);
    assert.ok(fs.readFileSync(path.join(store.dir, copies[0])).equals(damaged), 'the damaged bytes are kept exactly');
    assert.ok(isUtf8(fs.readFileSync(store.file)), 'the recovered library written back is valid UTF-8');
  });
}

test('a newest backup that holds invalid UTF-8 is skipped for an older good one', () => {
  const { store, kept, newest } = storeWithBackup();
  const holdingNewest = fs.readdirSync(store.backupDir).filter((f) => fs.readFileSync(path.join(store.backupDir, f), 'utf8').includes('makes a backup'));
  assert.equal(holdingNewest.length, 1, 'only the newest backup holds the newest note');
  const backup = path.join(store.backupDir, holdingNewest[0]);
  const damagedBackup = insertBefore(fs.readFileSync(backup), 'makes a backup', [0xff]);
  fs.writeFileSync(backup, damagedBackup);
  fs.writeFileSync(store.file, '{not json', 'utf8');
  const recovered = new Store(store.dir).load();
  assert.equal(recovered.recoveredFromBackup, true);
  assert.ok(recovered.get(kept.id), 'the older good backup is used');
  assert.equal(recovered.get(newest.id), null, 'nothing is taken from the damaged backup');
  assert.equal(holdsReplacement(recovered), false);
  assert.ok(fs.readFileSync(backup).equals(damagedBackup), 'the damaged backup is left as it was');
});

test('a notes file that starts with a UTF-8 byte order mark is handled as before: kept aside byte for byte and recovered from the backup', () => {
  const { store, kept } = storeWithBackup();
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(store.file)]);
  fs.writeFileSync(store.file, withBom);
  const recovered = new Store(store.dir).load();
  assert.ok(recovered.loadError instanceof SyntaxError, 'the byte order mark fails as JSON, not as UTF-8');
  assert.equal(recovered.recoveredFromBackup, true);
  assert.ok(recovered.get(kept.id), 'note from backup survives');
  const copies = damagedCopies(store.dir);
  assert.equal(copies.length, 1);
  assert.ok(fs.readFileSync(path.join(store.dir, copies[0])).equals(withBom));
});

function storeWithJournalLines() {
  const { store, clock } = makeStore();
  const base = store.create({ title: 'in notes.json' });
  clock.tick(1000);
  const journaled = store.create({ title: 'journaled', body: 'from the journal' });
  clock.tick(1000);
  store.update(base.id, { body: 'edited later' });
  const lines = fs.readFileSync(store.journalFile, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 3, 'a header and two records');
  return { store, clock, base, journaled, lines };
}

const journalWith = (lines, index, line) => Buffer.concat(lines.map((l, i) => Buffer.concat([i === index ? line : Buffer.from(l, 'utf8'), Buffer.from('\n')])));

for (const [index, name] of [[0, 'header'], [1, 'record']]) {
  test('a journal ' + name + ' line holding invalid UTF-8 is handled like one that is not JSON', () => {
    const { store, clock, base, journaled, lines } = storeWithJournalLines();
    const marker = index === 0 ? 'baseSize' : 'from the journal';
    const damaged = journalWith(lines, index, insertBefore(Buffer.from(lines[index], 'utf8'), marker, [0xff]));
    const torn = journalWith(lines, index, Buffer.from('{torn'));
    fs.writeFileSync(store.journalFile, torn);
    const fromTorn = new Store(store.dir, { now: clock.now }).load();
    fs.writeFileSync(store.journalFile, damaged);
    const fromDamaged = new Store(store.dir, { now: clock.now }).load();
    assert.equal(fromDamaged.loadError, null);
    assert.deepEqual(fromDamaged.notes, fromTorn.notes);
    assert.equal(holdsReplacement(fromDamaged), false);
    assert.equal(fromDamaged.journalReady, fromTorn.journalReady);
    assert.equal(fromDamaged.journalRecords, fromTorn.journalRecords);
    if (index === 1) {
      assert.equal(fromDamaged.get(journaled.id), null, 'the damaged record is skipped');
      assert.equal(fromDamaged.get(base.id).body, 'edited later', 'the record after it is still replayed');
      assert.equal(fromDamaged.journalBytes, damaged.length, 'the journal is measured in its bytes on disk, so the next edit is appended');
    }
  });
}

test('readLibrary gives no library for a notes.json with invalid UTF-8, and skips a journal line with it', () => {
  const { store, base, journaled, lines } = storeWithJournalLines();
  fs.writeFileSync(store.journalFile, journalWith(lines, 1, insertBefore(Buffer.from(lines[1], 'utf8'), 'from the journal', [0xff])));
  const doc = readLibrary(store.dir);
  assert.ok(doc.notes.some((n) => n.id === base.id && n.body === 'edited later'), 'the good journal line is replayed');
  assert.equal(doc.notes.some((n) => n.id === journaled.id), false, 'the damaged journal line is skipped');
  fs.writeFileSync(store.file, insertBefore(fs.readFileSync(store.file), 'in notes.json', [0xff]));
  assert.equal(readLibrary(store.dir), null);
});

const SPECIALS = ['\uFEFF', '\uFFFD', '\u2028', '\u2029', '\n', '\r\n', '\t', '"', '\\', '\u0000', '\u007f', '\u0080'];

function randomText(rand) {
  let text = '';
  const length = Math.floor(rand() * 24);
  for (let i = 0; i < length; i++) {
    const pick = rand();
    if (pick < 0.15) text += SPECIALS[Math.floor(rand() * SPECIALS.length)];
    else if (pick < 0.45) text += String.fromCodePoint(0x20 + Math.floor(rand() * 0x5f));
    else if (pick < 0.75) {
      const cp = 0x80 + Math.floor(rand() * (0x10000 - 0x80 - 0x800));
      text += String.fromCodePoint(cp >= 0xd800 ? cp + 0x800 : cp);
    } else text += String.fromCodePoint(0x10000 + Math.floor(rand() * (0x110000 - 0x10000)));
  }
  return text;
}

test('property: a library of valid UTF-8 text, in notes.json and in the journal, loads exactly as it was written (seeded, 40 libraries)', () => {
  const rand = rng(1313);
  for (let round = 0; round < 40; round++) {
    const { store, clock } = makeStore();
    const ids = [];
    for (let i = 0; i < 4; i++) {
      ids.push(store.create({ title: randomText(rand), body: randomText(rand) }).id);
      clock.tick(1000);
    }
    if (rand() < 0.5) store.save();
    for (let i = 0; i < 3; i++) {
      store.update(ids[Math.floor(rand() * ids.length)], { body: randomText(rand) });
      clock.tick(1000);
    }
    assert.ok(isUtf8(fs.readFileSync(store.file)) && isUtf8(fs.readFileSync(store.journalFile)), 'round ' + round + ' wrote valid UTF-8');
    const reloaded = new Store(store.dir, { now: clock.now }).load();
    assert.equal(reloaded.loadError, null, 'round ' + round);
    assert.equal(damagedCopies(store.dir).length, 0, 'round ' + round);
    assert.deepEqual(reloaded.notes, store.notes, 'round ' + round);
    assert.equal(reloaded.journalBytes, fs.statSync(store.journalFile).size, 'round ' + round);
  }
});

test('edits in the journal survive a recovery that cannot replace the damaged file, and land once it can', () => {
  const { store, clock, fromJournal } = storeWithJournalOnlyEdit();
  assert.ok(fs.readFileSync(store.journalFile, 'utf8').includes(fromJournal.id), 'the last edit sits in the journal');
  withLibraryUnreplaceable(store.file, () => {
    for (let launch = 0; launch < 2; launch++) {
      const s = new Store(store.dir, { now: clock.now }).load();
      assert.equal(s.damage, 'notReplaced');
      assert.ok(s.get(fromJournal.id), 'the journal edit is shown on launch ' + launch);
    }
  });
  assert.equal(fs.readdirSync(store.dir).filter((f) => f.startsWith('notes.journal.stale-')).length, 1, 'blocked relaunches keep one copy of the journal, not one each');
  assert.ok(fs.readFileSync(store.journalFile, 'utf8').includes(fromJournal.id), 'the journal itself is left in place while saving is paused');
  const freed = new Store(store.dir, { now: clock.now }).load();
  assert.equal(freed.saveBlocked, false);
  assert.ok(freed.get(fromJournal.id));
  assert.ok(JSON.parse(fs.readFileSync(store.file, 'utf8')).notes.some((n) => n.id === fromJournal.id), 'and is saved into notes.json');
});

function storeWithJournalOnlyEdit() {
  const { store, clock } = storeWithBackup();
  clock.tick(60 * 1000);
  store.create({ title: 'forces a compaction', body: 'x'.repeat(2 * 1024 * 1024) });
  clock.tick(60 * 1000);
  const fromJournal = store.create({ title: 'only in the journal' });
  fs.writeFileSync(store.file, '{damaged', 'utf8');
  return { store, clock, fromJournal };
}

test('when the journal cannot be copied aside during recovery, saving pauses and the journal is left untouched', () => {
  const { store, clock, fromJournal } = storeWithJournalOnlyEdit();
  const journalBefore = fs.readFileSync(store.journalFile);
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = (from, to, mode) => {
    if (String(to).includes('.stale-')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return realCopy(from, to, mode);
  };
  let s;
  try { s = new Store(store.dir, { now: clock.now }).load(); } finally { fs.copyFileSync = realCopy; }
  assert.equal(s.saveBlocked, true);
  assert.equal(s.damage, 'journalNotKept');
  assert.match(s.saveBlockedText(), /could not keep a copy of your latest edits/);
  assert.ok(s.get(fromJournal.id), 'the journal edit is still shown');
  assert.ok(fs.readFileSync(store.journalFile).equals(journalBefore), 'the journal was not overwritten');
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{damaged');
});

test('a locked journal during recovery pauses saving with its own message, not "could not be read"', () => {
  const { store, clock } = storeWithJournalOnlyEdit();
  const realRead = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(store.journalFile)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return realRead(file, ...rest);
  };
  let s;
  try { s = new Store(store.dir, { now: clock.now }).load(); } finally { fs.readFileSync = realRead; }
  assert.equal(s.recoveredFromBackup, true);
  assert.equal(s.saveBlocked, true);
  assert.equal(s.damage, 'journalUnreadable');
  assert.match(s.saveBlockedText(), /could not read your latest edits/);
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{damaged');
});

test('when the damaged file cannot be copied aside, the journal edits are still shown read-only', () => {
  const { store, clock, fromJournal } = storeWithJournalOnlyEdit();
  withCopyAsideFailing(() => {
    const s = new Store(store.dir, { now: clock.now }).load();
    assert.equal(s.damage, 'notKept');
    assert.ok(s.get(fromJournal.id));
  });
});

test('the journal copy a recovery relies on survives the pruning in that same save, however old it is', () => {
  const { store, fromJournal } = storeWithJournalOnlyEdit();
  const oldCopy = store.journalFile + '.stale-' + (Date.now() - 400 * 24 * 60 * 60 * 1000);
  fs.copyFileSync(store.journalFile, oldCopy);
  for (let i = 1; i <= 3; i++) fs.writeFileSync(store.journalFile + '.stale-' + (Date.now() + i), 'other ' + i);
  const s = new Store(store.dir, { now: () => Date.now() }).load();
  assert.equal(s.saveBlocked, false);
  assert.ok(s.get(fromJournal.id));
  assert.ok(fs.existsSync(oldCopy), 'the reused copy of the journal is not pruned by the recovery save');
});

test('set-aside copies with a -n suffix are dated by their stamp, not deleted as if from 1970', () => {
  const at = Date.UTC(2026, 11, 15);
  const store = new Store(tmpDir(), { now: () => at }).load();
  for (const name of ['notes.journal.stale-' + at, 'notes.journal.stale-' + at + '-1']) fs.writeFileSync(path.join(store.dir, name), 'x');
  store._removeSetAsideCopies(3);
  assert.deepEqual(fs.readdirSync(store.dir).filter((f) => f.includes('.stale-')).sort(), ['notes.journal.stale-' + at, 'notes.journal.stale-' + at + '-1']);
});

const refusal = (code) => Object.assign(new Error(code + ': refused by the test'), { code });
const titlesOf = (s) => s.notes.map((n) => n.title);
const filesStarting = (dir, prefix) => fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
const setAsideCopies = (dir) => fs.readdirSync(dir).filter((f) => f.includes('.stale-') || f.includes('.outside-')).sort();

function journalFaults(dir, faults) {
  const journal = path.join(dir, 'notes.journal');
  const libraryTemp = path.join(dir, 'notes.json.tmp');
  const real = { appendFileSync: fs.appendFileSync, truncateSync: fs.truncateSync, writeFileSync: fs.writeFileSync };
  const isJournal = (target) => {
    if (typeof target !== 'number') return path.resolve(String(target)) === journal;
    try { return fs.fstatSync(target).ino === fs.statSync(journal).ino; } catch (_) { return false; }
  };
  const seen = { appends: 0 };
  fs.appendFileSync = (target, data, ...rest) => {
    if (!isJournal(target)) return real.appendFileSync(target, data, ...rest);
    seen.appends++;
    const fault = faults.append ? faults.append(seen.appends) : null;
    if (!fault) return real.appendFileSync(target, data, ...rest);
    const text = String(data);
    const landed = fault.lands === 'whole' ? text : fault.lands === 'half' ? text.slice(0, Math.floor(text.length / 2)) : '';
    if (landed) real.appendFileSync(target, landed, ...rest);
    throw refusal(fault.code);
  };
  fs.truncateSync = (target, ...rest) => {
    if (faults.truncate && path.resolve(String(target)) === journal) throw refusal('EPERM');
    return real.truncateSync(target, ...rest);
  };
  fs.writeFileSync = (target, ...rest) => {
    if (faults.fullSave && typeof target !== 'number' && path.resolve(String(target)) === libraryTemp) throw refusal('ENOSPC');
    return real.writeFileSync(target, ...rest);
  };
  return { seen, restore: () => Object.assign(fs, real) };
}

function withStaleMovesRefused(run) {
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('.stale-')) throw refusal('EPERM');
    return realRename(from, to);
  };
  try { return run(); } finally { fs.renameSync = realRename; }
}

const foreignJournal = (id) => '{"journalId":"another-library","baseSize":1,"baseMtime":1}\n{"change":[{"note":{"id":"' + id + '","title":"from another library","body":"foreign"}}]}';

test('a journal from another notes.json that cannot be moved aside pauses saving and is kept unapplied', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'first' });
  const foreign = foreignJournal('f');
  fs.writeFileSync(store.journalFile, foreign);
  const s = withStaleMovesRefused(() => new Store(store.dir, { now: clock.now }).load());
  assert.deepEqual(titlesOf(s), ['first'], 'records of another library are never applied');
  assert.equal(s.saveBlocked, true);
  assert.match(s.saveBlockedText(), /Saving is paused so nothing is overwritten/, 'the existing paused-save message');
  assert.throws(() => s.create({ title: 'x' }), (err) => err.code === 'ESAVEBLOCKED');
  assert.equal(fs.readFileSync(store.journalFile, 'utf8'), foreign, 'the journal is kept as it was');
  const freed = new Store(store.dir, { now: clock.now }).load();
  assert.equal(freed.saveBlocked, false, 'once it can be moved aside, saving goes on');
  assert.equal(fs.readFileSync(path.join(store.dir, filesStarting(store.dir, 'notes.journal.stale-')[0]), 'utf8'), foreign);
});

test('a busy journal write is not retried, so half a record is never written twice', () => {
  const { store } = makeStore();
  store.create({ title: 'first' });
  const before = fs.readFileSync(store.journalFile, 'utf8');
  const faults = journalFaults(store.dir, { append: (n) => (n === 1 ? { lands: 'half', code: 'EBUSY' } : null) });
  try {
    assert.throws(() => store.create({ title: 'second' }), (err) => err.code === 'EBUSY');
    assert.equal(faults.seen.appends, 1, 'the write itself is tried once');
  } finally { faults.restore(); }
  assert.equal(fs.readFileSync(store.journalFile, 'utf8'), before, 'the half record is cut off');
  assert.deepEqual(titlesOf(store), ['first']);
  store.create({ title: 'second' });
  assert.equal(store.journalRecords, 1, 'the next save appends again');
  assert.deepEqual(titlesOf(new Store(store.dir).load()), ['second', 'first']);
});

test('a record that landed before its append failed and could not be cut off is folded away at once, so a restart never brings it back', () => {
  const ghosts = {
    create: { change: (s) => s.create({ title: 'ghost' }), mark: 'ghost' },
    update: { change: (s) => s.update(s.notes[0].id, { body: 'ghost' }), mark: 'ghost' },
    settings: { change: (s) => s.setSettings({ theme: 'dark' }), mark: '"theme":"dark"' },
  };
  const shown = (s) => ({ titles: titlesOf(s), body: s.notes[0].body, theme: s.getSettings().theme });
  for (const [kind, ghost] of Object.entries(ghosts)) {
    const { store } = makeStore();
    store.create({ title: 'first' });
    const before = shown(store);
    const faults = journalFaults(store.dir, { append: () => ({ lands: 'whole', code: 'EPERM' }), truncate: true });
    try { assert.throws(() => ghost.change(store), (err) => err.code === 'EPERM', kind); } finally { faults.restore(); }
    assert.deepEqual(shown(store), before, kind + ': rolled back in memory');
    assert.ok(!fs.readFileSync(store.journalFile, 'utf8').includes(ghost.mark), kind + ': the landed record is gone from the journal');
    assert.deepEqual(filesStarting(store.dir, 'notes.journal.stale-'), [], kind + ': a record Notes wrote itself is not kept as if another instance had grown the journal');
    assert.deepEqual(shown(new Store(store.dir).load()), before, kind + ': the change the user was told failed never comes back');
    store.create({ title: 'second' });
    assert.equal(store.journalRecords, 1, kind + ': appending works again after the full save');
  }
});

test('a journal that lost its header is set aside unapplied, not overwritten by the next save', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'first' });
  const headless = '{"change":[{"note":{"id":"h","title":"kept","body":"kept"}}]}';
  fs.writeFileSync(store.journalFile, headless);
  const s = new Store(store.dir, { now: clock.now }).load();
  assert.deepEqual(titlesOf(s), ['first'], 'a record without its header is never applied');
  const kept = filesStarting(store.dir, 'notes.journal.stale-');
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(store.dir, kept[0]), 'utf8'), headless);
  s.create({ title: 'second' });
  assert.equal(fs.readFileSync(path.join(store.dir, kept[0]), 'utf8'), headless, 'the next save leaves the copy alone');
});

test('a landed record that neither a cut nor a full save could remove makes every later save a full one, and flush folds it away', () => {
  for (const next of ['save', 'flush']) {
    const { store } = makeStore();
    store.create({ title: 'first' });
    const base = fs.readFileSync(store.file, 'utf8');
    const faults = journalFaults(store.dir, { append: () => ({ lands: 'whole', code: 'EPERM' }), truncate: true, fullSave: true });
    try { assert.throws(() => store.create({ title: 'ghost' }), (err) => err.code === 'EPERM'); } finally { faults.restore(); }
    assert.equal(fs.readFileSync(store.file, 'utf8'), base, 'the full save tried at once failed too');
    assert.ok(fs.readFileSync(store.journalFile, 'utf8').includes('ghost'), 'nothing could remove the record yet');
    if (next === 'save') {
      store.create({ title: 'second' });
      assert.equal(store.journalRecords, 0, 'never appended after a record that could not be removed');
      assert.deepEqual(titlesOf(new Store(store.dir).load()), ['second', 'first']);
    } else {
      store.flush();
      assert.ok(!fs.readFileSync(store.journalFile, 'utf8').includes('ghost'), 'the quit-time flush folds it away');
      assert.deepEqual(titlesOf(new Store(store.dir).load()), ['first']);
    }
  }
});

test('pruning removes only copies named the way Notes names them, so a copy someone renamed to keep stays', () => {
  const at = Date.UTC(2026, 11, 15);
  const store = new Store(tmpDir(), { now: () => at }).load();
  const theirs = ['notes.journal.stale-before-merge', 'notes.json.outside-mine', 'notes.journal.stale-' + at + '-copy', 'notes.json.outside-'];
  for (const name of theirs.concat(['notes.journal.stale-1', 'notes.json.outside-2-1'])) fs.writeFileSync(path.join(store.dir, name), 'x');
  store.create({ title: 'a full save prunes' });
  assert.deepEqual(setAsideCopies(store.dir), theirs.slice().sort(), 'old copies Notes named go, renamed ones stay');
  store._removeSetAsideCopies(0);
  assert.deepEqual(setAsideCopies(store.dir), theirs.slice().sort(), 'the purge that locking a note runs leaves them too');
});

function journalScenario(seed) {
  const random = rng(seed);
  const chance = (p) => random() < p;
  const pick = (list) => list[Math.floor(random() * list.length)];
  const dir = tmpDir();
  const journal = path.join(dir, 'notes.journal');
  let t = 1_000_000;
  const open = () => new Store(dir, { now: () => t }).load();
  let store = open();
  const saved = new Map();
  const refused = new Set();
  let ghostMayRemain = false;
  let made = 0;
  const check = (s, when) => {
    for (const [id, body] of saved) assert.equal(s.get(id)?.body, body, 'seed ' + seed + ', ' + when + ': a change reported saved is there');
    for (const n of s.notes) assert.ok(!refused.has(n.body), 'seed ' + seed + ', ' + when + ': a change reported failed came back');
  };
  for (let step = 0; step < 40; step++) {
    const roll = random();
    if (roll < 0.45) {
      const body = 'body ' + seed + '-' + ++made;
      const target = saved.size && chance(0.5) ? pick(Array.from(saved.keys())) : null;
      const fault = chance(0.5) ? { append: chance(0.75) ? { lands: pick(['nothing', 'half', 'whole']), code: pick(['EBUSY', 'EPERM']) } : null, truncate: chance(0.5), fullSave: chance(0.4) } : null;
      const faults = fault ? journalFaults(dir, { append: () => fault.append, truncate: fault.truncate, fullSave: fault.fullSave }) : null;
      let id = null;
      try {
        if (target) { store.update(target, { body }); id = target; } else id = store.create({ title: 'n', body }).id;
      } catch (_) {  } finally { if (faults) faults.restore(); }
      if (id) {
        saved.set(id, body);
        ghostMayRemain = false;
      } else {
        refused.add(body);
        if (fault && fault.append && fault.append.lands !== 'nothing' && fault.truncate && fault.fullSave) ghostMayRemain = true;
      }
    } else if (roll < 0.6) {
      t += chance(0.5) ? 11 * 60 * 1000 : 1000;
    } else if (roll < 0.7) {
      if (store.saveBlocked) continue;
      fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ notes: [{ id: 'outside-' + step, title: 'from another program', body: 'outside' }] }));
      store.syncWithDisk();
      ghostMayRemain = false;
    } else if (roll < 0.8) {
      if (store.saveBlocked) continue;
      fs.appendFileSync(journal, '\n{"change":[{"note":{"id":"other-' + step + '","title":"from another instance","body":"other"}}]}');
    } else {
      const crash = !ghostMayRemain && chance(0.5);
      if (!crash && !store.saveBlocked) store.flush();
      ghostMayRemain = false;
      const foreign = !crash && !store.saveBlocked && chance(0.4);
      if (foreign) fs.writeFileSync(journal, foreignJournal('foreign-' + step));
      store = foreign && chance(0.5) ? withStaleMovesRefused(open) : open();
      check(store, (crash ? 'crash' : 'restart') + ' at step ' + step);
    }
  }
  if (!store.saveBlocked) store.flush();
  check(open(), 'the last restart');
}

test('property: through failed appends, cuts and full saves, foreign journals and outside edits, every restart keeps each change reported saved and none reported failed (seeded, 60 runs)', () => {
  for (let seed = 1; seed <= 60; seed++) journalScenario(seed);
});

test('a damaged copy never overwrites an earlier damaged copy with the same time', () => {
  const dir = tmpDir();
  const at = Date.UTC(2026, 11, 15);
  const earlier = path.join(dir, 'notes.json.corrupt-' + at);
  fs.writeFileSync(earlier, '{earlier damage', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.json'), '{later damage', 'utf8');
  const s = new Store(dir, { now: () => at }).load();
  assert.equal(s.damage, null);
  assert.equal(fs.readFileSync(earlier, 'utf8'), '{earlier damage');
  assert.equal(fs.readFileSync(earlier + '-1', 'utf8'), '{later damage');
});

test('backups are rate limited and capped', () => {
  const { store, clock } = makeStore();
  store.create({ title: 'seed' });
  for (let i = 0; i < 15; i++) {
    clock.tick(11 * 60 * 1000);
    store.create({ title: 'n' + i });
    store.create({ title: 'm' + i });
  }
  assert.equal(fs.readdirSync(store.backupDir).length, 10);
});

test('malformed notes in the file are repaired rather than crashing', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ notes: [null, 5, { title: 42, body: null, tags: 'a b', pinned: 'yes', createdAt: 'x' }], settings: 'bad' }));
  const store = new Store(dir).load();
  assert.equal(store.notes.length, 1);
  const n = store.notes[0];
  assert.equal(n.title, '');
  assert.equal(n.body, '');
  assert.deepEqual(n.tags, ['a', 'b']);
  assert.equal(n.pinned, true);
  assert.ok(Number.isFinite(n.createdAt));
  assert.ok(n.id);
  assert.deepEqual(store.getSettings(), DEFAULT_SETTINGS);
});

test('folders: create, nest, tree with recursive counts, path', () => {
  const { store } = makeStore();
  const work = store.createFolder({ name: '  Work  ' });
  const clients = store.createFolder({ name: 'Clients', parentId: work.id });
  const acme = store.createFolder({ name: 'Acme', parentId: clients.id });
  store.createFolder({ name: 'Home' });
  assert.equal(work.name, 'Work');
  store.create({ title: 'a', folderId: work.id });
  store.create({ title: 'b', folderId: acme.id });
  const t = store.create({ title: 'c', folderId: acme.id });
  store.trash(t.id);
  store.create({ title: 'loose' });
  const tree = store.folderTree();
  assert.deepEqual(tree.map((f) => f.name), ['Home', 'Work']);
  const w = tree[1];
  assert.equal(w.count, 1, 'direct count: what the folder view lists');
  assert.equal(w.total, 2, 'total includes subfolders and excludes trashed');
  assert.equal(w.children[0].name, 'Clients');
  assert.equal(w.children[0].children[0].name, 'Acme');
  assert.equal(w.children[0].children[0].depth, 2);
  assert.deepEqual(store.folderPath(acme.id).map((p) => p.name), ['Work', 'Clients', 'Acme']);
  assert.deepEqual(store.folderPath('nope'), []);
  assert.deepEqual(store.list({ folderId: work.id }).map((n) => n.title), ['a']);
  assert.deepEqual(store.list({ folderId: work.id, recursive: true }).map((n) => n.title).sort(), ['a', 'b']);
  assert.deepEqual(store.list({ folderId: null }).map((n) => n.title), ['loose']);
});

test('folders: placing one before a sibling gives that level a manual order; a move into another folder drops it', () => {
  const { store } = makeStore();
  const a = store.createFolder({ name: 'A' });
  const b = store.createFolder({ name: 'B' });
  const c = store.createFolder({ name: 'C' });
  const names = () => store.folderTree().map((f) => f.name);
  const orders = () => Object.fromEntries(store.folders.map((f) => [f.name, f.order]));
  assert.deepEqual(names(), ['A', 'B', 'C'], 'by name until a level is arranged');
  assert.deepEqual(orders(), { A: null, B: null, C: null });

  assert.equal(store.placeFolder(c.id, null, a.id).folder.id, c.id);
  assert.deepEqual(names(), ['C', 'A', 'B']);
  assert.deepEqual(orders(), { C: 0, A: 1, B: 2 });
  store.placeFolder(a.id, null, null);
  assert.deepEqual(names(), ['C', 'B', 'A'], 'no folder to place before means the end');
  const d = store.createFolder({ name: 'D' });
  assert.deepEqual(names(), ['C', 'B', 'A', 'D'], 'a new folder joins at the end of an arranged level');
  store.placeFolder(d.id, null, b.id);
  assert.deepEqual(names(), ['C', 'D', 'B', 'A']);

  assert.ok(store.placeFolder(a.id, null, a.id).error, 'not before itself');
  assert.ok(store.placeFolder(a.id, null, 'nope').error);
  assert.ok(store.placeFolder(a.id, c.id, b.id).error, 'the folder to place before must be in the target folder');
  assert.ok(store.placeFolder(a.id, 'nope', null).error);
  assert.deepEqual(names(), ['C', 'D', 'B', 'A'], 'a refused placement changes nothing');

  store.placeFolder(b.id, c.id, null);
  assert.deepEqual(store.folderTree().map((f) => [f.name, f.children.map((x) => x.name)]), [['C', ['B']], ['D', []], ['A', []]]);
  assert.equal(store.getFolder(b.id).order, 0);
  store.placeFolder(a.id, c.id, b.id);
  assert.deepEqual(store.folderTree()[0].children.map((x) => x.name), ['A', 'B']);
  assert.equal(store.moveFolder(a.id, null).folder.order, null, 'a plain move into another level has no manual place');
  assert.deepEqual(names(), ['C', 'D', 'A'], 'an unplaced folder sorts after the placed ones');
  assert.equal(store.placeFolder(a.id, c.id, b.id).folder.parentId, c.id);
  assert.deepEqual(store.folderTree()[0].children.map((x) => x.name), ['A', 'B']);

  const again = new Store(store.dir, { now: () => 2_000_000 }).load();
  assert.deepEqual(again.folderTree().map((f) => [f.name, f.children.map((x) => x.name)]), [['C', ['A', 'B']], ['D', []]], 'the order is saved');

  assert.deepEqual(store.deleteFolder(c.id), { movedNotes: 0, movedFolders: 2, parentId: null });
  assert.deepEqual(orders(), { D: 1, A: null, B: null }, 'folders lifted out of a deleted folder lose its order and join the end');
  assert.deepEqual(names(), ['D', 'A', 'B']);
});

test('list rows for the cards carry a snippet; the rows every note loads for the palette do not', () => {
  const { store } = makeStore();
  const n = store.create({ title: 'Plan', body: '# Plan\n\nShip it before the freeze.' });
  assert.equal(store.rowsFor([n.id])[0].snippet, 'Ship it before the freeze.');
  assert.equal(store.page({}, null, [], 10).rows[0].snippet, 'Ship it before the freeze.');
  assert.equal(store.rows({})[0].snippet, undefined);
  assert.equal(store.rowsFor([n.id], 'freeze')[0].excerpt.includes('freeze'), true);
});

test('folders: a saved order that is not a number reads as none', () => {
  const { store } = makeStore();
  const a = store.createFolder({ name: 'A' });
  const file = path.join(store.dir, 'notes.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.folders.find((f) => f.id === a.id).order = 'first';
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(new Store(store.dir, { now: () => 2_000_000 }).load().getFolder(a.id).order, null);
});

test('folders: rename, move with cycle protection, delete lifts contents to parent', () => {
  const { store } = makeStore();
  const a = store.createFolder({ name: 'A' });
  const b = store.createFolder({ name: 'B', parentId: a.id });
  const c = store.createFolder({ name: 'C', parentId: b.id });
  const n = store.create({ title: 'in b', folderId: b.id });
  assert.equal(store.renameFolder(b.id, '  Bee ').name, 'Bee');
  assert.equal(store.renameFolder(b.id, '').name, 'Untitled folder');
  assert.equal(store.renameFolder('nope', 'x'), null);
  assert.ok(store.moveFolder(a.id, c.id).error, 'cannot move into own descendant');
  assert.ok(store.moveFolder(a.id, a.id).error, 'cannot move into itself');
  assert.ok(store.moveFolder(a.id, 'missing').error);
  assert.equal(store.moveFolder(c.id, null).folder.parentId, null);
  assert.equal(store.moveFolder(c.id, a.id).folder.parentId, a.id);
  const res = store.deleteFolder(b.id);
  assert.deepEqual(res, { movedNotes: 1, movedFolders: 0, parentId: a.id });
  assert.equal(store.get(n.id).folderId, a.id);
  assert.equal(store.getFolder(b.id), null);
  assert.equal(store.deleteFolder('nope'), null);
  store.deleteFolder(a.id);
  assert.equal(store.get(n.id).folderId, null);
  assert.equal(store.getFolder(c.id).parentId, null);
});

test('folders: note updates validate folderId; restore drops a deleted folder; duplicate keeps folder', () => {
  const { store } = makeStore();
  const f = store.createFolder({ name: 'F' });
  const n = store.create({ title: 'n' });
  store.update(n.id, { folderId: f.id });
  assert.equal(store.get(n.id).folderId, f.id);
  assert.equal(store.duplicate(n.id).folderId, f.id);
  store.update(n.id, { folderId: 'missing' });
  assert.equal(store.get(n.id).folderId, null);
  store.update(n.id, { folderId: f.id });
  store.trash(n.id);
  store.folders = store.folders.filter((x) => x.id !== f.id);
  store.restore(n.id);
  assert.equal(store.get(n.id).folderId, null);
  assert.equal(store.create({ title: 'x', folderId: 'ghost' }).folderId, null);
});

test('folders: load repairs cycles, dangling parents, duplicates, and orphaned notes', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({
    folders: [
      { id: 'a', name: 'A', parentId: 'b' },
      { id: 'b', name: 'B', parentId: 'a' },
      { id: 'c', name: 'C', parentId: 'zzz' },
      { id: 'c', name: 'C dup' },
      { id: 'd', name: 'D', parentId: 'd' },
      { id: 'e', name: '', parentId: 'a' },
      'junk',
    ],
    notes: [{ id: 'n1', title: 'n1', folderId: 'gone' }, { id: 'n2', title: 'n2', folderId: 'a' }],
    settings: { expandedFolders: ['a', 'gone', 7] },
  }));
  const store = new Store(dir).load();
  const byId = Object.fromEntries(store.folders.map((f) => [f.id, f]));
  assert.deepEqual(Object.keys(byId).sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(byId.a.parentId === null || byId.b.parentId === null, 'cycle broken');
  assert.equal(byId.c.parentId, null);
  assert.equal(byId.d.parentId, null);
  assert.equal(byId.e.name, 'Untitled folder');
  assert.equal(store.get('n1').folderId, null);
  assert.equal(store.get('n2').folderId, 'a');
  assert.deepEqual(store.getSettings().expandedFolders, ['a']);
  assert.ok(store.folderTree().length >= 1, 'tree renders after repair');
});

test('an unreadable (not corrupt) notes file pauses saving instead of loading a stale backup over it', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'notes.json'));
  const store = new Store(dir).load();
  assert.equal(store.saveBlocked, true);
  assert.ok(store.loadError);
  assert.deepEqual(store.notes, []);
  assert.throws(() => store.create({ title: 'x' }), /Saving is paused/);
  assert.deepEqual(store.notes, [], 'the refused create did not linger');
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('notes.json.corrupt-')), 'not quarantined as corrupt');
});

test('trash, restore, destroy, empty trash, folder ops, and settings roll back when the save fails', () => {
  const { store } = makeStore();
  const a = store.create({ title: 'a' });
  const b = store.create({ title: 'b' });
  const f = store.createFolder({ name: 'F' });
  const g = store.createFolder({ name: 'G', parentId: f.id });
  store.update(a.id, { folderId: g.id });
  store.trash(b.id);
  const snapshot = JSON.stringify(store.serialize());
  store.save = () => { throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' }); };
  assert.throws(() => store.trash(a.id), /EPERM/);
  assert.throws(() => store.restore(b.id), /EPERM/);
  assert.throws(() => store.destroy(b.id), /EPERM/);
  assert.throws(() => store.emptyTrash(), /EPERM/);
  assert.throws(() => store.renameFolder(g.id, 'H'), /EPERM/);
  assert.throws(() => store.moveFolder(g.id, null), /EPERM/);
  assert.throws(() => store.deleteFolder(g.id), /EPERM/);
  assert.throws(() => store.setSettings({ theme: 'dark' }), /EPERM/);
  assert.equal(JSON.stringify(store.serialize()), snapshot, 'memory identical after every failed mutation');
});

test('a failed save during create leaves nothing behind in memory', () => {
  const { store } = makeStore();
  store.create({ title: 'existing' });
  const realSave = store.save.bind(store);
  store.save = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  assert.throws(() => store.create({ title: 'ghost' }), /ENOSPC/);
  assert.throws(() => store.createFolder({ name: 'ghost folder' }), /ENOSPC/);
  store.save = realSave;
  store.setSettings({ theme: 'dark' });
  const reloaded = new Store(store.dir).load();
  assert.deepEqual(reloaded.notes.map((n) => n.title), ['existing']);
  assert.deepEqual(reloaded.folders, []);
});

test('a failed save rolls the note back so the retry really writes', () => {
  const { store } = makeStore();
  const n = store.create({ title: 'orig', body: 'one' });
  const realSave = store.save.bind(store);
  let fail = true;
  store.save = () => { if (fail) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' }); return realSave(); };
  assert.throws(() => store.update(n.id, { body: 'two' }), /EPERM/);
  assert.equal(store.get(n.id).body, 'one', 'memory rolled back');
  fail = false;
  const after = store.update(n.id, { body: 'two' });
  assert.equal(after.body, 'two');
  assert.equal(new Store(store.dir).load().get(n.id).body, 'two', 'retry reached disk');
});

test('export and import markdown', () => {
  const { store } = makeStore();
  const a = store.create({ title: 'Re: plan?', body: 'body', tags: ['x'] });
  const out = store.exportNote(a.id);
  assert.equal(out.filename, 'Re plan.md');
  assert.equal(out.content, '# Re: plan?\n\nbody\n\nTags: #x\n');
  const imported = store.importMarkdown('other.md', '# Imported\n\ntext\n');
  assert.equal(imported.title, 'Imported');
  assert.equal(store.list().length, 2);
  const all = JSON.parse(store.exportAll());
  assert.equal(all.notes.length, 2);
  assert.equal(store.exportNote('nope'), null);
});

test('a note keeps its compile options across a reload, and bad values fall back to the defaults', () => {
  const { store } = makeStore();
  const n = store.create({ title: 'paper.tex', body: 'x' });
  assert.equal(n.texOptions, undefined);
  assert.equal(store.setTexOptions('nope', { engine: 'xelatex' }), null);
  store.setTexOptions(n.id, { engine: 'xelatex' });
  store.setTexOptions(n.id, { haltOnError: true, engine: 'context', compileOnSave: 'yes' });
  assert.deepEqual(store.get(n.id).texOptions, { engine: 'xelatex', haltOnError: true, compileOnSave: false }, 'an unknown engine and a non-boolean are ignored');
  store.setTexOptions(n.id, { engine: 'lualatex' });
  store.save();
  assert.deepEqual(new Store(store.dir).load().get(n.id).texOptions, { engine: 'lualatex', haltOnError: true, compileOnSave: false });
  const before = store.get(n.id).updatedAt;
  store.setTexOptions(n.id, { engine: 'lualatex' });
  assert.equal(store.get(n.id).updatedAt, before, 'no change, no write');
});
