'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Store } = require('../../src/store.mts');
const { tmpDir } = require('../helpers/tmp');
const { rng } = require('../helpers/rng');
const F = require('../../src/files.mts');

const diskFull = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (e.isDirectory()) { out[rel + path.sep] = ''; walk(p); } else out[rel] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

const library = (store) => JSON.parse(JSON.stringify({ notes: store.notes, folders: store.folders, vaults: store.vaults }));

function homeStore() {
  let t = 1_000_000;
  const store = new Store(tmpDir('notes-home-data-'), { now: () => (t += 1000) }).load();
  const dir = tmpDir('notes-home-');
  const home = store.addHomeVault(dir);
  const read = (...p) => fs.readFileSync(path.join(dir, ...p), 'utf8');
  const has = (...p) => fs.existsSync(path.join(dir, ...p));
  return { store, dir, home, read, has };
}

test('a note with no folder becomes a Markdown file at the top of the notes folder, named by its first line', () => {
  const { store, read, has, home } = homeStore();
  const n = store.create({ body: '# Shopping\n- eggs\n', tags: 'food' });
  assert.equal(n.vaultId, home.id);
  assert.equal(n.folderId, null);
  assert.equal(n.title, '');
  assert.equal(path.basename(n.filePath), 'Shopping.md');
  assert.equal(read('Shopping.md'), '---\ntags:\n  - food\n---\n# Shopping\n- eggs\n');
  assert.deepEqual(n.tags, ['food']);
  assert.equal(store.publicNote(n).home, true);
  assert.equal(store.rows()[0].home, true);
  store.update(n.id, { body: n.body.replace('# Shopping', '# Groceries') });
  assert.ok(has('Groceries.md') && !has('Shopping.md'), 'the file follows the first line');
  assert.equal(store.get(n.id).title, '');
});

test('an explicit title names the file, and a numbered name does not keep moving', () => {
  const { store, has } = homeStore();
  const a = store.create({ title: 'Plan', body: 'one' });
  const b = store.create({ title: 'Plan', body: 'two' });
  assert.equal(a.title, 'Plan');
  assert.equal(b.title, 'Plan', 'the title is kept; the file name is numbered');
  assert.equal(path.basename(b.filePath), 'Plan 2.md');
  store.update(b.id, { body: 'two, edited', title: 'Plan' });
  store.update(b.id, { body: 'two, edited again' });
  assert.equal(path.basename(store.get(b.id).filePath), 'Plan 2.md');
  store.update(a.id, { title: 'Trip' });
  assert.ok(has('Trip.md') && !has('Plan.md'));
  assert.equal(store.get(a.id).title, 'Trip');
  const c = store.create({ body: '' });
  const d = store.create({ body: '' });
  store.update(d.id, { body: '' });
  assert.equal(path.basename(store.get(c.id).filePath), 'Untitled.md');
  assert.equal(path.basename(store.get(d.id).filePath), 'Untitled 2.md');
});

test('top-level folders are directories in the notes folder and look like plain folders', () => {
  const { store, dir, has } = homeStore();
  const work = store.createFolder({ name: 'Work: 2026' });
  assert.equal(work.parentId, null);
  assert.equal(work.dirPath, path.join(dir, 'Work 2026'));
  const sub = store.createFolder({ name: 'Ideas', parentId: work.id });
  const n = store.create({ title: 'Inside', body: 'x', folderId: sub.id });
  assert.ok(has('Work 2026', 'Ideas', 'Inside.md'));
  const node = store.folderTree().find((f) => f.id === work.id);
  assert.equal(node.vaultId, null);
  assert.equal(node.isVaultRoot, false);
  store.renameFolder(work.id, 'Job');
  assert.ok(has('Job', 'Ideas', 'Inside.md'));
  assert.equal(store.get(n.id).filePath, path.join(dir, 'Job', 'Ideas', 'Inside.md'));
  assert.deepEqual(store.moveFolder(sub.id, null), { folder: sub });
  assert.ok(has('Ideas', 'Inside.md'));
  assert.equal(sub.parentId, null);
  store.deleteFolder(sub.id);
  assert.ok(has('Inside.md'));
  assert.equal(store.get(n.id).folderId, null);
  assert.equal(store.removeVault(store.homeVault().id), false);
});

test('a note moves between the top and folders, and from the notes folder into another vault', async () => {
  const { store, has } = homeStore();
  const f = store.createFolder({ name: 'F' });
  const n = store.create({ title: 'Move me', body: 'b' });
  store.update(n.id, { folderId: f.id });
  assert.ok(has('F', 'Move me.md'));
  store.update(n.id, { folderId: null });
  assert.ok(has('Move me.md'));
  assert.equal(store.get(n.id).folderId, null);
  const other = tmpDir('notes-home-other-');
  const v = store.addVault({ path: other });
  await store.scanVault(v.id);
  store.update(n.id, { folderId: store.vaultRootFolder(v.id).id });
  assert.ok(fs.existsSync(path.join(other, 'Move me.md')) && !has('Move me.md'));
  assert.equal(store.get(n.id).vaultId, v.id);
  assert.throws(() => store.update(n.id, { folderId: null }), /only move within its vault/);
});

test('locking writes an encrypted .mdlock file and removes the plain one; unlocking writes it back', () => {
  const { store, dir, read, has } = homeStore();
  const n = store.create({ body: 'secret first line\nmore', tags: 'private' });
  store.lockNote(n.id, 'pw');
  const locked = store.get(n.id);
  assert.equal(path.basename(locked.filePath), 'Locked note.mdlock', 'a derived title does not leak into the name');
  assert.ok(!has('secret first line.md'));
  const sealed = read('Locked note.mdlock');
  assert.ok(!sealed.includes('secret'), 'no plaintext in the file');
  assert.deepEqual(JSON.parse(sealed).tags, ['private']);
  store.relock(n.id);
  assert.throws(() => store.update(n.id, { body: 'secret changed' }), /locked/);
  assert.equal(read('Locked note.mdlock'), sealed, 'a locked note without its key cannot be written');
  store.unlockNote(n.id, 'pw');
  store.update(n.id, { body: 'secret changed while unlocked' });
  const resealed = read('Locked note.mdlock');
  assert.notEqual(resealed, sealed);
  assert.ok(!resealed.includes('secret'));
  store.update(n.id, { tags: 'private, two' });
  assert.deepEqual(JSON.parse(read('Locked note.mdlock')).tags, ['private', 'two']);
  store.removeLock(n.id, 'pw');
  const open = store.get(n.id);
  assert.equal(path.basename(open.filePath), 'secret changed while unlocked.md');
  assert.ok(!fs.existsSync(path.join(dir, 'Locked note.mdlock')));
  assert.equal(read('secret changed while unlocked.md'), '---\ntags:\n  - private\n  - two\n---\nsecret changed while unlocked');
  const titled = store.create({ title: 'Diary', body: 'x' });
  store.lockNote(titled.id, 'pw');
  assert.ok(has('Diary.mdlock'));
});

test('a scan of the notes folder maps its top to no folder, reads .mdlock files, and keeps derived titles empty', async () => {
  const { store, dir, home } = homeStore();
  const n = store.create({ body: '# Hello\nworld' });
  fs.mkdirSync(path.join(dir, 'Sub'));
  fs.writeFileSync(path.join(dir, 'Sub', 'Outside.md'), 'Written elsewhere\n');
  fs.writeFileSync(path.join(dir, 'Named.md'), 'A different first line\n');
  const locked = store.create({ body: 'to lock' });
  store.lockNote(locked.id, 'pw');
  fs.copyFileSync(store.get(locked.id).filePath, path.join(dir, 'Copied.mdlock'));
  await store.scanVault(home.id);
  const sub = store.folders.find((f) => f.name === 'Sub');
  assert.equal(sub.parentId, null);
  assert.equal(sub.vaultId, home.id);
  const outside = store.notes.find((x) => x.filePath === path.join(dir, 'Sub', 'Outside.md'));
  assert.equal(outside.folderId, sub.id);
  assert.equal(outside.title, 'Outside');
  assert.equal(store.notes.find((x) => x.filePath === path.join(dir, 'Named.md')).title, 'Named');
  assert.equal(store.get(n.id).folderId, null);
  const copied = store.notes.find((x) => x.filePath === path.join(dir, 'Copied.mdlock'));
  assert.ok(copied.lock && copied.body === '');
  assert.equal(store.notes.length, 5);
});

test('trash and restore keep a note at the top of the notes folder', () => {
  const { store, has } = homeStore();
  const n = store.create({ title: 'Bin me', body: 'x' });
  store.trash(n.id);
  assert.ok(has('.trash', 'Bin me.md') && !has('Bin me.md'));
  store.restore(n.id);
  assert.ok(has('Bin me.md'));
  assert.equal(store.get(n.id).folderId, null);
});

test('a note in the notes folder splits into a book of page files, and the split can be undone', () => {
  const { store, has, read } = homeStore();
  const n = store.create({ title: 'Guide', body: '---\ntags: [doc]\n---\n# Guide\n## One\nfirst\n## Two\nsecond\n' });
  const r = store.splitIntoBook(n.id, {});
  assert.equal(r.originalTrashed, true);
  assert.ok(has('Guide', 'One.md') && has('Guide', 'Two.md'));
  assert.match(read('Guide', 'One.md'), /^---\ntags:\n {2}- doc\n---\n/);
  assert.ok(has('.trash', 'Guide.md') && !has('Guide.md'));
  assert.equal(r.folder.parentId, null);
  store.undoSplit(r.folder.id, r.pageIds, n.id);
  assert.ok(!has('Guide'), 'the book folder is gone');
  assert.ok(has('Guide.md'));
  assert.equal(store.get(n.id).trashedAt, null);
});

test('duplicating a note gives a titled copy, and a linked file can sit in a folder of the notes folder', () => {
  const { store, has } = homeStore();
  const n = store.create({ body: 'Recipe\nflour' });
  const copy = store.duplicate(n.id);
  assert.equal(copy.title, 'Recipe (copy)');
  assert.ok(has('Recipe (copy).md'));
  const f = store.createFolder({ name: 'Linked' });
  const outside = path.join(tmpDir('notes-home-linked-'), 'agent.md');
  fs.writeFileSync(outside, 'agent');
  const linked = store.create({ title: 'agent.md', body: 'agent', filePath: outside, fileKind: 'text' });
  store.update(linked.id, { folderId: f.id });
  assert.equal(store.get(linked.id).folderId, f.id);
  assert.equal(store.get(linked.id).filePath, outside, 'the linked file stays where it is');
});

test('review fixes: an outside edit blocks undoing a split; an explicit retitle to a shorter name works; names read back as before', async () => {
  const { store, has, home } = homeStore();
  const n = store.create({ title: 'Book', body: '# Book\n## One\nfirst\n## Two\nsecond\n' });
  const r = store.splitIntoBook(n.id, {});
  const page = store.get(r.pageIds[0]);
  fs.writeFileSync(page.filePath, 'edited elsewhere\n');
  fs.utimesSync(page.filePath, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.throws(() => store.undoSplit(r.folder.id, r.pageIds, n.id), /edited outside Notes/);
  assert.ok(fs.existsSync(page.filePath), 'the edited page stays');

  const report = store.create({ title: 'Report 2024', body: 'x' });
  store.update(report.id, { title: 'Report' });
  assert.ok(has('Report.md') && !has('Report 2024.md'));

  store.create({ body: 'Same first line' });
  const second = store.create({ body: 'Same first line' });
  const sealed = store.create({ body: 'hidden' });
  store.lockNote(sealed.id, 'pw');
  const again = new Store(store.dir).load();
  await again.scanVault(home.id);
  assert.equal(again.get(second.id).title, '');
  assert.equal(again.get(sealed.id).title, '');
  assert.equal(path.basename(again.get(second.id).filePath), 'Same first line 2.md');
  assert.equal(again.addVault({ path: tmpDir('notes-home-plain-'), home: true }).home, false, 'the page cannot make a second home vault');
  assert.equal(again.homeVault().id, home.id);
});

test('review fixes: an .mdlock file in an ordinary vault is not a note', async () => {
  const { store } = homeStore();
  const other = tmpDir('notes-home-plainvault-');
  fs.writeFileSync(path.join(other, 'Stray.mdlock'), JSON.stringify({ notesLock: 1, tags: [], lock: { v: 1, kdf: 'scrypt', N: 16384, salt: 'AA==', iv: 'AA==', tag: 'AA==', ct: 'AA==' } }));
  fs.writeFileSync(path.join(other, 'Real.md'), 'real');
  const v = store.addVault({ path: other });
  await store.scanVault(v.id);
  assert.deepEqual(store.notes.filter((n) => n.vaultId === v.id).map((n) => path.basename(n.filePath)), ['Real.md']);
});

test('re-sending a title that collides keeps the numbered name instead of moving the file each save', () => {
  const { store, has } = homeStore();
  store.create({ title: 'Plan', body: 'a' });
  const b = store.create({ title: 'Plan', body: 'b' });
  for (const body of ['b1', 'b2', 'b3']) store.update(b.id, { title: 'Plan', body });
  assert.equal(path.basename(store.get(b.id).filePath), 'Plan 2.md');
  assert.ok(!has('Plan 3.md'));
});

test('deleting a live note forever removes its file, so the next scan does not bring it back', async () => {
  const { store, home, has } = homeStore();
  const plain = store.create({ title: 'Plain', body: 'x' });
  const tagged = store.create({ title: 'Tagged', body: 'x', tags: ['t'] });
  const kept = store.create({ title: 'Kept', body: 'x' });
  assert.equal(store.destroy(plain.id), true);
  assert.equal(store.destroy(tagged.id), true);
  assert.equal(has('Plain.md') || has('Tagged.md'), false);
  assert.equal(has('Kept.md'), true, 'other notes keep their files');
  await store.scanVault(home.id);
  assert.deepEqual(store.notes.map((n) => n.id), [kept.id]);
});

test('deleting a note forever leaves a linked file outside the vaults alone', () => {
  const { store } = homeStore();
  const outside = path.join(tmpDir('notes-home-linked-'), 'Linked.md');
  fs.writeFileSync(outside, 'mine\n');
  const linked = store.create({ title: 'Linked', body: 'mine\n', filePath: outside });
  assert.equal(linked.vaultId, null);
  assert.equal(store.destroy(linked.id), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine\n');
});

test('deleting a live note forever whose file is already gone still drops it', () => {
  const { store, dir } = homeStore();
  const n = store.create({ title: 'Gone', body: 'x' });
  fs.rmSync(path.join(dir, 'Gone.md'));
  assert.equal(store.destroy(n.id), true);
  assert.equal(store.get(n.id), null);
});

test('on a Mac a note whose file went to the Trash comes back from it, and is forgotten once the Trash is emptied', { skip: process.platform !== 'darwin' && 'the Trash paths are macOS paths' }, () => {
  const { store, has } = homeStore();
  const trash = path.join(tmpDir('notes-home-trash-'), '.Trash');
  fs.mkdirSync(trash);
  const n = store.create({ title: 'Bin me', body: 'x' });
  const from = n.filePath;
  const binPath = path.join(trash, 'Bin me.md');
  fs.renameSync(from, binPath);
  store.trash(n.id, { recycled: true, from, binPath });
  assert.equal(store.get(n.id).filePath, binPath);
  assert.ok(store.get(n.id).trashedAt);

  store.restore(n.id);
  assert.ok(has('Bin me.md'));
  assert.ok(!fs.existsSync(binPath));
  assert.ok(!store.get(n.id).trashedAt);

  const back = store.get(n.id).filePath;
  fs.renameSync(back, binPath);
  store.trash(n.id, { recycled: true, from: back, binPath });
  fs.rmSync(binPath);
  assert.equal(store.forgetEmptiedBin(), 1);
  assert.ok(!store.get(n.id));
});

test('on a Mac, restoring from a Trash Notes may no longer open says so, and keeps the note in the trash', { skip: process.platform !== 'darwin' && 'the Trash paths are macOS paths' }, () => {
  const { store } = homeStore();
  const trash = path.join(tmpDir('notes-home-trash-'), '.Trash');
  fs.mkdirSync(trash);
  const n = store.create({ title: 'Locked away', body: 'x' });
  const from = n.filePath;
  const binPath = path.join(trash, 'Locked away.md');
  fs.renameSync(from, binPath);
  store.trash(n.id, { recycled: true, from, binPath });
  fs.chmodSync(trash, 0o000);
  try {
    assert.throws(() => store.restore(n.id), (err) => err.code === 'EACCES' && /cannot open the Trash/.test(err.message));
    assert.ok(store.get(n.id).trashedAt);
    assert.equal(store.forgetEmptiedBin(), 0, 'a Trash Notes cannot open is not an emptied one');
  } finally {
    fs.chmodSync(trash, 0o755);
  }
});

test('a folder rename whose save fails puts its directory back, and so does every other file step of a failed save', async () => {
  const { store, dir, home } = homeStore();
  const work = store.createFolder({ name: 'Work' });
  const deep = store.createFolder({ name: 'Deep', parentId: work.id });
  const plan = store.create({ title: 'Plan', body: 'plan text\n', folderId: work.id });
  const ideas = store.create({ body: '# Ideas\none\n# More\ntwo\n', folderId: deep.id });
  const loose = store.create({ body: '# Loose\n' });
  store.trash(loose.id);
  const disk = tree(dir);
  const before = library(store);
  const realSave = store.save.bind(store);
  store.save = () => { throw diskFull(); };
  const attempts = {
    'rename a folder': () => store.renameFolder(work.id, 'Projects'),
    'move a folder': () => store.moveFolder(deep.id, null),
    'place a folder': () => store.placeFolder(deep.id, null, null),
    'delete a folder': () => store.deleteFolder(work.id),
    'make a folder': () => store.createFolder({ name: 'New', parentId: deep.id }),
    'make a note': () => store.create({ title: 'Fresh', body: 'x', folderId: deep.id }),
    'make a web link': () => store.createWebLink('http://localhost:5173', work.id),
    'edit a note': () => store.update(plan.id, { body: 'changed\n' }),
    'retitle a note': () => store.update(plan.id, { title: 'Renamed' }),
    'move a note': () => store.update(ideas.id, { folderId: null }),
    'trash a note': () => store.trash(plan.id),
    'restore a note': () => store.restore(loose.id),
    'lock a note': () => store.lockNote(plan.id, 'pw'),
    'split a note': () => store.splitIntoBook(ideas.id),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    assert.throws(attempt, /ENOSPC/, name);
    assert.deepEqual(tree(dir), disk, name + ': the files are as before');
    assert.deepEqual(library(store), before, name + ': the library is as before');
  }
  store.save = realSave;
  const again = new Store(store.dir).load();
  assert.deepEqual(library(again), before);
  const scan = await again.scanVault(home.id);
  assert.deepEqual([scan.added, scan.removed, scan.updated], [0, 0, 0]);
});

test('an undo never moves a file onto a path taken since, and a step that cannot be undone keeps the new state for a full save', () => {
  const { store, dir } = homeStore();
  const work = store.createFolder({ name: 'Work' });
  const plan = store.create({ title: 'Plan', body: 'plan text\n', folderId: work.id });
  const realSave = store.save.bind(store);
  store.save = () => { fs.mkdirSync(path.join(dir, 'Work')); throw diskFull(); };
  assert.throws(() => store.renameFolder(work.id, 'Projects'), /ENOSPC/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'Work')), [], 'the directory that took the old name is left alone');
  assert.equal(store.getFolder(work.id).dirPath, path.join(dir, 'Projects'));
  assert.equal(store.getFolder(work.id).name, 'Projects');
  assert.equal(store.get(plan.id).filePath, path.join(dir, 'Projects', 'Plan.md'));
  assert.equal(fs.readFileSync(path.join(dir, 'Projects', 'Plan.md'), 'utf8'), 'plan text\n');
  store.save = () => { fs.writeFileSync(path.join(dir, 'Later', 'dropped in.md'), 'x'); throw diskFull(); };
  assert.throws(() => store.createFolder({ name: 'Later' }), /ENOSPC/);
  const later = store.folders.find((f) => f.name === 'Later');
  assert.ok(later && fs.existsSync(later.dirPath), 'a directory that is no longer empty stays, and so does its folder');
  store.save = realSave;
  store.update(plan.id, { pinned: true });
  const again = new Store(store.dir).load();
  assert.equal(again.getFolder(work.id).dirPath, path.join(dir, 'Projects'), 'the next save wrote the kept state in full');
  assert.equal(again.get(plan.id).filePath, path.join(dir, 'Projects', 'Plan.md'));
  assert.ok(again.getFolder(later.id));
});

test('delete forever keeps the file until the save lands, and puts it back when the save fails', () => {
  const { store, dir } = homeStore();
  const live = store.create({ title: 'Live', body: 'live text\n' });
  const binned = store.create({ title: 'Binned', body: 'binned text\n' });
  store.trash(binned.id);
  const disk = tree(dir);
  const realSave = store.save.bind(store);
  let during = null;
  store.save = () => { during = tree(dir); throw diskFull(); };
  assert.throws(() => store.destroy(live.id), /ENOSPC/);
  assert.equal(during['.Live.md.notes-removed'], 'live text\n', 'the file waits beside its old name while the save runs');
  assert.deepEqual(tree(dir), disk);
  assert.throws(() => store.destroy(binned.id), /ENOSPC/);
  assert.throws(() => store.emptyTrash(), /ENOSPC/);
  assert.deepEqual(tree(dir), disk, 'every file is back where it was');
  assert.ok(store.get(live.id) && store.get(binned.id));
  store.save = realSave;
  assert.equal(store.destroy(live.id), true);
  assert.equal(store.emptyTrash(), 1);
  assert.deepEqual(tree(dir), { ['.trash' + path.sep]: '' }, 'the files are gone and nothing is left beside them');
  assert.deepEqual(new Store(store.dir).load().notes, []);
});

test('a new note file never replaces a file that appears after its name was chosen', (t) => {
  const { store, dir } = homeStore();
  const taken = path.join(dir, 'Plan.md');
  const exists = fs.existsSync;
  let appeared = false;
  t.mock.method(fs, 'existsSync', (p) => {
    if (p !== taken || appeared) return exists(p);
    fs.writeFileSync(taken, 'someone else\n');
    appeared = true;
    return false;
  });
  const n = store.create({ title: 'Plan', body: 'mine\n' });
  assert.equal(fs.readFileSync(taken, 'utf8'), 'someone else\n', 'the file that appeared is untouched');
  assert.equal(path.basename(n.filePath), 'Plan 2.md');
  assert.equal(fs.readFileSync(n.filePath, 'utf8'), 'mine\n');
  assert.equal(store.get(n.id).title, 'Plan');
  t.mock.restoreAll();
  t.mock.method(fs, 'existsSync', (p) => (path.basename(p).startsWith('Report') ? false : exists(p)));
  fs.writeFileSync(path.join(dir, 'Report.md'), 'theirs\n');
  const count = store.notes.length;
  assert.throws(() => store.create({ title: 'Report', body: 'mine\n' }), (err) => err.code === 'EEXIST');
  assert.equal(fs.readFileSync(path.join(dir, 'Report.md'), 'utf8'), 'theirs\n', 'a name that stays taken is never written over');
  assert.equal(store.notes.length, count);
});

test('an edit whose only effect is a file rename under the naming rules is saved', async () => {
  const { store, dir, home } = homeStore();
  fs.writeFileSync(path.join(dir, 'two  spaces.md'), 'spaced\n');
  await store.scanVault(home.id);
  const n = store.notes.find((x) => path.basename(x.filePath) === 'two  spaces.md');
  store.update(n.id, { body: n.body });
  assert.equal(path.basename(store.get(n.id).filePath), 'two spaces.md');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.md')), ['two spaces.md']);
  const again = new Store(store.dir).load();
  assert.equal(again.get(n.id).filePath, path.join(dir, 'two spaces.md'), 'the new path was saved');
});

function caseSensitive(dir) {
  const probe = path.join(dir, 'case-probe');
  fs.writeFileSync(probe, '');
  const sensitive = !fs.existsSync(path.join(dir, 'CASE-PROBE'));
  fs.rmSync(probe);
  return sensitive;
}

test('a case-only rename never replaces a different file or folder', () => {
  const { store, dir } = homeStore();
  const sensitive = caseSensitive(dir);
  const plan = store.create({ title: 'plan', body: 'mine\n' });
  const work = store.createFolder({ name: 'work' });
  if (sensitive) {
    fs.writeFileSync(path.join(dir, 'Plan.md'), 'theirs\n');
    fs.mkdirSync(path.join(dir, 'Work'));
    fs.writeFileSync(path.join(dir, 'Work', 'kept.md'), 'kept\n');
  }
  store.update(plan.id, { title: 'Plan' });
  assert.equal(store.get(plan.id).title, 'Plan');
  assert.equal(fs.readFileSync(store.get(plan.id).filePath, 'utf8'), 'mine\n');
  if (sensitive) {
    assert.equal(fs.readFileSync(path.join(dir, 'Plan.md'), 'utf8'), 'theirs\n', 'the other file is untouched');
    assert.equal(path.basename(store.get(plan.id).filePath), 'Plan 2.md');
  } else assert.equal(path.basename(store.get(plan.id).filePath), 'Plan.md', 'the file is renamed in place');
  store.renameFolder(work.id, 'Work');
  if (sensitive) {
    assert.equal(fs.readFileSync(path.join(dir, 'Work', 'kept.md'), 'utf8'), 'kept\n', 'the other folder is untouched');
    assert.equal(store.getFolder(work.id).dirPath, path.join(dir, 'Work 2'));
  } else {
    assert.equal(store.getFolder(work.id).dirPath, path.join(dir, 'Work'), 'the folder is renamed in place');
    assert.ok(fs.readdirSync(dir).includes('Work'));
  }
});

test('a note file write that fails halfway gets its old bytes back, and a file that cannot be read stops the edit', (t) => {
  const { store } = homeStore();
  const n = store.create({ title: 'Plan', body: 'the old text, long enough to cut short\n' });
  const file = n.filePath;
  const old = fs.readFileSync(file);
  const write = fs.writeFileSync;
  let cut = false;
  t.mock.method(fs, 'writeFileSync', (target, data, ...rest) => {
    if (target !== file || cut) return write(target, data, ...rest);
    cut = true;
    write(target, String(data).slice(0, 5), ...rest);
    throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
  });
  assert.throws(() => store.update(n.id, { body: 'the new text\n' }), /EIO/);
  t.mock.restoreAll();
  assert.ok(cut);
  assert.deepEqual(fs.readFileSync(file), old, 'the old bytes are back');
  assert.equal(store.get(n.id).body, old.toString('utf8'));
  const locked = store.create({ title: 'Locked out', body: 'kept text\n' });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (target === locked.filePath) throw Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' });
    return read(target, ...rest);
  });
  assert.throws(() => store.update(locked.id, { body: 'the new text\n' }), /EACCES/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(locked.filePath, 'utf8'), 'kept text\n', 'a file that could not be read first is not written');
  assert.equal(store.get(locked.id).body, 'kept text\n');
});

const TITLES = ['Plan', 'Plan', 'Report 2024', 'Report', '', 'Meeting: notes?', 'émoji 🎉', '  spaced  out '];
const BODIES = ['# Plan\ntext\n', 'Same first line', '', '---\ntags: [a]\n---\nBody #inline\n', 'one\ntwo\n', 'Report'];
const FOLDER_NAMES = ['Work', 'Ideas', 'Ideas', '.hidden', 'node_modules', 'A: b'];
const OPS = [
  [3, 'create'], [1, 'title'], [1, 'body'], [1, 'move'], [1, 'trash'], [1, 'restore'], [1, 'destroy'],
  [2, 'folder'], [1, 'renameFolder'], [1, 'moveFolder'], [1, 'deleteFolder'], [2, 'failSaves'], [1, 'failFiles'],
];

function randomOp(next) {
  const total = OPS.reduce((sum, [weight]) => sum + weight, 0);
  let roll = next() * total;
  const [, kind] = OPS.find(([weight]) => (roll -= weight) < 0) || OPS[OPS.length - 1];
  return { kind, a: Math.floor(next() * 8), b: Math.floor(next() * 8), c: next() < 0.5 ? null : Math.floor(next() * 8), on: next() < 0.5 };
}

function runOp(store, faults, op) {
  const pick = (list, i) => (list.length ? list[i % list.length] : undefined);
  const note = () => pick(store.notes, op.a)?.id;
  const live = () => pick(store.notes.filter((n) => !n.trashedAt), op.a)?.id;
  const folder = (i) => (i === null ? null : pick(store.folders, i)?.id ?? null);
  const run = {
    create: () => store.create({ title: pick(TITLES, op.a), body: pick(BODIES, op.b), folderId: folder(op.c) }),
    title: () => store.update(live(), { title: pick(TITLES, op.b) }),
    body: () => store.update(live(), { body: pick(BODIES, op.b) }),
    move: () => store.update(live(), { folderId: folder(op.c) }),
    trash: () => store.trash(live()),
    restore: () => store.restore(note()),
    destroy: () => store.destroy(note()),
    folder: () => store.createFolder({ name: pick(FOLDER_NAMES, op.a), parentId: folder(op.c) }),
    renameFolder: () => store.renameFolder(folder(op.a), pick(FOLDER_NAMES, op.b)),
    moveFolder: () => store.moveFolder(folder(op.a), folder(op.c)),
    deleteFolder: () => store.deleteFolder(folder(op.a)),
    failSaves: () => { faults.saves = op.on; },
    failFiles: () => { faults.files = op.on; },
  };
  try { run[op.kind](); } catch (_) {  }
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? [p].concat(walk(p)) : [p];
  });
}

test('whatever saves and file writes fail, the files on disk and the saved library still agree (seeded)', async (t) => {
  const faults = { saves: false, files: false, dir: '' };
  const refused = () => Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
  const inHome = (p) => faults.files && typeof p === 'string' && p.startsWith(faults.dir + path.sep);
  const write = fs.writeFileSync;
  const open = fs.openSync;
  t.mock.method(fs, 'writeFileSync', (p, ...rest) => { if (inHome(p)) throw refused(); return write(p, ...rest); });
  t.mock.method(fs, 'openSync', (p, flags, ...rest) => { if (inHome(p) && String(flags).includes('w')) throw refused(); return open(p, flags, ...rest); });
  for (let seed = 1; seed <= 300; seed++) {
    const next = rng(seed);
    const ops = Array.from({ length: 1 + Math.floor(next() * 24) }, () => randomOp(next));
    const { store, dir, home } = homeStore();
    const save = store.save.bind(store);
    store.save = (change) => { if (faults.saves) throw diskFull(); return save(change); };
    Object.assign(faults, { saves: false, files: false, dir });
    for (const op of ops) runOp(store, faults, op);
    Object.assign(faults, { saves: false, files: false });
    const at = 'seed ' + seed + ': ' + JSON.stringify(ops);
    for (const n of store.notes) {
      assert.ok(n.filePath && fs.statSync(n.filePath).isFile(), at + ': ' + n.id + ' has its file');
      if (!n.lock) assert.equal(F.readText(n.filePath).body, n.body, at + ': ' + n.filePath + ' holds its text');
    }
    const again = new Store(store.dir).load();
    assert.deepEqual(library(again), library(store), at + ': what was saved is what the store holds');
    const scan = await again.scanVault(home.id);
    assert.deepEqual([scan.added, scan.removed, scan.updated], [0, 0, 0], at + ': a rescan finds nothing to change');
    const stray = walk(dir).filter((p) => p.includes('notes-removed') || p.endsWith('.tmp') || p.endsWith('.partial'));
    assert.deepEqual(stray, [], at + ': nothing is left behind');
  }
});
