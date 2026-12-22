'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Store } = require('../../src/store.mts');
const { VaultManager } = require('../../src/vaults.mts');

let gitAvailable = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch (_) { gitAvailable = false; }
const { tmpDir } = require('../helpers/tmp');
const tmp = () => tmpDir('notes-vault-');
const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

function makeVaultDir() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'Projects', 'Deep'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.obsidian'));
  fs.writeFileSync(path.join(dir, 'Inbox.md'), '# Inbox\n\nhello\n');
  fs.writeFileSync(path.join(dir, 'Projects', 'Plan.md'), 'plan\n');
  fs.writeFileSync(path.join(dir, 'Projects', 'Deep', 'notes.txt'), 'deep\n');
  fs.writeFileSync(path.join(dir, 'Projects', 'image.png'), Buffer.from([0x89, 0x50]));
  fs.writeFileSync(path.join(dir, '.obsidian', 'app.json'), '{}');
  return dir;
}

test('scanVault mirrors directories as folders and text files as notes, skipping hidden dirs and non-text', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir, name: 'Vault' });
  const r = await store.scanVault(v.id);
  assert.equal(r.added, 3);
  const root = store.vaultRootFolder(v.id);
  assert.equal(root.name, 'Vault');
  const tree = store.folderTree();
  const vaultNode = tree.find((f) => f.id === root.id);
  assert.deepEqual(vaultNode.children.map((c) => c.name), ['Projects']);
  assert.deepEqual(vaultNode.children[0].children.map((c) => c.name), ['Deep']);
  const titles = store.list({ folderId: root.id }).map((n) => n.title);
  assert.deepEqual(titles, ['Inbox']);
  const deep = store.notes.find((n) => n.title === 'notes');
  assert.equal(deep.vaultId, v.id);
  assert.equal(deep.fileKind, 'text');
  const r2 = await store.scanVault(v.id);
  assert.deepEqual([r2.added, r2.updated, r2.removed], [0, 0, 0]);
  fs.writeFileSync(path.join(dir, 'New.md'), 'new\n');
  fs.rmSync(path.join(dir, 'Projects', 'Plan.md'));
  const r3 = await store.scanVault(v.id);
  assert.equal(r3.added, 1);
  assert.equal(r3.removed, 1);
  assert.ok(store.notes.some((n) => n.title === 'New'));
  assert.ok(!store.notes.some((n) => n.title === 'Plan'));
});

test('vault notes: create writes a file, rename renames it, move moves it, trash/restore/destroy use .trash', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const root = store.vaultRootFolder(v.id);
  const projects = store.folders.find((f) => f.name === 'Projects');

  const n = store.createVaultNote(root.id, { title: 'Meeting: notes?', body: 'agenda\n' });
  assert.equal(n.title, 'Meeting notes');
  assert.ok(fs.existsSync(path.join(dir, 'Meeting notes.md')));
  const n2 = store.createVaultNote(root.id, { title: 'Meeting notes' });
  assert.equal(n2.title, 'Meeting notes 2', 'clash gets a suffix');

  store.update(n.id, { title: 'Renamed' });
  assert.ok(fs.existsSync(path.join(dir, 'Renamed.md')) && !fs.existsSync(path.join(dir, 'Meeting notes.md')));
  store.update(n.id, { body: 'agenda\nitem\n' });
  assert.equal(fs.readFileSync(path.join(dir, 'Renamed.md'), 'utf8'), 'agenda\nitem\n');

  store.update(n.id, { folderId: projects.id });
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Renamed.md')));
  assert.equal(store.get(n.id).folderId, projects.id);
  assert.throws(() => store.update(n.id, { folderId: null }), /within its vault/);

  store.trash(n.id);
  assert.ok(fs.existsSync(path.join(dir, '.trash', 'Renamed.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'Projects', 'Renamed.md')));
  store.restore(n.id);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Renamed.md')));
  store.trash(n.id);
  store.destroy(n.id);
  assert.ok(!fs.existsSync(path.join(dir, '.trash', 'Renamed.md')), 'delete forever removes the file');
  assert.equal(store.get(n.id), null);

  const sub = store.createFolder({ name: 'Ideas', parentId: root.id });
  assert.ok(fs.existsSync(path.join(dir, 'Ideas')));
  const inSub = store.createVaultNote(sub.id, { title: 'One' });
  store.renameFolder(sub.id, 'Thoughts');
  assert.ok(fs.existsSync(path.join(dir, 'Thoughts', 'One.md')));
  assert.equal(store.get(inSub.id).filePath, path.join(dir, 'Thoughts', 'One.md'));
  assert.ok(store.moveFolder(sub.id, projects.id).folder);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Thoughts', 'One.md')));
  assert.equal(store.get(inSub.id).filePath, path.join(dir, 'Projects', 'Thoughts', 'One.md'));
  store.deleteFolder(sub.id);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'One.md')), 'contents lifted to the parent directory');
  assert.ok(!fs.existsSync(path.join(dir, 'Projects', 'Thoughts')));
  assert.equal(store.get(inSub.id).folderId, projects.id);
  assert.ok(store.deleteFolder(root.id).error, 'vault root is removed via removeVault');

  store.removeVault(v.id);
  assert.equal(store.notes.filter((x) => x.vaultId === v.id).length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'Inbox.md')), 'files untouched by removing the vault');
});

test('vault trash survives a restart, restores to the original folder, and a plain note dropped into a vault becomes a file', async () => {
  const dir = makeVaultDir();
  const dataDir = tmp();
  let store = new Store(dataDir).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const projects = store.folders.find((f) => f.name === 'Projects');
  const plan = store.notes.find((n) => n.title === 'Plan');
  store.trash(plan.id);
  assert.ok(fs.existsSync(path.join(dir, '.trash', 'Plan.md')));
  store = new Store(dataDir).load();
  const reloaded = store.get(plan.id);
  assert.ok(reloaded.trashedFrom, 'origin path persisted');
  store.restore(plan.id);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Plan.md')), 'restored to its original directory, not left in .trash');
  assert.equal(store.get(plan.id).folderId, projects.id);
  assert.equal(store.get(plan.id).trashedFrom, undefined);
  const deep = store.notes.find((n) => n.title === 'notes');
  const deepFolder = store.getFolder(deep.folderId);
  store.trash(deep.id);
  store.deleteFolder(deepFolder.id);
  store.restore(deep.id);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'notes.txt')), 'restored into the parent after its folder was deleted');
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  store.trash(inbox.id);
  delete store.get(inbox.id).trashedFrom;
  store.restore(inbox.id);
  assert.ok(fs.existsSync(path.join(dir, 'Inbox.md')));
  const plain = store.create({ title: 'Loose idea', body: 'loose\n' });
  store.update(plain.id, { folderId: projects.id });
  const after = store.get(plain.id);
  assert.equal(after.vaultId, v.id);
  assert.equal(after.filePath, path.join(dir, 'Projects', 'Loose idea.md'));
  assert.equal(fs.readFileSync(after.filePath, 'utf8'), 'loose\n');
  fs.renameSync(path.join(dir, 'Inbox.md'), path.join(dir, 'Inbox.md.tmp'));
  const r = await store.scanVault(v.id, { allowRemovals: false });
  assert.equal(r.removed, 0);
  assert.ok(store.get(inbox.id), 'kept during a transient absence');
  fs.renameSync(path.join(dir, 'Inbox.md.tmp'), path.join(dir, 'Inbox.md'));
});

test('VaultManager syncs with a bare remote: commit, push, pull from another clone, conflict leaves work intact', { skip: !gitAvailable && 'git not installed' }, async () => {
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const a = tmp();
  execFileSync('git', ['clone', '-q', bare, path.join(a, 'v')]);
  const aDir = path.join(a, 'v');
  fs.writeFileSync(path.join(aDir, 'Start.md'), 'start\n');
  git(aDir, ['add', '-A']); git(aDir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']); git(aDir, ['push', '-q', '-u', 'origin', 'main']);

  const store = new Store(tmp()).load();
  const v = store.addVault({ path: aDir, remote: bare, autoSync: false });
  const changes = [];
  const vm = new VaultManager(store, { debounceMs: 50, rescanDebounceMs: 50, onChange: (id, s) => changes.push(s) });
  await vm.open(v.id, { pull: false });
  assert.ok(vm.statusOf(v.id).isRepo);
  assert.equal(vm.statusOf(v.id).branch, 'main');
  assert.ok(store.notes.some((n) => n.title === 'Start'));

  const root = store.vaultRootFolder(v.id);
  store.createVaultNote(root.id, { title: 'Local', body: 'local\n' });
  const r1 = await vm.sync(v.id, 'test');
  assert.deepEqual(r1, { ok: true, reason: 'test' });
  assert.equal(git(bare, ['rev-list', '--count', 'main']), '2');
  assert.equal(vm.statusOf(v.id).dirty, false);

  const b = tmp();
  execFileSync('git', ['clone', '-q', bare, path.join(b, 'v')]);
  const bDir = path.join(b, 'v');
  fs.writeFileSync(path.join(bDir, 'Remote.md'), 'from b\n');
  git(bDir, ['add', '-A']); git(bDir, ['-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-q', '-m', 'b']); git(bDir, ['push', '-q']);
  const r2 = await vm.sync(v.id, 'test');
  assert.equal(r2.ok, true);
  assert.ok(fs.existsSync(path.join(aDir, 'Remote.md')));
  assert.ok(store.notes.some((n) => n.title === 'Remote'), 'pulled file became a note');

  const first = vm.sync(v.id, 'first');
  fs.writeFileSync(path.join(bDir, 'Second.md'), 'second\n');
  git(bDir, ['add', '-A']); git(bDir, ['-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-q', '-m', 'b-second']); git(bDir, ['push', '-q']);
  const second = vm.sync(v.id, 'second');
  const [f1, s2] = await Promise.all([first, second]);
  assert.equal(f1.ok, true); assert.equal(f1.reason, 'first');
  assert.equal(s2.ok, true); assert.equal(s2.reason, 'second', 'queued caller got a fresh run');
  assert.ok(store.notes.some((n) => n.title === 'Second'), 'change pushed mid-sync was pulled');

  fs.writeFileSync(path.join(bDir, 'Start.md'), 'b version\n');
  git(bDir, ['add', '-A']); git(bDir, ['-c', 'user.name=b', '-c', 'user.email=b@b', 'commit', '-q', '-m', 'b2']); git(bDir, ['push', '-q']);
  fs.writeFileSync(path.join(aDir, 'Start.md'), 'a version\n');
  const r3 = await vm.sync(v.id, 'test');
  assert.equal(r3.ok, false);
  assert.match(r3.error, /Conflicting|conflict/i);
  assert.equal(fs.readFileSync(path.join(aDir, 'Start.md'), 'utf8').replace(/\r\n/g, '\n'), 'a version\n', 'local work kept (git autocrlf may change line endings)');
  assert.ok(!fs.existsSync(path.join(aDir, '.git', 'rebase-merge')), 'no rebase left in progress');
  assert.match(vm.statusOf(v.id).lastError || '', /pull/);
  vm.closeAll();
});

test('initRepo turns a plain folder into a repository with a remote and ignores .trash', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = makeVaultDir();
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir, autoSync: false });
  const vm = new VaultManager(store, { debounceMs: 50 });
  await vm.open(v.id, { pull: false });
  assert.equal(vm.statusOf(v.id).isRepo, false);
  const r = await vm.initRepo(v.id, bare);
  assert.equal(r.ok, true);
  assert.equal(vm.statusOf(v.id).isRepo, true);
  assert.equal(store.getVault(v.id).remote, bare);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /\.trash/);
  const s = await vm.sync(v.id, 'test');
  assert.equal(s.ok, true);
  assert.equal(git(bare, ['rev-list', '--count', 'main']), '1');
  vm.closeAll();
});

test('vault scan: an unavailable folder removes nothing; an external rename keeps the note; one bad file does not stop the scan; trash/delete only touch .trash', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const plan = store.notes.find((n) => n.title === 'Plan');
  store.update(plan.id, { tags: 'keep', pinned: true });
  fs.renameSync(path.join(dir, 'Projects', 'Plan.md'), path.join(dir, 'Projects', 'Roadmap.md'));
  const r1 = await store.scanVault(v.id);
  assert.equal(r1.removed, 0);
  const same = store.get(plan.id);
  assert.equal(same.title, 'Roadmap');
  assert.deepEqual(same.tags, ['keep']);
  assert.equal(same.pinned, true);
  fs.writeFileSync(path.join(dir, 'Inbox.md'), Buffer.from([0xff, 0xfe, 0x41]));
  fs.writeFileSync(path.join(dir, 'New.md'), 'new\n');
  const r2 = await store.scanVault(v.id);
  assert.equal(r2.added, 1, 'the new file after the bad one was still linked');
  const away = dir + '-away';
  fs.renameSync(dir, away);
  const r3 = await store.scanVault(v.id);
  assert.equal(r3.unavailable, true);
  assert.ok(store.notes.some((n) => n.id === plan.id), 'notes kept while the folder is away');
  fs.renameSync(away, dir);
  assert.throws(() => store.addVault({ path: path.join(dir, 'Projects') }), /overlaps/);
  const deep = store.notes.find((n) => n.title === 'notes');
  store.trash(deep.id);
  assert.ok(fs.existsSync(path.join(dir, '.trash', 'notes.txt')));
  deep.filePath = path.join(dir, 'Projects', 'Roadmap.md');
  store.destroy(deep.id);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Roadmap.md')), 'live file untouched');
});

test('no vault and no notes folder may sit inside a vault or hold one', () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const projects = store.addVault({ path: path.join(dir, 'Projects'), name: 'Projects' });
  const overlaps = { code: 'EOVERLAP', message: /overlaps the vault "Projects"/ };
  assert.throws(() => store.addVault({ path: dir }), overlaps, 'a folder holding a vault');
  assert.throws(() => store.addVault({ path: path.join(dir, 'Projects', 'Deep') }), overlaps, 'a folder inside a vault');
  const homeInside = path.join(dir, 'Projects', 'Deep', 'Home');
  assert.throws(() => store.addHomeVault(homeInside), overlaps);
  assert.equal(fs.existsSync(homeInside), false, 'a refused notes folder is not created');
  assert.throws(() => store.moveIntoHome(dir), overlaps);
  assert.equal(store.addVault({ path: path.join(dir, 'Projects') }).id, projects.id, 'the same folder again is the same vault');
  fs.mkdirSync(path.join(dir, 'Projects2'));
  assert.notEqual(store.addVault({ path: path.join(dir, 'Projects2') }).id, projects.id, 'a sibling whose name starts the same is not inside');
  assert.equal(store.vaults.length, 2);
});

test('a file changed on disk is not overwritten by a stale save unless forced', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(dir, 'Inbox.md'), '# Inbox\nedited by git\n');
  assert.throws(() => store.update(inbox.id, { body: 'my version\n' }), /changed on disk/);
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox.md'), 'utf8'), '# Inbox\nedited by git\n', 'their edit kept');
  store.update(inbox.id, { body: 'my version\n', force: true });
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox.md'), 'utf8'), 'my version\n');
  fs.writeFileSync(path.join(dir, 'Inbox.md'), 'theirs 2\n');
  await store.refreshFileNote(inbox.id);
  store.update(inbox.id, { body: 'theirs 2 plus mine\n' });
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox.md'), 'utf8'), 'theirs 2 plus mine\n');
});

test('a failed save during trash or restore leaves the live note object exactly as before', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  const realSave = store.save.bind(store);
  store.save = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  assert.throws(() => store.trash(inbox.id), /ENOSPC/);
  let now = store.get(inbox.id);
  assert.equal(now.trashedAt, null);
  assert.equal(now.filePath, path.join(dir, 'Inbox.md'), 'path back to the live file on the object the store holds now');
  assert.ok(fs.existsSync(path.join(dir, 'Inbox.md')));
  store.save = realSave;
  store.trash(inbox.id);
  store.save = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  assert.throws(() => store.restore(inbox.id), /ENOSPC/);
  now = store.get(inbox.id);
  assert.ok(now.trashedAt, 'still trashed');
  assert.ok(/\.trash/.test(now.filePath) && fs.existsSync(now.filePath), 'path points at the file in .trash');
  assert.ok(now.trashedFrom, 'origin kept for a later restore');
  store.save = realSave;
  store.restore(inbox.id);
  assert.ok(fs.existsSync(path.join(dir, 'Inbox.md')));
});

test('renaming a vault subfolder by case only keeps its name instead of adding " 2"', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const projects = store.folders.find((f) => f.name === 'Projects');
  store.renameFolder(projects.id, 'projects');
  assert.equal(store.getFolder(projects.id).name, 'projects');
  assert.ok(fs.readdirSync(dir).includes('projects'), 'directory renamed in place');
  assert.ok(!fs.readdirSync(dir).includes('projects 2'));
});

test('clearing a vault remote detaches origin so nothing is pushed any more', { skip: !gitAvailable && 'git not installed' }, async () => {
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir, autoSync: false });
  const vm = new VaultManager(store, { debounceMs: 50 });
  await vm.open(v.id, { pull: false });
  assert.equal((await vm.initRepo(v.id, bare)).ok, true);
  assert.equal((await vm.sync(v.id, 'test')).ok, true);
  assert.equal(git(bare, ['rev-list', '--count', 'main']), '1');
  assert.equal((await vm.initRepo(v.id, '')).ok, true);
  assert.equal(store.getVault(v.id).remote, '');
  assert.equal(git(dir, ['remote']), '', 'origin removed');
  fs.writeFileSync(path.join(dir, 'Later.md'), 'later\n');
  const r = await vm.sync(v.id, 'test');
  assert.equal(r.ok, true, 'local commit still fine');
  assert.equal(git(bare, ['rev-list', '--count', 'main']), '1', 'nothing pushed after detaching');
  assert.equal(vm.statusOf(v.id).remote, '', 'status does not resurrect the old URL');
  vm.closeAll();
});

test('a vault subfolder cannot be given a dot name the scan would skip', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const root = store.vaultRootFolder(v.id);
  assert.throws(() => store.createFolder({ name: '.hidden', parentId: root.id }), /does not scan/);
  assert.ok(!fs.existsSync(path.join(dir, '.hidden')));
  const ok = store.createFolder({ name: 'visible', parentId: root.id });
  assert.ok(fs.existsSync(ok.dirPath));
});

test('vault folders cannot be renamed to a dot name or a skipped directory name', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const projects = store.folders.find((f) => f.name === 'Projects');
  assert.throws(() => store.renameFolder(projects.id, '.old'), /does not scan/);
  assert.throws(() => store.renameFolder(projects.id, 'node_modules'), /does not scan/);
  assert.throws(() => store.createFolder({ name: 'Node_Modules', parentId: store.vaultRootFolder(v.id).id }), /does not scan/);
  assert.equal(store.getFolder(projects.id).name, 'Projects');
  assert.ok(fs.existsSync(path.join(dir, 'Projects')));
});

test('unmerged paths with no merge marker block every sync until resolved (no conflict markers pushed)', { skip: !gitAvailable && 'git not installed' }, async () => {
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir, autoSync: false });
  const vm = new VaultManager(store, { debounceMs: 50 });
  await vm.open(v.id, { pull: false });
  await vm.initRepo(v.id, bare);
  assert.equal((await vm.sync(v.id, 'test')).ok, true);
  const pushed = git(bare, ['rev-list', '--count', 'main']);
  const g = (args) => git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t'].concat(args));
  g(['checkout', '-q', '-b', 'other']);
  fs.writeFileSync(path.join(dir, 'Inbox.md'), 'other side\n'); g(['commit', '-qam', 'other']);
  g(['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(dir, 'Inbox.md'), 'main side\n'); g(['commit', '-qam', 'main']);
  try { g(['merge', 'other']); } catch (_) {  }
  fs.rmSync(path.join(dir, '.git', 'MERGE_HEAD'), { force: true });
  assert.match(git(dir, ['status', '--porcelain']), /^UU /m);
  for (let i = 0; i < 2; i++) {
    const r = await vm.sync(v.id, 'test');
    assert.equal(r.ok, false, 'sync ' + (i + 1) + ' refused');
    assert.equal(vm.statusOf(v.id).conflict, true);
  }
  assert.equal(git(bare, ['rev-list', '--count', 'main']), pushed, 'nothing pushed while unresolved');
  vm.closeAll();
});

test('a vault waits the same quiet as note history before it versions a change, unless a debounce is given', () => {
  const { DEFAULT_TIMING } = require('../../src/version-timing.mts');
  const store = new Store(tmp());
  assert.equal(new VaultManager(store).debounceMs, DEFAULT_TIMING.quietMs);
  assert.equal(new VaultManager(store, { debounceMs: undefined }).debounceMs, DEFAULT_TIMING.quietMs);
  assert.equal(new VaultManager(store, { debounceMs: 50 }).debounceMs, 50);
});

test('deleting a live vault note forever removes its file, so the next scan does not bring it back', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  assert.equal(store.destroy(inbox.id), true);
  assert.equal(fs.existsSync(path.join(dir, 'Inbox.md')), false);
  assert.ok(fs.existsSync(path.join(dir, 'Projects', 'Plan.md')), 'the rest of the vault is untouched');
  await store.scanVault(v.id);
  assert.equal(store.notes.some((n) => n.title === 'Inbox'), false);
});

const denied = () => Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' });
const setAside = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.notes-removed'));

test('a delete forever whose save fails keeps the set-aside copy when its path is taken before the undo', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  store.save = () => {
    fs.writeFileSync(path.join(dir, 'Inbox.md'), 'another program wrote this file');
    throw denied();
  };
  assert.throws(() => store.destroy(inbox.id), /EACCES/);
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox.md'), 'utf8'), 'another program wrote this file');
  const copies = setAside(dir);
  assert.equal(copies.length, 1, 'the set-aside copy is kept');
  assert.equal(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), '# Inbox\n\nhello\n');
});

test('a delete forever whose save fails moves the file back and leaves no set-aside copy', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  store.save = () => { throw denied(); };
  assert.throws(() => store.destroy(inbox.id), /EACCES/);
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox.md'), 'utf8'), '# Inbox\n\nhello\n');
  assert.deepEqual(setAside(dir), []);
  assert.ok(store.get(inbox.id), 'the note stays in the library');
});

test('a lock whose save fails and whose undo cannot finish deletes no file holding the note', () => {
  const store = new Store(tmp()).load();
  const dir = tmp();
  store.addHomeVault(dir);
  const plan = store.create({ title: 'Plan', body: 'secret plan\n' });
  const plainPath = plan.filePath;
  store.save = () => {
    fs.writeFileSync(plainPath, 'another program wrote this file');
    throw denied();
  };
  assert.throws(() => store.lockNote(plan.id, 'pw'), /EACCES/);
  const copies = setAside(dir);
  assert.equal(copies.length, 1, 'the set-aside plain file is kept');
  assert.equal(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), 'secret plan\n');
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.mdlock')).length, 1, 'the sealed file is kept');
});

test('removing a lock whose save fails and whose undo cannot finish deletes no file holding the note', () => {
  const store = new Store(tmp()).load();
  const dir = tmp();
  store.addHomeVault(dir);
  const plan = store.create({ title: 'Plan', body: 'secret plan\n' });
  store.lockNote(plan.id, 'pw');
  const sealedPath = store.get(plan.id).filePath;
  const sealed = fs.readFileSync(sealedPath, 'utf8');
  store.save = () => {
    fs.writeFileSync(sealedPath, 'another program wrote this file');
    throw denied();
  };
  assert.throws(() => store.removeLock(plan.id, 'pw'), /EACCES/);
  const copies = setAside(dir);
  assert.equal(copies.length, 1, 'the set-aside sealed file is kept');
  assert.equal(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), sealed);
  assert.equal(fs.readFileSync(path.join(dir, 'Plan.md'), 'utf8'), 'secret plan\n', 'the plain file written for the unlock is kept');
});

test('a vault watcher that fails is closed and replaced, so the vault is still watched and nothing is left open', async () => {
  const dir = makeVaultDir();
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir, autoSync: false });
  const vm = new VaultManager(store, { debounceMs: 50, rescanDebounceMs: 50 });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (w) => {
    let closed = false;
    const close = w.close;
    w.close = function () { closed = true; return close.call(this); };
    w.emit('error', Object.assign(new Error('ENOENT: no such file or directory, scandir'), { code: 'ENOENT' }));
    return closed;
  };
  await vm.open(v.id, { pull: false });
  const first = vm.watchers.get(v.id);
  assert.equal(fail(first), true, 'the failed watcher is closed');
  for (let i = 0; i < 250 && !vm.watchers.has(v.id); i++) await pause(20);
  assert.ok(vm.watchers.has(v.id) && vm.watchers.get(v.id) !== first, 'a new watcher takes its place');
  fs.writeFileSync(path.join(dir, 'After.md'), 'after\n');
  for (let i = 0; i < 250 && !store.notes.some((n) => n.title === 'After'); i++) await pause(20);
  assert.ok(store.notes.some((n) => n.title === 'After'), 'a file added after the failure becomes a note');

  assert.equal(fail(vm.watchers.get(v.id)), true);
  vm.closeAll();
  await pause(200);
  assert.equal(vm.watchers.size, 0, 'closing the vaults before the watcher comes back leaves nothing open');
  assert.equal(vm.timers.size, 0);
});

const caseSensitiveTemp = { skip: fs.existsSync(tmp().toUpperCase()) && 'the temp disk folds case' };

test('on a case-sensitive disk, a vault with drafts/ and Drafts/ has two folders, each with its own note', caseSensitiveTemp, async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'drafts'));
  fs.mkdirSync(path.join(dir, 'Drafts'));
  fs.writeFileSync(path.join(dir, 'drafts', 'a.md'), 'lower\n');
  fs.writeFileSync(path.join(dir, 'Drafts', 'b.md'), 'upper\n');
  const store = new Store(tmp()).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const folders = store.folders.filter((f) => f.vaultId === v.id && f.dirPath && f.dirPath !== dir);
  assert.deepEqual(folders.map((f) => f.name).sort(), ['Drafts', 'drafts']);
  const a = store.notes.find((n) => n.title === 'a');
  const b = store.notes.find((n) => n.title === 'b');
  assert.notEqual(a.folderId, b.folderId);
  assert.equal(store.getFolder(a.folderId).dirPath, path.join(dir, 'drafts'));
  assert.equal(store.getFolder(b.folderId).dirPath, path.join(dir, 'Drafts'));
});

test('on a case-sensitive disk, a vault note whose file was renamed by case only keeps its note on the next scan', caseSensitiveTemp, async () => {
  const dir = makeVaultDir();
  const data = tmp();
  const store = new Store(data).load();
  const v = store.addVault({ path: dir });
  await store.scanVault(v.id);
  const inbox = store.notes.find((n) => n.title === 'Inbox');
  fs.renameSync(path.join(dir, 'Inbox.md'), path.join(dir, 'inbox.md'));
  const r = await store.scanVault(v.id);
  assert.equal(r.removed, 0);
  assert.equal(r.added, 0);
  assert.equal(store.get(inbox.id).filePath, path.join(dir, 'inbox.md'));
  assert.equal(new Store(data).load().get(inbox.id).filePath, path.join(dir, 'inbox.md'), 'the corrected path is saved');
});
