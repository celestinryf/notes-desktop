'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const http = require('http');
const { GitSync, MAX_PICTURE_BYTES, isPicturePath } = require('../../src/gitSync.mts');

let gitAvailable = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch (_) { gitAvailable = false; }

const { tmpDir } = require('../helpers/tmp');
const tmp = () => tmpDir('notes-git-');
async function firstCommit(commit) {
  for (let i = 0; i < 400 && commit.mock.callCount() === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(commit.mock.callCount() > 0, 'a version was started');
  return commit.mock.calls[0].result;
}
const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

test('commits snapshots of notes.json into <data>/history, skips empty commits, keeps the data folder repo-free', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  fs.writeFileSync(path.join(dir, 'runtime.json'), '{}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  const status = await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.equal(status.initialized, true);
  assert.equal(status.repoDir, path.join(dir, 'history'));
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);

  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(sync.status().commits, 1);
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
  assert.equal(git(sync.dir, ['ls-files']), 'notes.json', 'only the snapshot is tracked');

  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":2}');
  sync.noteChanged();
  assert.equal(sync.status().pending, true);
  await sync.flush();
  assert.equal(sync.status().commits, 2);
  assert.equal(sync.status().pending, false);
  assert.ok(sync.status().lastCommitAt);

  const history = await sync.history(10);
  assert.equal(history.length, 2);
  assert.match(history[0].subject, /^notes \d{4}-/);
  const notesAt = async (hashes) => { const out = []; const ok = await sync.eachNotesAt(hashes, (i, text) => { out[i] = text; }); return { ok, out }; };
  assert.deepEqual(await notesAt([history[1].hash, history[0].hash]), { ok: true, out: ['{"v":1}', '{"v":2}'] });
  assert.deepEqual(await notesAt([history[0].hash, 'f'.repeat(40)]), { ok: true, out: ['{"v":2}', null] });
  assert.deepEqual(await notesAt([]), { ok: true, out: [] });
});

test('does nothing while disabled', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: false });
  sync.noteChanged();
  await sync.flush();
  assert.deepEqual(await sync.commit(), { ok: false, skipped: 'disabled' });
  assert.equal(fs.existsSync(path.join(dir, 'history', '.git')), false);
});

test('a read-only notes file does not poison later snapshots', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const file = path.join(dir, 'notes.json');
  fs.writeFileSync(file, '{"v":1}');
  fs.chmodSync(file, 0o444);
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true });
  assert.deepEqual(await sync.commit(), { ok: true }, 'snapshot of a read-only source commits');
  fs.chmodSync(file, 0o666);
  fs.writeFileSync(file, '{"v":2}');
  assert.deepEqual(await sync.commit(), { ok: true }, 'second snapshot overwrites the first');
  assert.equal(sync.status().commits, 2);
  assert.equal(sync.status().lastError, null);
});

test('a missing notes file is not an error', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true });
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
});

test('pushes to a remote after committing and reports push failures', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: bare });
  assert.equal(git(sync.dir, ['remote', 'get-url', 'origin']), bare);
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.ok(sync.status().lastPushAt, 'pushed after commit');
  assert.equal(git(bare, ['rev-list', '--count', 'main']), '1');

  await sync.configure({ gitEnabled: true, gitRemote: path.join(bare, 'does-not-exist') });
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":2}');
  await sync.commit();
  assert.match(sync.status().lastError || '', /push failed/);

  await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.throws(() => git(sync.dir, ['remote', 'get-url', 'origin']), 'remote removed when cleared');
});

function bareRepo() {
  const dir = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir]);
  return dir;
}

test('another remote starts as not synced: it takes over neither the last push nor the failed push of the one before', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const [first, second] = [bareRepo(), bareRepo()];
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  const seen = [];
  sync.onChange = (s) => seen.push(s);
  await sync.configure({ gitEnabled: true, gitRemote: first });
  await sync.commit();
  const pushedAt = sync.status().lastPushAt;
  assert.ok(pushedAt);
  await sync.configure({ gitEnabled: true, gitRemote: first });
  assert.equal(sync.status().lastPushAt, pushedAt, 'the same remote again keeps its last push');

  await sync.configure({ gitEnabled: true, gitRemote: second });
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
  assert.equal(git(second, ['for-each-ref']), '', 'nothing was sent to the second remote');
  assert.equal(sync.status().lastPushAt, null);
  assert.deepEqual(seen.filter((s) => s.remote === second && s.lastPushAt !== null), [], 'no status on the way called it synced');
  assert.deepEqual(await sync.push(), { ok: true });
  assert.ok(sync.status().lastPushAt, 'its own push counts');

  await sync.configure({ gitEnabled: true, gitRemote: path.join(first, 'does-not-exist') });
  assert.equal((await sync.push()).ok, false);
  assert.match(sync.status().lastError || '', /^push failed/);
  await sync.configure({ gitEnabled: true, gitRemote: path.join(first, 'does-not-exist') });
  assert.match(sync.status().lastError || '', /^push failed/, 'the same remote again keeps its failure');
  await sync.configure({ gitEnabled: true, gitRemote: second });
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
  assert.equal(sync.status().lastError, null);

  assert.deepEqual(await sync.push(), { ok: true });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  await sync.configure({ gitEnabled: true, gitRemote: second });
  assert.equal(sync.status().lastPushAt, null, 'a cleared remote forgets its last push');
});

test('another remote keeps an error that is not about the remote', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'notes.json'));
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: bareRepo() });
  assert.equal((await sync.commit()).ok, false);
  const failure = sync.status().lastError;
  assert.match(failure || '', /^snapshot failed/);
  await sync.configure({ gitEnabled: true, gitRemote: bareRepo() });
  assert.equal(sync.status().lastError, failure);

  sync.linkedError = 'no';
  sync._set({ lastError: 'sync failed: offline' });
  await sync.configure({ gitEnabled: true, gitRemote: bareRepo() });
  assert.equal(sync.status().lastError, 'Files outside the notes folder were not saved to history: no', 'the notice behind a failed sync comes back');
});

test('a remote that git could not change is not called by the new name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const [first, second] = [bareRepo(), bareRepo()];
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: first });
  await sync.commit();
  const lock = path.join(sync.gitDir, 'config.lock');
  fs.writeFileSync(lock, '');
  await sync.configure({ gitEnabled: true, gitRemote: second });
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
  assert.equal(sync.status().remote, first, 'git still sends to the first remote');
  assert.match(sync.status().lastError || '', /^sync failed: /);
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.equal(sync.status().remote, '', 'a cleared remote gets nothing more, also when git could not remove it');
  assert.match(sync.status().lastError || '', /^sync failed: /);
  fs.rmSync(lock);
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.equal(sync.status().lastError, null, 'clearing it again works, and nothing is left to sync');
  await sync.configure({ gitEnabled: true, gitRemote: second });
  const { remote, lastPushAt, lastError } = sync.status();
  assert.deepEqual({ remote, lastPushAt, lastError }, { remote: second, lastPushAt: null, lastError: null });
  assert.equal(git(sync.dir, ['remote', 'get-url', 'origin']), second);
});

test('a remote that git could not read or add stays set, so the backup goes on or keeps saying why not', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const remote = bareRepo();
  const edit = (text) => fs.writeFileSync(path.join(dir, 'notes.json'), text);
  const settings = { gitEnabled: true, gitRemote: remote };
  edit('{"v":1}');
  const before = new GitSync(dir, { debounceMs: 10 });
  await before.configure({ gitEnabled: true, gitRemote: '' });
  const lock = path.join(before.gitDir, 'config.lock');
  fs.writeFileSync(lock, '');
  await before.configure(settings);
  await before.commit();
  assert.equal(before.status().remote, remote);
  assert.match(before.status().lastError || '', /^push failed: /, 'a version later it still says that nothing arrives');
  fs.rmSync(lock);
  await before.configure(settings);
  assert.deepEqual(await before.push(), { ok: true });

  const config = path.join(before.gitDir, 'config');
  const readable = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, '[');
  const restarted = new GitSync(dir, { debounceMs: 10 });
  await restarted.configure(settings);
  assert.match(restarted.status().lastError || '', /^sync failed: /);
  fs.writeFileSync(config, readable);
  edit('{"v":2}');
  assert.deepEqual(await restarted.commit(), { ok: true });
  assert.equal(git(remote, ['rev-list', '--count', 'main']), '2', 'the next version arrives');
  assert.equal(restarted.status().lastError, null);
});

test('the same remote set twice at once is no failure', { skip: !gitAvailable && 'git not installed' }, async () => {
  const sync = new GitSync(tmp(), { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  const settings = { gitEnabled: true, gitRemote: bareRepo() };
  await Promise.all([sync.configure(settings), sync.configure(settings)]);
  assert.equal(sync.status().remote, settings.gitRemote);
  assert.equal(sync.status().lastError, null);
});

test('a remote set while a sync saves its version is the one that sync reaches', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const [first, second] = [bareRepo(), bareRepo()];
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: first });
  const commitNow = sync._commitNow.bind(sync);
  sync._commitNow = async () => { const r = await commitNow(); await sync.configure({ gitEnabled: true, gitRemote: second }); return r; };
  assert.deepEqual(await sync.sync(), { ok: true });
  assert.equal(git(first, ['for-each-ref']), '');
  assert.equal(git(second, ['rev-list', '--count', 'main']), '1');
  assert.ok(sync.status().lastPushAt);
});

test('an address that is no repository clears the remote and its last push', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { debounceMs: 10 });
  await sync.configure({ gitEnabled: true, gitRemote: bareRepo() });
  await sync.commit();
  await sync.configure({ gitEnabled: true, gitRemote: '--upload-pack=x' });
  const { remote, lastPushAt, lastError } = sync.status();
  assert.deepEqual({ remote, lastPushAt, lastError }, { remote: '', lastPushAt: null, lastError: 'That does not look like a repository URL.' });
});

function heldRepo(exitCode) {
  const dir = bareRepo();
  const slashed = (file) => '"' + file.replace(/\\/g, '/') + '"';
  const script = path.join(dir, 'hold.js');
  fs.writeFileSync(script, "const fs = require('fs');\nfs.writeFileSync('arrived', '');\nconst until = Date.now() + 30000;\nconst timer = setInterval(() => { if (fs.existsSync('go') || Date.now() > until) { clearInterval(timer); process.exitCode = " + exitCode + '; } }, 25);\n');
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks', 'pre-receive'), '#!/bin/sh\nexec ' + slashed(process.execPath) + ' ' + slashed(script) + '\n', { mode: 0o755 });
  const arrived = async () => {
    for (let i = 0; i < 800 && !fs.existsSync(path.join(dir, 'arrived')); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(fs.existsSync(path.join(dir, 'arrived')), 'the push reached the remote');
  };
  return { dir, arrived, letGo: () => fs.writeFileSync(path.join(dir, 'go'), '') };
}

test('a push still running when the remote changes says nothing about the new remote, whether it works or fails', { skip: !gitAvailable && 'git not installed' }, async () => {
  for (const exitCode of [0, 1]) {
    const dir = tmp();
    const old = heldRepo(exitCode);
    const next = bareRepo();
    fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
    const sync = new GitSync(dir, { debounceMs: 10 });
    await sync.configure({ gitEnabled: true, gitRemote: '' });
    await sync.commit();
    await sync.configure({ gitEnabled: true, gitRemote: old.dir });
    let ended = false;
    const pushing = sync.push().finally(() => { ended = true; });
    try {
      await old.arrived();
      await sync.configure({ gitEnabled: true, gitRemote: next });
      assert.equal(ended, false, 'the push was still running during the change');
    } finally {
      old.letGo();
      await pushing;
    }
    assert.equal((await pushing).ok, false, 'whoever asked is not told that the new remote is synced');
    assert.equal(git(old.dir, ['for-each-ref']) !== '', exitCode === 0, 'the push ran to its end');
    assert.equal(git(next, ['for-each-ref']), '');
    const { remote, lastPushAt, lastError } = sync.status();
    assert.deepEqual({ remote, lastPushAt, lastError }, { remote: next, lastPushAt: null, lastError: null });
  }
});

function refusingServer() {
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const pointGitHubAt = (base) => () => ({
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'url.' + base + '/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/',
  GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
  GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
});

test('a sync still running when the remote changes blames the remote it was for, not the new one', { skip: !gitAvailable && 'git not installed' }, async () => {
  let arrive = () => {};
  let letGo = () => {};
  const arrived = new Promise((resolve) => { arrive = resolve; });
  const held = new Promise((resolve) => { letGo = resolve; });
  const server = http.createServer(async (req, res) => { req.resume(); arrive(); await held; res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const dir = tmp();
    const tree = tmp();
    fs.writeFileSync(path.join(tree, 'Groceries.md'), 'Lemons\n');
    const checked = [];
    const old = 'https://github.com/me/notes.git';
    const next = bareRepo();
    const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree, remoteEnv: pointGitHubAt('http://127.0.0.1:' + server.address().port), onAuthFailed: async (url) => { checked.push(url); } });
    await sync.configure({ gitEnabled: true, gitRemote: old });
    const syncing = sync.sync();
    await Promise.race([arrived, syncing.then((r) => assert.fail('the sync ended before it reached the server: ' + JSON.stringify(r)))]);
    await sync.configure({ gitEnabled: true, gitRemote: next });
    letGo();
    const synced = await syncing;
    assert.equal(synced.ok, false, 'whoever asked for the sync hears that it failed');
    const { remote, lastPushAt, lastError } = sync.status();
    assert.deepEqual({ remote, lastPushAt, lastError }, { remote: next, lastPushAt: null, lastError: null });
    assert.deepEqual(checked, [old]);
  } finally {
    letGo();
    await new Promise((done) => server.close(done));
  }
});

test('a sync stops when the remote changes or is cleared between its pull and its push', { skip: !gitAvailable && 'git not installed' }, async () => {
  for (const switchTo of [bareRepo(), '']) {
    const shared = bareRepo();
    const make = (onPulled) => {
      const tree = tmp();
      return { tree, sync: new GitSync(tmp(), { debounceMs: 10, workTree: () => tree, onPulled }) };
    };
    const theirs = make();
    fs.writeFileSync(path.join(theirs.tree, 'Theirs.md'), 'theirs\n');
    await theirs.sync.configure({ gitEnabled: true, gitRemote: shared });
    assert.deepEqual(await theirs.sync.sync(), { ok: true });

    const ours = make(async () => { await ours.sync.configure({ gitEnabled: true, gitRemote: switchTo }); });
    fs.writeFileSync(path.join(ours.tree, 'Ours.md'), 'ours\n');
    await ours.sync.configure({ gitEnabled: true, gitRemote: shared });
    assert.equal((await ours.sync.sync()).ok, false);
    assert.equal(fs.readFileSync(path.join(ours.tree, 'Theirs.md'), 'utf8'), 'theirs\n', 'what came in stays');
    if (switchTo) assert.equal(git(switchTo, ['for-each-ref']), '');
    const { remote, lastPushAt, lastError } = ours.sync.status();
    assert.deepEqual({ remote, lastPushAt, lastError }, { remote: switchTo, lastPushAt: null, lastError: null });
  }
});

test('a rejected push does not go on to pull from a remote set since', { skip: !gitAvailable && 'git not installed' }, async () => {
  const [old, next] = [bareRepo(), bareRepo()];
  for (const [remote, name] of [[old, 'Old.md'], [next, 'Next.md']]) {
    const tree = tmp();
    fs.writeFileSync(path.join(tree, name), name);
    const other = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
    await other.configure({ gitEnabled: true, gitRemote: remote });
    assert.deepEqual(await other.sync(), { ok: true });
  }
  const tree = tmp();
  fs.writeFileSync(path.join(tree, 'Ours.md'), 'ours\n');
  const sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
  const pushNow = sync._pushNow.bind(sync);
  sync._pushNow = async (remote) => { const r = await pushNow(remote); await sync.configure({ gitEnabled: true, gitRemote: next }); return r; };
  await sync.configure({ gitEnabled: true, gitRemote: old });
  await sync.commit();
  assert.deepEqual(fs.readdirSync(tree), ['Ours.md']);
  const { remote, lastPushAt, lastError } = sync.status();
  assert.deepEqual({ remote, lastPushAt, lastError }, { remote: next, lastPushAt: null, lastError: null });

  sync._pushNow = pushNow;
  assert.deepEqual(await sync.sync(), { ok: true });
  assert.deepEqual(fs.readdirSync(tree).sort(), ['Next.md', 'Ours.md'], 'the next sync brings in the new remote');
});

test('a push or sync that GitHub refuses for the sign-in asks for the sign-in to be checked, once per attempt', { skip: !gitAvailable && 'git not installed' }, async () => {
  const server = await refusingServer();
  try {
    const dir = tmp();
    const tree = tmp();
    fs.writeFileSync(path.join(tree, 'Groceries.md'), 'Lemons\n');
    const checked = [];
    const remote = 'https://github.com/me/notes.git';
    const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree, remoteEnv: pointGitHubAt('http://127.0.0.1:' + server.address().port), onAuthFailed: async (url) => { checked.push(url); return true; } });
    await sync.configure({ gitEnabled: true, gitRemote: remote });
    await sync.commit(undefined, { pull: false });
    assert.match(sync.status().lastError || '', /^push failed: .*could not read Username/s);
    assert.deepEqual(checked, [remote]);
    const synced = await sync.sync();
    assert.equal(synced.ok, false);
    assert.match(sync.status().lastError || '', /^sync failed: /);
    assert.deepEqual(checked, [remote, remote]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('a push that fails for any other reason does not check the sign-in, and a failing check never breaks the sync', { skip: !gitAvailable && 'git not installed' }, async () => {
  const closed = await refusingServer();
  const port = closed.address().port;
  await new Promise((done) => closed.close(done));
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  let checks = 0;
  const sync = new GitSync(dir, { debounceMs: 10, remoteEnv: pointGitHubAt('http://127.0.0.1:' + port), onAuthFailed: async () => { checks++; throw new Error('the check itself failed'); } });
  await sync.configure({ gitEnabled: true, gitRemote: 'https://github.com/me/notes.git' });
  await sync.commit(undefined, { pull: false });
  assert.match(sync.status().lastError || '', /^push failed: /);
  assert.equal(checks, 0, 'an unreachable remote is not a refused sign-in');

  const server = await refusingServer();
  try {
    const other = tmp();
    fs.writeFileSync(path.join(other, 'notes.json'), '{"v":2}');
    const refusing = new GitSync(other, { debounceMs: 10, remoteEnv: pointGitHubAt('http://127.0.0.1:' + server.address().port), onAuthFailed: async () => { checks++; throw new Error('the check itself failed'); } });
    await refusing.configure({ gitEnabled: true, gitRemote: 'https://github.com/me/notes.git' });
    assert.deepEqual(await refusing.commit(undefined, { pull: false }), { ok: true }, 'the version is still saved on this PC');
    assert.equal(checks, 1);
    assert.match(refusing.status().lastError || '', /^push failed: .*could not read Username/s);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('with a notes folder, history commits its files instead of a copy of notes.json, and follows renames', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-tree-');
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"notes":[{"id":"a","body":"old"}]}');
  let home = null;
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => home, beforeSnapshot: () => { throw new Error('a tree commit never compacts the library'); } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  sync.beforeSnapshot = () => {};
  assert.deepEqual(await sync.commit(), { ok: true });
  sync.beforeSnapshot = () => { throw new Error('a tree commit never compacts the library'); };
  home = tree;
  fs.mkdirSync(path.join(tree, 'Folder'));
  fs.mkdirSync(path.join(tree, '.trash'));
  const lines = Array.from({ length: 8 }, (_, i) => 'line ' + i + ' of a note long enough for git to see the rename').join('\n') + '\n';
  fs.writeFileSync(path.join(tree, 'Folder', 'Note.md'), 'first\n' + lines);
  fs.writeFileSync(path.join(tree, '.trash', 'Gone.md'), 'binned\n');
  fs.writeFileSync(path.join(tree, 'Write.md.tmp'), 'half written');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(git(sync.dir, ['ls-tree', '-r', '--name-only', 'HEAD']), 'Folder/Note.md', 'notes.json is gone from the tree; trash and temp files stay out');
  assert.equal(fs.existsSync(path.join(sync.dir, 'notes.json')), false, 'the old snapshot copy is removed');
  fs.renameSync(path.join(tree, 'Folder', 'Note.md'), path.join(tree, 'Renamed.md'));
  fs.writeFileSync(path.join(tree, 'Renamed.md'), 'renamed\n' + lines);
  assert.deepEqual(await sync.commit(), { ok: true });
  const commits = await sync.fileHistory('Renamed.md', 10);
  assert.deepEqual(commits.map((c) => c.path), ['Renamed.md', 'Folder/Note.md']);
  const texts = [];
  await sync.eachFileAt(commits, (i, text) => { texts[i] = text; });
  assert.deepEqual(texts, ['renamed\n' + lines, 'first\n' + lines]);
  assert.equal((await sync.history(10, 'notes.json')).length, 2, 'the snapshot commits stay readable');
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
});

test('history of the notes folder survives a nested repository, a stale lock and a case-only rename, and leaves other files out', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-tree2-');
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  for (const nested of ['proj', path.join('sub', 'p 2'), 'p[3]']) {
    fs.mkdirSync(path.join(tree, nested), { recursive: true });
    git(path.join(tree, nested), ['init', '-q']);
    fs.writeFileSync(path.join(tree, nested, 'inside.md'), 'their repo\n');
  }
  fs.writeFileSync(path.join(tree, 'case.md'), 'case one\n');
  fs.writeFileSync(path.join(tree, 'data.bin'), Buffer.alloc(64));
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(git(sync.dir, ['ls-tree', '-r', '--name-only', 'HEAD']), 'case.md', 'other files and the nested repository stay out');
  fs.writeFileSync(path.join(sync.gitDir, 'index.lock'), '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(sync.gitDir, 'index.lock'), old, old);
  fs.renameSync(path.join(tree, 'case.md'), path.join(tree, 'Case.md'));
  fs.writeFileSync(path.join(tree, 'Case.md'), 'case one\ncase two\n');
  assert.deepEqual(await sync.commit(), { ok: true }, 'a stale index.lock does not block the commit');
  const commits = await sync.fileHistory('Case.md', 10);
  assert.equal(commits.length, 2, 'a case-only rename keeps the history');
});

const picture = (seed) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), Buffer.alloc(256, seed)]);
const committed = (sync) => git(sync.dir, ['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort();

test('history commits the pictures in the notes folder in any case, but not those in .trash or .obsidian', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-pictures-');
  fs.mkdirSync(path.join(tree, 'Trip'));
  fs.mkdirSync(path.join(tree, '.trash'));
  fs.mkdirSync(path.join(tree, '.obsidian'));
  fs.writeFileSync(path.join(tree, 'Note.md'), 'see the photo\n');
  fs.writeFileSync(path.join(tree, 'photo.png'), picture(1));
  fs.writeFileSync(path.join(tree, 'Trip', 'IMG_0001.JPG'), picture(2));
  fs.writeFileSync(path.join(tree, 'Trip', 'map.webp'), picture(3));
  fs.writeFileSync(path.join(tree, '.trash', 'old.png'), picture(4));
  fs.writeFileSync(path.join(tree, '.obsidian', 'icon.png'), picture(5));
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(committed(sync), ['Note.md', 'Trip/IMG_0001.JPG', 'Trip/map.webp', 'photo.png']);
  assert.equal(git(sync.dir, ['rev-parse', 'HEAD:photo.png']), git(tree, ['hash-object', 'photo.png']), 'the picture is stored byte for byte');
});

test('a picture over the cap is not staged, and one that grows over it keeps its committed version while notes still commit', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-big-');
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.writeFileSync(path.join(tree, 'Note.md'), 'one\n');
  fs.writeFileSync(path.join(tree, 'small.png'), picture(1));
  fs.writeFileSync(path.join(tree, 'huge.jpg'), Buffer.alloc(MAX_PICTURE_BYTES + 1, 7));
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(committed(sync), ['Note.md', 'small.png'], 'the picture over the cap stays out');
  const before = git(sync.dir, ['rev-parse', 'HEAD:small.png']);
  fs.writeFileSync(path.join(tree, 'small.png'), Buffer.alloc(MAX_PICTURE_BYTES + 1, 8));
  fs.writeFileSync(path.join(tree, 'Note.md'), 'two\n');
  fs.writeFileSync(path.join(tree, 'New.md'), 'new\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(git(sync.dir, ['rev-parse', 'HEAD:small.png']), before, 'the grown picture keeps its committed version');
  assert.equal(git(sync.dir, ['show', 'HEAD:Note.md']), 'two');
  assert.equal(git(sync.dir, ['show', 'HEAD:New.md']), 'new');
  assert.deepEqual(committed(sync), ['New.md', 'Note.md', 'small.png']);
});

async function twoComputers() {
  const bare = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const make = async (name) => {
    const tree = tmpDir('notes-git-' + name + '-');
    const sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
    await sync.configure({ gitEnabled: true, gitRemote: bare });
    return { tree, sync };
  };
  return { one: await make('one'), two: await make('two'), bare };
}

test('a picture committed and pushed on one computer arrives in the other notes folder after a sync', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { one, two } = await twoComputers();
  fs.mkdirSync(path.join(one.tree, 'Trip'));
  fs.writeFileSync(path.join(one.tree, 'Trip', 'Day.md'), 'the beach\n');
  fs.writeFileSync(path.join(one.tree, 'Trip', 'beach.jpeg'), picture(9));
  assert.deepEqual(await one.sync.commit(), { ok: true });
  assert.deepEqual(await two.sync.sync(), { ok: true });
  assert.deepEqual(fs.readFileSync(path.join(two.tree, 'Trip', 'beach.jpeg')), picture(9));
  assert.equal(fs.readFileSync(path.join(two.tree, 'Trip', 'Day.md'), 'utf8'), 'the beach\n');
});

test('a picture changed on both computers keeps both versions after the sync, one as the conflict copy', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { one, two } = await twoComputers();
  fs.writeFileSync(path.join(one.tree, 'photo.png'), picture(1));
  assert.deepEqual(await one.sync.commit(), { ok: true });
  assert.deepEqual(await two.sync.sync(), { ok: true });
  fs.writeFileSync(path.join(one.tree, 'photo.png'), picture(2));
  assert.deepEqual(await one.sync.commit(), { ok: true });
  fs.writeFileSync(path.join(two.tree, 'photo.png'), picture(3));
  assert.deepEqual(await two.sync.sync(), { ok: true });
  const names = fs.readdirSync(two.tree).filter((f) => f.endsWith('.png')).sort();
  assert.equal(names.length, 2, 'the picture and its conflict copy: ' + names.join(', '));
  const copy = names.find((f) => / \(conflict [^)]+\)\.png$/.test(f));
  assert.ok(copy, 'one is the conflict copy');
  assert.deepEqual(fs.readFileSync(path.join(two.tree, 'photo.png')), picture(3), 'this computer keeps its own version');
  assert.deepEqual(fs.readFileSync(path.join(two.tree, copy)), picture(2), 'the other computer version is the copy');
});

test('the history versions list gives no row for a picture, and keeps the note rows of the same commit', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-rows-');
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.writeFileSync(path.join(tree, 'Note.md'), 'note\n');
  fs.writeFileSync(path.join(tree, 'photo.PNG'), picture(1));
  assert.deepEqual(await sync.commit(), { ok: true });
  const [version] = await sync.versions(1, 0);
  assert.deepEqual(version.files.map((f) => f.path).sort(), ['Note.md', 'photo.PNG']);
  assert.deepEqual(version.files.filter((f) => !isPicturePath(f.path)).map((f) => f.path), ['Note.md']);
  for (const p of ['a.png', 'Trip/IMG_0001.JPG', 'x.jpeg', 'x.gif', 'x.webp', 'x.bmp', 'x.ico', 'x.avif']) assert.equal(isPicturePath(p), true, p);
  for (const p of ['Note.md', 'png', 'Trip/png.md', 'x.mdlock', 'x.png.md']) assert.equal(isPicturePath(p), false, p);
});

test('a case-only rename of a note or a folder is committed under the new name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const tree = tmpDir('notes-git-case-');
  const sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.mkdirSync(path.join(tree, 'folder'));
  fs.writeFileSync(path.join(tree, 'note.md'), 'note\n');
  fs.writeFileSync(path.join(tree, 'folder', 'inside.md'), 'inside\n');
  fs.writeFileSync(path.join(tree, 'same.md'), 'same\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  fs.renameSync(path.join(tree, 'note.md'), path.join(tree, 'Note.md'));
  fs.renameSync(path.join(tree, 'folder'), path.join(tree, 'Folder'));
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(committed(sync), ['Folder/inside.md', 'Note.md', 'same.md']);
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });
});

const IGNORES_CASE = (() => {
  const probe = path.join(tmpDir('notes-git-probe-'), 'probe');
  fs.writeFileSync(probe, '');
  return fs.existsSync(path.join(path.dirname(probe), 'PROBE'));
})();

async function syncedComputers(files) {
  const { one, two, bare } = await twoComputers();
  const withFiles = (c) => Object.assign(c, { files: () => fs.readdirSync(c.tree, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(c.tree, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort() });
  const a = withFiles(one), b = withFiles(two);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(a.tree, rel)), { recursive: true });
    fs.writeFileSync(path.join(a.tree, rel), text);
  }
  for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(b.files(), Object.keys(files).sort());
  const head = () => git(bare, ['rev-parse', 'main']);
  const elsewhere = (notes) => {
    const entries = Object.entries(notes).map(([rel, text]) => '100644 blob ' + execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: bare, input: text, encoding: 'utf8' }).trim() + '\t' + rel + '\n');
    const tree = execFileSync('git', ['mktree'], { cwd: bare, input: entries.join(''), encoding: 'utf8' }).trim();
    const commit = git(bare, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit-tree', tree, '-p', head(), '-m', 'elsewhere']);
    git(bare, ['update-ref', 'refs/heads/main', commit]);
  };
  return { a, b, head, elsewhere };
}

test('a case-only rename on one computer reaches the other', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'case.md': 'case\n' });
  fs.renameSync(path.join(a.tree, 'case.md'), path.join(a.tree, 'Case.md'));
  for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(b.files(), ['Case.md']);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Case.md'), 'utf8'), 'case\n');
});

test('a case-only folder rename reaches the other computer and later syncs do not undo it', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b, head } = await syncedComputers({ 'outer/inner/One.md': 'one\n', 'outer/inner/Two.md': 'two\n' });
  fs.renameSync(path.join(a.tree, 'outer', 'inner'), path.join(a.tree, 'outer', 'Inner'));
  fs.renameSync(path.join(a.tree, 'outer'), path.join(a.tree, 'Outer'));
  for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
  const renamed = head();
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.equal(head(), renamed, 'nothing renames it back');
  for (const c of [a, b]) assert.deepEqual(c.files(), ['Outer/Inner/One.md', 'Outer/Inner/Two.md']);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Outer', 'Inner', 'One.md'), 'utf8'), 'one\n');
});

test('a folder renamed together with its only note keeps its new name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'folder/Old.md': 'text\n' });
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'Folder'));
  fs.renameSync(path.join(a.tree, 'Folder', 'Old.md'), path.join(a.tree, 'Folder', 'New.md'));
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.deepEqual(c.files(), ['Folder/New.md']);
});

test('a folder renamed on one computer and its note on the other end as one name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'folder/one.md': 'one\n' });
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'FOLDER'));
  fs.renameSync(path.join(b.tree, 'folder', 'one.md'), path.join(b.tree, 'folder', 'ONE.md'));
  for (const c of [a, b, a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  assert.equal(a.files().length, 1);
  assert.equal(a.files()[0].toLowerCase(), 'folder/one.md');
  assert.equal(fs.readFileSync(path.join(a.tree, a.files()[0]), 'utf8'), 'one\n');
  for (const c of [a, b]) assert.deepEqual(committed(c.sync), c.files());
});

for (const edited of [false, true]) {
  test('a note ' + (edited ? 'renamed and rewritten on one computer and edited on the other' : 'renamed two ways') + ' ends as one name without losing text', { skip: !gitAvailable && 'git not installed' }, async () => {
    const { a, b, head } = await syncedComputers({ 'note.md': 'start\n' });
    fs.renameSync(path.join(a.tree, 'note.md'), path.join(a.tree, 'Note.md'));
    if (edited) {
      fs.writeFileSync(path.join(a.tree, 'Note.md'), 'a new text from A\n');
      fs.writeFileSync(path.join(b.tree, 'note.md'), 'start\nand B\n');
    } else fs.renameSync(path.join(b.tree, 'note.md'), path.join(b.tree, 'NOTE.md'));
    for (const c of [a, b, a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
    const settled = head();
    for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
    assert.equal(head(), settled, 'the syncs settle');
    assert.deepEqual(a.files(), b.files());
    const texts = a.files().map((f) => fs.readFileSync(path.join(a.tree, f), 'utf8')).sort();
    assert.deepEqual(texts, edited ? ['a new text from A\n', 'start\nand B\n'] : ['start\n']);
  });
}

test('a folder rename carries notes with capital extensions', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a } = await syncedComputers({ 'folder/a.md': 'a\n' });
  fs.writeFileSync(path.join(a.tree, 'folder', 'README.MD'), 'read me\n');
  git(a.tree, ['--git-dir', a.sync.gitDir, '--work-tree', a.tree, 'add', 'folder/README.MD']);
  git(a.sync.dir, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'track it']);
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'Folder'));
  assert.deepEqual(await a.sync.commit(), { ok: true });
  const names = committed(a.sync);
  assert.ok(names.includes('Folder/a.md') && names.every((n) => n.startsWith('Folder/')), names.join(', '));
  if (IGNORES_CASE) assert.deepEqual(names, ['Folder/README.MD', 'Folder/a.md']);
});

test('a picture that grew over the cap and was renamed by capitals only keeps its committed version', { skip: !gitAvailable ? 'git not installed' : !IGNORES_CASE && 'needs a disk that ignores case' }, async () => {
  const { a, b } = await syncedComputers({ 'photo.png': 'small\n' });
  fs.writeFileSync(path.join(a.tree, 'photo.png'), Buffer.alloc(MAX_PICTURE_BYTES + 1, 8));
  fs.renameSync(path.join(a.tree, 'photo.png'), path.join(a.tree, 'Photo.png'));
  for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(committed(a.sync), ['Photo.png']);
  assert.deepEqual(b.files(), ['Photo.png']);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Photo.png'), 'utf8'), 'small\n');
});

const needsIgnoredCase = { skip: !gitAvailable ? 'git not installed' : !IGNORES_CASE && 'needs a disk that ignores case' };

test('a picture over the cap does not hold back a case-only rename of its folder', needsIgnoredCase, async () => {
  const { a, b } = await syncedComputers({ 'folder/a.md': 'a\n', 'folder/photo.png': 'small\n' });
  fs.writeFileSync(path.join(a.tree, 'folder', 'photo.png'), Buffer.alloc(MAX_PICTURE_BYTES + 1, 8));
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'Folder'));
  for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(committed(a.sync), ['Folder/a.md', 'Folder/photo.png']);
  assert.deepEqual(b.files(), ['Folder/a.md', 'Folder/photo.png']);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Folder', 'photo.png'), 'utf8'), 'small\n');
});

test('a tracked note that is now ignored stays in history through a case-only rename', needsIgnoredCase, async () => {
  const { a } = await syncedComputers({ 'note.md': 'one\n' });
  fs.writeFileSync(path.join(a.tree, '.gitignore'), 'note.md\nNote.md\n');
  fs.renameSync(path.join(a.tree, 'note.md'), path.join(a.tree, 'Note.md'));
  fs.writeFileSync(path.join(a.tree, 'Note.md'), 'two\n');
  assert.deepEqual(await a.sync.commit(), { ok: true });
  assert.deepEqual(committed(a.sync), ['Note.md']);
  assert.equal(git(a.sync.dir, ['show', 'HEAD:Note.md']), 'two');
});

test('a note renamed two ways with the same line edited keeps both texts and no conflict marks', { skip: !gitAvailable && 'git not installed' }, async () => {
  const lines = (word) => 'one\ntwo\nthree\n' + word + '\nfive\nsix\nseven\n';
  const { a, b } = await syncedComputers({ 'note.md': lines('four') });
  for (const [c, name, word] of [[a, 'Note.md', 'from A'], [b, 'NOTE.md', 'from B']]) {
    fs.renameSync(path.join(c.tree, 'note.md'), path.join(c.tree, name));
    fs.writeFileSync(path.join(c.tree, name), lines(word));
  }
  assert.equal((await a.sync.sync()).ok, true);
  const merged = await b.sync.sync();
  assert.equal(merged.ok, true);
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  assert.equal(b.files().length, 2);
  assert.equal(fs.readFileSync(path.join(b.tree, 'NOTE.md'), 'utf8'), lines('from B'));
  const copy = b.files().find((f) => f.includes('(conflict '));
  assert.equal(fs.readFileSync(path.join(b.tree, copy), 'utf8'), lines('from A'));
});

test('two new notes of one name in a folder renamed two ways are both kept', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'folder/one.md': 'one\n' });
  for (const [c, name] of [[a, 'FOLDER'], [b, 'Folder']]) {
    fs.renameSync(path.join(c.tree, 'folder'), path.join(c.tree, name));
    fs.writeFileSync(path.join(c.tree, name, 'new.md'), 'from ' + name + '\n');
  }
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  assert.equal(b.files().length, 3);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Folder', 'new.md'), 'utf8'), 'from Folder\n');
  const copy = b.files().find((f) => f.includes('(conflict '));
  assert.equal(fs.readFileSync(path.join(b.tree, copy), 'utf8'), 'from FOLDER\n');
});

test('a note moved into a renamed folder never replaces the one already there', { skip: !gitAvailable ? 'git not installed' : IGNORES_CASE && 'needs a disk that respects case' }, async () => {
  const { a, b } = await syncedComputers({ 'folder/Note.md': 'upper\n', 'folder/note.md': 'lower\n' });
  fs.writeFileSync(path.join(a.tree, 'folder', 'note.md'), 'lower\nedited on A\n');
  fs.renameSync(path.join(b.tree, 'folder'), path.join(b.tree, 'Folder'));
  fs.writeFileSync(path.join(b.tree, 'Folder', 'note.md'), 'a new text from B\n');
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  assert.equal(fs.readFileSync(path.join(b.tree, 'Folder', 'note.md'), 'utf8'), 'a new text from B\n');
  const texts = b.files().map((f) => fs.readFileSync(path.join(b.tree, f), 'utf8')).sort();
  assert.deepEqual(texts, ['a new text from B\n', 'lower\nedited on A\n', 'upper\n']);
});

test('a new note that git moves beside another spelling is kept', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'new/Note.md': 'the first note\n', 'old/a.md': 'a\n' });
  fs.renameSync(path.join(a.tree, 'old', 'a.md'), path.join(a.tree, 'new', 'a.md'));
  fs.writeFileSync(path.join(b.tree, 'old', 'note.md'), 'an unrelated note\n');
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  const texts = a.files().map((f) => fs.readFileSync(path.join(a.tree, f), 'utf8')).sort();
  assert.deepEqual(texts, ['a\n', 'an unrelated note\n', 'the first note\n']);
});

for (const mergedOn of ['the editing computer', 'the moving computer']) {
  test("a draft that takes over a note's name keeps the edits made to both elsewhere, merged on " + mergedOn, { skip: !gitAvailable && 'git not installed' }, async () => {
    const lines = (word) => [1, 2, 3, 4, 5, 6].map((n) => word + ' ' + n + '\n').join('');
    const { a, b } = await syncedComputers({ 'draft.md': lines('draft'), 'note.md': lines('note') });
    fs.rmSync(path.join(b.tree, 'note.md'));
    fs.renameSync(path.join(b.tree, 'draft.md'), path.join(b.tree, 'Note.md'));
    fs.writeFileSync(path.join(a.tree, 'note.md'), lines('note') + 'note edited\n');
    fs.writeFileSync(path.join(a.tree, 'draft.md'), lines('draft') + 'draft edited\n');
    const order = mergedOn === 'the editing computer' ? [b, a] : [a, b];
    for (const c of order.concat(order)) assert.equal((await c.sync.sync()).ok, true);
    assert.deepEqual(a.files(), b.files());
    const texts = a.files().map((f) => fs.readFileSync(path.join(a.tree, f), 'utf8')).sort();
    assert.deepEqual(texts, [lines('draft') + 'draft edited\n', lines('note') + 'note edited\n']);
  });
}

const respectsCase = { skip: !gitAvailable ? 'git not installed' : IGNORES_CASE && 'needs a disk that respects case' };

test('deleting one note and editing another whose name differs in capitals does both', respectsCase, async () => {
  const { a, b } = await syncedComputers({ 'NOTE.md': 'upper\n', 'Note.md': 'middle\n', 'note.md': 'lower\n' });
  fs.rmSync(path.join(a.tree, 'NOTE.md'));
  fs.rmSync(path.join(a.tree, 'note.md'));
  fs.writeFileSync(path.join(a.tree, 'Note.md'), 'middle\nedited\n');
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) {
    assert.deepEqual(c.files(), ['Note.md']);
    assert.equal(fs.readFileSync(path.join(c.tree, 'Note.md'), 'utf8'), 'middle\nedited\n');
  }
});

test('a folder renamed inside one spelling of its parent leaves the other parent alone', respectsCase, async () => {
  const { a, b } = await syncedComputers({ 'folder/sub/a.md': 'a\n' });
  fs.renameSync(path.join(a.tree, 'folder', 'sub'), path.join(a.tree, 'folder', 'SUB'));
  fs.mkdirSync(path.join(b.tree, 'Folder', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(b.tree, 'Folder', 'sub', 'b.md'), 'b\n');
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.deepEqual(c.files(), ['Folder/sub/b.md', 'folder/SUB/a.md']);
});

test('two notes that arrive under one name on this disk both keep their text', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, elsewhere } = await syncedComputers({ 'Start.md': 'start\n', 'note.md': 'first\n' });
  elsewhere({ 'NOTE.md': 'second\n', 'Note.md': 'first\n', 'Start.md': 'start\n' });
  for (let i = 0; i < 3; i++) assert.equal((await a.sync.sync()).ok, true);
  const texts = a.files().map((f) => fs.readFileSync(path.join(a.tree, f), 'utf8')).sort();
  assert.deepEqual(texts, ['first\n', 'second\n', 'start\n']);
});

test('a conflict copy is reported under the name it ends with when its folder is renamed', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'folder/keep.md': 'keep\n', 'folder/note.md': 'start\n' });
  const reported = [];
  for (const c of [a, b]) c.sync.onPulled = (pulled) => { reported.push(...pulled.copies.map((copy) => [c, copy])); };
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'FOLDER'));
  fs.writeFileSync(path.join(a.tree, 'FOLDER', 'note.md'), 'from A\n');
  fs.renameSync(path.join(b.tree, 'folder'), path.join(b.tree, 'Folder'));
  fs.writeFileSync(path.join(b.tree, 'Folder', 'note.md'), 'from B\n');
  for (const c of [a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
  assert.equal(reported.length, 1);
  for (const [c, copy] of reported) assert.ok(c.files().includes(copy), copy + ' is not one of ' + c.files().join(', '));
});

test('deleting one of two spellings of a note elsewhere keeps the other one here', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, elsewhere } = await syncedComputers({ 'Note.md': 'text\n', 'Start.md': 'start\n' });
  elsewhere({ 'Start.md': 'start\n', 'NOTE.md': 'text\n', 'Note.md': 'text\n' });
  assert.equal((await a.sync.sync()).ok, true);
  elsewhere({ 'Start.md': 'start\n', 'Note.md': 'text\n' });
  for (let i = 0; i < 2; i++) assert.equal((await a.sync.sync()).ok, true);
  assert.deepEqual(a.files(), ['Note.md', 'Start.md']);
  assert.equal(fs.readFileSync(path.join(a.tree, 'Note.md'), 'utf8'), 'text\n');
  assert.deepEqual(committed(a.sync), ['Note.md', 'Start.md']);
  elsewhere({ 'Start.md': 'start\n', 'NOTE.md': 'text\n', 'Note.md': 'text\n' });
  assert.equal((await a.sync.sync()).ok, true);
  elsewhere({ 'Start.md': 'start\n', 'note.md': 'text\n' });
  for (let i = 0; i < 2; i++) assert.equal((await a.sync.sync()).ok, true);
  assert.deepEqual(a.files(), ['Start.md', 'note.md']);
  assert.equal(fs.readFileSync(path.join(a.tree, 'note.md'), 'utf8'), 'text\n');
});

const FOLDER_CASES = [
  { skip: needsIgnoredCase.skip, name: 'one folder made with different capitals on two computers settles on one name', start: { 'Start.md': 'start\n' }, onA: { 'Folder/a.md': 'a\n' }, onB: { 'folder/b.md': 'b\n' }, ends: ['Start.md', 'folder/a.md', 'folder/b.md'] },
  { name: 'a folder renamed two ways with a new note settles on one name', start: { 'folder/one.md': 'one\n' }, renameOnA: 'FOLDER', renameOnB: 'Folder', onA: { 'FOLDER/new.md': 'new\n' }, onB: {}, ends: ['Folder/new.md', 'Folder/one.md'] },
  { name: 'a folder renamed on one computer keeps the new name when the other added a note', start: { 'folder/one.md': 'one\n' }, renameOnA: 'Folder', onA: {}, onB: { 'folder/new.md': 'new\n' }, ends: ['Folder/new.md', 'Folder/one.md'] },
];
for (const { skip = !gitAvailable && 'git not installed', name, start, renameOnA, renameOnB, onA, onB, ends } of FOLDER_CASES) {
  test(name, { skip }, async () => {
    const { a, b, head } = await syncedComputers(start);
    for (const [c, renamed, files] of [[a, renameOnA, onA], [b, renameOnB, onB]]) {
      if (renamed) fs.renameSync(path.join(c.tree, 'folder'), path.join(c.tree, renamed));
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(c.tree, rel)), { recursive: true });
        fs.writeFileSync(path.join(c.tree, rel), text);
      }
    }
    for (const c of [a, b, a, b, a, b]) assert.equal((await c.sync.sync()).ok, true);
    const settled = head();
    for (const c of [a, b]) assert.equal((await c.sync.sync()).ok, true);
    assert.equal(head(), settled, 'the syncs settle');
    for (const c of [a, b]) assert.deepEqual(c.files(), ends);
  });
}

test('a folder that cannot be renamed yet fails the sync, and the next one finishes', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await syncedComputers({ 'folder/Note.md': 'note\n' });
  fs.renameSync(path.join(a.tree, 'folder'), path.join(a.tree, 'Folder'));
  assert.equal((await a.sync.sync()).ok, true);
  const rename = fs.renameSync;
  const locked = t.mock.method(fs, 'renameSync', (from, to) => { if (String(to).includes('Folder')) throw new Error('EPERM: locked'); return rename(from, to); });
  const failed = await b.sync.sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /locked/);
  assert.deepEqual(b.files(), ['folder/Note.md']);
  assert.equal(fs.readFileSync(path.join(b.tree, 'folder', 'Note.md'), 'utf8'), 'note\n');
  locked.mock.restore();
  assert.equal((await b.sync.sync()).ok, true);
  assert.deepEqual(b.files(), ['Folder/Note.md']);
});

const SYNC_TEMP = /\.notes-sync-\d+\.tmp$/;
const TYPED = 'typed while the sync ran\n';
const FROM_A = 'words from A\n';
const FROM_PROGRAM = 'from another program\n';
const textsOf = (c) => c.files().map((f) => fs.readFileSync(path.join(c.tree, f), 'utf8')).sort();
const headOf = (c) => git(c.sync.dir, ['rev-parse', 'HEAD']);

function reportsOf(c) {
  const reported = [];
  c.sync.onPulled = (pulled) => { reported.push(...pulled.copies); };
  return reported;
}

async function syncWithMeddling(t, c, { onNote = () => {}, onCopy }) {
  const reported = reportsOf(c);
  const before = headOf(c);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    write(file, ...rest);
    const target = String(file).replace(SYNC_TEMP, '');
    if (target !== String(file)) (target.includes(' (conflict ') ? onCopy : onNote)(target);
  });
  const result = await c.sync.sync();
  t.mock.restoreAll();
  return { b: c, reported, before, result };
}

const takeName = (copy) => fs.appendFileSync(copy, FROM_PROGRAM);

async function syncWhileTyping(t, onCopy) {
  const { a, b } = await syncedComputers({ 'Note.md': 'start\n' });
  fs.writeFileSync(path.join(a.tree, 'Note.md'), FROM_A);
  assert.equal((await a.sync.sync()).ok, true);
  return { a, ...await syncWithMeddling(t, b, { onNote: (note) => fs.writeFileSync(note, TYPED), onCopy }) };
}

function assertNothingMerged({ b, reported, before, result }) {
  assert.equal(result.ok, false);
  assert.match(result.error, /^could not write the conflict copy Note \(conflict [^)]+\)\.md$/);
  assert.equal(b.sync.status().lastError, 'sync failed: ' + result.error);
  assert.deepEqual(reported, []);
  assert.equal(headOf(b), before);
}

async function assertEveryTextKept({ a, b, reported }, texts) {
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  for (const c of [a, b]) {
    assert.deepEqual(textsOf(c), texts);
    assert.equal(fs.readFileSync(path.join(c.tree, 'Note.md'), 'utf8'), TYPED);
  }
  assert.equal(reported.length, 1);
  assert.equal(fs.readFileSync(path.join(b.tree, reported[0]), 'utf8'), FROM_A);
  assert.equal(b.sync.status().lastError, null);
}

test('text that arrives while the note is being typed in is kept in a conflict copy, reported once', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const synced = await syncWhileTyping(t, () => {});
  assert.deepEqual(synced.result, { ok: true });
  assert.deepEqual(textsOf(synced.b), [TYPED, FROM_A]);
  await assertEveryTextKept(synced, [TYPED, FROM_A]);
});

test('a conflict copy whose name is taken at the last moment fails the sync, and the next one keeps every text', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const synced = await syncWhileTyping(t, takeName);
  assertNothingMerged(synced);
  assert.deepEqual(textsOf(synced.b), [FROM_PROGRAM, TYPED]);
  await assertEveryTextKept(synced, [FROM_PROGRAM, TYPED, FROM_A]);
});

for (const taken of [true, false]) {
  test('a conflict copy is not written when the disk cannot say whether its name is free, and the name is ' + (taken ? 'taken' : 'free'), { skip: !gitAvailable && 'git not installed' }, async (t) => {
    const synced = await syncWhileTyping(t, (copy) => {
      if (taken) takeName(copy);
      const stat = fs.statSync;
      t.mock.method(fs, 'statSync', (file, ...rest) => { if (file === copy) throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' }); return stat(file, ...rest); });
    });
    assertNothingMerged(synced);
    const others = taken ? [FROM_PROGRAM] : [];
    assert.deepEqual(textsOf(synced.b), others.concat(TYPED), 'the other file is untouched and no temporary file is left');
    await assertEveryTextKept(synced, others.concat(TYPED, FROM_A));
  });
}

test('a sync that fails on its second conflict copy keeps every text of both notes', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await syncedComputers({ 'First.md': 'start\n', 'Note.md': 'start\n' });
  for (const name of ['First.md', 'Note.md']) fs.writeFileSync(path.join(a.tree, name), name + ' from A\n');
  assert.equal((await a.sync.sync()).ok, true);
  const synced = await syncWithMeddling(t, b, {
    onNote: (note) => fs.writeFileSync(note, path.basename(note) + ' typed\n'),
    onCopy: (copy) => { if (path.basename(copy).startsWith('Note ')) takeName(copy); },
  });
  assertNothingMerged(synced);
  assert.deepEqual(textsOf(b), ['First.md from A\n', 'First.md typed\n', 'Note.md typed\n', FROM_PROGRAM]);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  for (const c of [a, b]) {
    assert.deepEqual([...new Set(textsOf(c))], ['First.md from A\n', 'First.md typed\n', 'Note.md from A\n', 'Note.md typed\n', FROM_PROGRAM]);
    for (const name of ['First.md', 'Note.md']) assert.equal(fs.readFileSync(path.join(c.tree, name), 'utf8'), name + ' typed\n');
  }
});

test('a note kept out of history is never changed when the copy of an arriving note cannot be written', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await syncedComputers({ 'Start.md': 'start\n' });
  const secret = 'only on this computer\n';
  const privateNote = path.join(b.tree, 'Note.md');
  fs.writeFileSync(privateNote, secret);
  b.sync.keptOut = () => [{ id: 'private', filePath: privateNote }];
  fs.writeFileSync(path.join(a.tree, 'Note.md'), FROM_A);
  assert.equal((await a.sync.sync()).ok, true);
  const synced = await syncWithMeddling(t, b, { onCopy: takeName });
  assertNothingMerged(synced);
  assert.deepEqual(textsOf(b), [FROM_PROGRAM, secret, 'start\n']);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.equal(fs.readFileSync(privateNote, 'utf8'), secret);
  assert.deepEqual(textsOf(b), [FROM_PROGRAM, secret, 'start\n', FROM_A]);
  assert.deepEqual(textsOf(a), [FROM_PROGRAM, 'start\n', FROM_A]);
  for (const c of [a, b]) assert.equal(git(c.sync.dir, ['log', '--all', '--format=%h', '-S', secret.trim()]), '');
});

test('two notes that arrive under one name on this disk are not merged when the copy of the second cannot be written', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, elsewhere } = await syncedComputers({ 'Start.md': 'start\n' });
  elsewhere({ 'NOTE.md': 'second\n', 'Note.md': 'first\n', 'Start.md': 'start\n' });
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...rest) => stat(file === path.join(a.tree, 'Note.md') ? path.join(a.tree, 'NOTE.md') : file, ...rest));
  assertNothingMerged(await syncWithMeddling(t, a, { onCopy: takeName }));
  assert.deepEqual(textsOf(a), [FROM_PROGRAM, 'second\n', 'start\n']);
  for (let i = 0; i < 3; i++) assert.equal((await a.sync.sync()).ok, true);
  assert.deepEqual(textsOf(a), ['first\n', FROM_PROGRAM, 'second\n', 'start\n']);
});

async function failHalfway(t, start, onA) {
  const { a, b } = await syncedComputers(Object.assign({ 'Note.md': 'start\n' }, start));
  onA(a);
  fs.writeFileSync(path.join(a.tree, 'Note.md'), FROM_A);
  assert.equal((await a.sync.sync()).ok, true);
  const isNote = (file) => path.basename(file).startsWith('Note');
  const synced = await syncWithMeddling(t, b, { onNote: (note) => { if (isNote(note)) fs.writeFileSync(note, TYPED); }, onCopy: (copy) => { if (isNote(copy)) takeName(copy); } });
  assertNothingMerged(synced);
  return { a, b };
}

async function failAfterRemoving() {
  const { a, b } = await syncedComputers({ 'Gone.md': 'gone\n', 'Note.md': 'start\n', 'Zed.md': 'zed\n' });
  for (const name of ['Gone.md', 'Zed.md']) fs.rmSync(path.join(a.tree, name));
  assert.equal((await a.sync.sync()).ok, true);
  b.sync.discardFile = async (file) => {
    if (path.basename(file) === 'Zed.md') throw new Error('EPERM: Zed.md is open in another program');
    fs.rmSync(file, { force: true });
  };
  const failed = await b.sync.sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Zed\.md is open/);
  assert.deepEqual(b.files(), ['Note.md', 'Zed.md']);
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  return { a, b };
}

test('a note deleted elsewhere and restored there before a failed sync finishes here stays restored on both computers', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await failAfterRemoving();
  fs.writeFileSync(path.join(a.tree, 'Gone.md'), 'gone\n');
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.equal(fs.readFileSync(path.join(c.tree, 'Gone.md'), 'utf8'), 'gone\n');
  assert.deepEqual(a.files(), b.files());
});

test('an edit undone elsewhere after a failed sync here stays undone on both computers', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await failHalfway(t, { 'Edited.md': 'before\n' }, (c) => fs.writeFileSync(path.join(c.tree, 'Edited.md'), 'changed\n'));
  fs.writeFileSync(path.join(a.tree, 'Edited.md'), 'before\n');
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.equal(fs.readFileSync(path.join(c.tree, 'Edited.md'), 'utf8'), 'before\n');
  assert.deepEqual(a.files(), b.files());
});

const appliedFile = (c) => path.join(c.sync.gitDir, 'notes-sync-applied.json');
const inHead = (c, rel) => git(c.sync.dir, ['ls-tree', '--name-only', 'HEAD', '--', rel]);

test('notes a failed sync changed are not saved as this computer\'s own edits, and the next sync finishes them', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await failAfterRemoving();
  assert.ok(fs.existsSync(appliedFile(b)));
  assert.equal(fs.existsSync(path.join(b.tree, 'Gone.md')), false);
  fs.writeFileSync(path.join(b.tree, 'New.md'), 'new\n');
  assert.deepEqual(await b.sync.commit(undefined, { pull: false }), { ok: true });
  assert.equal(inHead(b, 'Gone.md'), 'Gone.md');
  assert.equal(inHead(b, 'New.md'), 'New.md');
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.equal(fs.existsSync(path.join(c.tree, 'Gone.md')), false);
  assert.deepEqual(a.files(), b.files());
  assert.equal(fs.existsSync(appliedFile(b)), false);
});

test('a note edited here after a failed sync changed it keeps the edit on both computers', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await failHalfway(t, { 'Edited.md': 'before\n' }, (c) => fs.writeFileSync(path.join(c.tree, 'Edited.md'), 'changed\n'));
  assert.equal(fs.readFileSync(path.join(b.tree, 'Edited.md'), 'utf8'), 'changed\n');
  fs.writeFileSync(path.join(b.tree, 'Edited.md'), 'mine\n');
  assert.deepEqual(await b.sync.commit(undefined, { pull: false }), { ok: true });
  assert.equal(git(b.sync.dir, ['show', 'HEAD:Edited.md']), 'mine');
  assert.equal(fs.existsSync(appliedFile(b)) && Object.hasOwn(JSON.parse(fs.readFileSync(appliedFile(b), 'utf8')).notes, 'Edited.md'), false);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.equal(fs.readFileSync(path.join(c.tree, 'Edited.md'), 'utf8'), 'mine\n');
  assert.deepEqual(a.files(), b.files());
});

test('two failed syncs in a row both stay unfinished until one succeeds, and an undo elsewhere still holds', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Edited.md': 'before\n', 'Gone.md': 'gone\n' });
  fs.writeFileSync(path.join(a.tree, 'Edited.md'), 'changed\n');
  fs.rmSync(path.join(a.tree, 'Gone.md'));
  assert.equal((await a.sync.sync()).ok, true);
  b.sync.discardFile = async () => { throw new Error('EPERM: the recycle bin is busy'); };
  assert.match((await b.sync.sync()).error, /recycle bin is busy/);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Edited.md'), 'utf8'), 'changed\n');
  fs.writeFileSync(path.join(a.tree, 'Edited.md'), 'before\n');
  assert.equal((await a.sync.sync()).ok, true);
  assert.match((await b.sync.sync()).error, /recycle bin is busy/);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Edited.md'), 'utf8'), 'before\n');
  assert.ok(fs.existsSync(appliedFile(b)));
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) {
    assert.deepEqual(c.files(), ['Edited.md']);
    assert.equal(fs.readFileSync(path.join(c.tree, 'Edited.md'), 'utf8'), 'before\n');
  }
  assert.equal(fs.existsSync(appliedFile(b)), false);
});

test('a sync that changed the notes but could not record the new version leaves them unfinished, and a restore elsewhere holds', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Gone.md': 'gone\n', 'Note.md': 'start\n' });
  fs.rmSync(path.join(a.tree, 'Gone.md'));
  assert.equal((await a.sync.sync()).ok, true);
  fs.writeFileSync(path.join(b.tree, 'Local.md'), 'only here\n');
  const lock = path.join(b.sync.gitDir, 'refs', 'heads', 'main.lock');
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); fs.writeFileSync(lock, ''); };
  const failed = await b.sync.sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /main\.lock|cannot lock/);
  assert.deepEqual(JSON.parse(fs.readFileSync(appliedFile(b), 'utf8')).notes, { 'Gone.md': null });
  fs.rmSync(lock);
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  assert.equal(fs.existsSync(path.join(b.tree, 'Gone.md')), false);
  fs.writeFileSync(path.join(a.tree, 'Gone.md'), 'gone\n');
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) {
    assert.equal(fs.readFileSync(path.join(c.tree, 'Gone.md'), 'utf8'), 'gone\n');
    assert.equal(fs.readFileSync(path.join(c.tree, 'Local.md'), 'utf8'), 'only here\n');
  }
});

test('a first sync that fails halfway on a new computer does not bring back a note deleted elsewhere since', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { one, two } = await twoComputers();
  const withFiles = (c) => Object.assign(c, { files: () => fs.readdirSync(c.tree).sort() });
  const a = withFiles(one), b = withFiles(two);
  for (const name of ['Early.md', 'Note.md']) fs.writeFileSync(path.join(a.tree, name), name + '\n');
  assert.equal((await a.sync.sync()).ok, true);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    write(file, ...rest);
    const target = String(file).replace(SYNC_TEMP, '');
    if (target === String(file)) return;
    if (target.includes(' (conflict ')) takeName(target);
    else if (path.basename(target) === 'Note.md') write(target, TYPED);
  });
  const failed = await b.sync.sync();
  t.mock.restoreAll();
  assert.match(failed.error, /^could not write the conflict copy Note \(conflict [^)]+\)\.md$/);
  assert.throws(() => git(b.sync.dir, ['rev-parse', '--verify', '-q', 'HEAD']), 'this computer has no version yet');
  assert.equal(fs.readFileSync(path.join(b.tree, 'Early.md'), 'utf8'), 'Early.md\n');
  fs.rmSync(path.join(a.tree, 'Early.md'));
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.equal(fs.existsSync(path.join(c.tree, 'Early.md')), false);
  assert.deepEqual(a.files(), b.files());
});

test('a note a failed sync removed that is now kept out of history is not put back into history', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { b } = await failAfterRemoving();
  b.sync.keptOut = () => [{ id: 'private', filePath: path.join(b.tree, 'Gone.md') }];
  fs.writeFileSync(path.join(b.tree, 'New.md'), 'new\n');
  assert.deepEqual(await b.sync.commit(undefined, { pull: false }), { ok: true });
  assert.equal(inHead(b, 'Gone.md'), '');
  assert.equal(inHead(b, 'New.md'), 'New.md');
});

test('a list of unfinished notes that cannot be read stops the sync and the next version, and nothing on disk changes', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Gone.md': 'gone\n' });
  fs.rmSync(path.join(a.tree, 'Gone.md'));
  assert.equal((await a.sync.sync()).ok, true);
  fs.mkdirSync(appliedFile(b));
  fs.writeFileSync(path.join(b.tree, 'New.md'), 'new\n');
  const failed = await b.sync.sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /could not read which notes the last sync left unfinished/);
  assert.deepEqual(b.files(), ['Gone.md', 'New.md']);
  assert.equal(inHead(b, 'New.md'), '');
  fs.rmdirSync(appliedFile(b));
  assert.equal((await b.sync.sync()).ok, true);
  assert.deepEqual(b.files(), ['New.md']);
});

for (const [name, text] of [['not JSON', 'not json'], ['not a list of notes', '["Gone.md"]'], ['for no known version', '{"theirs":"main","notes":{"Gone.md":null}}'], ['an entry that is no version', '{"theirs":"' + 'a'.repeat(40) + '","notes":{"Gone.md":5}}']]) {
  test('a list of unfinished notes that is ' + name + ' counts as empty and is cleared by the next sync', { skip: !gitAvailable && 'git not installed' }, async () => {
    const { b } = await syncedComputers({ 'Gone.md': 'gone\n' });
    fs.writeFileSync(appliedFile(b), text);
    fs.rmSync(path.join(b.tree, 'Gone.md'));
    assert.equal((await b.sync.sync()).ok, true);
    assert.equal(inHead(b, 'Gone.md'), '');
    assert.equal(fs.existsSync(appliedFile(b)), false);
  });
}

test('a sync that finishes leaves no list of unfinished notes, also after pulling changes', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Gone.md': 'gone\n', 'Note.md': 'start\n' });
  fs.rmSync(path.join(a.tree, 'Gone.md'));
  fs.writeFileSync(path.join(a.tree, 'Note.md'), FROM_A);
  assert.equal((await a.sync.sync()).ok, true);
  assert.equal((await b.sync.sync()).ok, true);
  assert.deepEqual(b.files(), ['Note.md']);
  for (const c of [a, b]) assert.equal(fs.existsSync(appliedFile(c)), false);
});

test('switching to a new empty repository after a failed sync saves the notes as they are here', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { b } = await failAfterRemoving();
  const fresh = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', fresh]);
  await b.sync.configure({ gitEnabled: true, gitRemote: fresh });
  assert.equal((await b.sync.sync()).ok, true);
  assert.equal(fs.existsSync(appliedFile(b)), false);
  fs.writeFileSync(path.join(b.tree, 'Later.md'), 'later\n');
  assert.equal((await b.sync.sync()).ok, true);
  assert.equal(inHead(b, 'Gone.md'), '');
  assert.equal(git(fresh, ['ls-tree', '--name-only', 'main', '--', 'Gone.md']), '');
});

test('syncs that keep failing after a conflict leave one conflict copy, not one more each time', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Alpha.md': 'start\n', 'Zed.md': 'zed\n' });
  fs.writeFileSync(path.join(a.tree, 'Alpha.md'), FROM_A);
  fs.rmSync(path.join(a.tree, 'Zed.md'));
  assert.equal((await a.sync.sync()).ok, true);
  fs.writeFileSync(path.join(b.tree, 'Alpha.md'), 'from B\n');
  b.sync.discardFile = async () => { throw new Error('EPERM: Zed.md is open in another program'); };
  const copies = () => b.files().filter((f) => f.includes(' (conflict '));
  for (let i = 0; i < 3; i++) {
    assert.match((await b.sync.sync()).error, /Zed\.md is open/);
    assert.equal(copies().length, 1);
  }
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  for (const c of [a, b]) assert.deepEqual(textsOf(c), ['from B\n', FROM_A]);
});

test('a note renamed elsewhere and edited here stays in the folder when the sync stops before the new name is written', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { a, b } = await syncedComputers({ 'Alpha.md': 'one\ntwo\nthree\nfour\n' });
  fs.renameSync(path.join(a.tree, 'Alpha.md'), path.join(a.tree, 'Zoo.md'));
  assert.equal((await a.sync.sync()).ok, true);
  const edited = 'one\ntwo\nthree\nfour from B\n';
  fs.writeFileSync(path.join(b.tree, 'Alpha.md'), edited);
  const synced = await syncWithMeddling(t, b, { onNote: (note) => { if (path.basename(note) === 'Zoo.md') fs.writeFileSync(note, FROM_PROGRAM); }, onCopy: takeName });
  assert.equal(synced.result.ok, false);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Alpha.md'), 'utf8'), edited);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  assert.deepEqual(a.files(), b.files());
  for (const c of [a, b]) assert.ok(textsOf(c).includes(edited));
});

test('switching to another repository after a failed sync keeps the text that sync brought, and sends it there', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const { b } = await failHalfway(t, { 'Edited.md': 'before\n' }, (c) => fs.writeFileSync(path.join(c.tree, 'Edited.md'), 'changed\n'));
  const other = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', other]);
  const c = { tree: tmpDir('notes-git-three-') };
  c.sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => c.tree });
  await c.sync.configure({ gitEnabled: true, gitRemote: other });
  fs.writeFileSync(path.join(c.tree, 'Other.md'), 'other\n');
  assert.equal((await c.sync.sync()).ok, true);
  await b.sync.configure({ gitEnabled: true, gitRemote: other });
  for (let i = 0; i < 2; i++) assert.equal((await b.sync.sync()).ok, true);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Edited.md'), 'utf8'), 'changed\n');
  assert.equal(git(other, ['show', 'main:Edited.md']), 'changed');
  assert.equal(fs.existsSync(appliedFile(b)), false);
});

test('a file that a failed sync wrote where a folder now arrives makes way for it, and the sync finishes', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Note.md': 'start\n', 'Zed.md': 'zed\n' });
  fs.writeFileSync(path.join(a.tree, 'Box.md'), 'box\n');
  fs.rmSync(path.join(a.tree, 'Zed.md'));
  assert.equal((await a.sync.sync()).ok, true);
  b.sync.discardFile = async () => { throw new Error('EPERM: Zed.md is open in another program'); };
  assert.equal((await b.sync.sync()).ok, false);
  assert.equal(fs.readFileSync(path.join(b.tree, 'Box.md'), 'utf8'), 'box\n');
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  fs.rmSync(path.join(a.tree, 'Box.md'));
  fs.mkdirSync(path.join(a.tree, 'Box.md'));
  fs.writeFileSync(path.join(a.tree, 'Box.md', 'In.md'), 'in\n');
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) assert.deepEqual(c.files(), ['Box.md/In.md', 'Note.md']);
  assert.equal(fs.existsSync(appliedFile(b)), false);
});

test('a case-only rename that a failed sync made, renamed back elsewhere, keeps the note on both computers', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'note.md': 'text\n', 'Zed.md': 'zed\n' });
  fs.renameSync(path.join(a.tree, 'note.md'), path.join(a.tree, 'Note.md'));
  fs.rmSync(path.join(a.tree, 'Zed.md'));
  assert.equal((await a.sync.sync()).ok, true);
  b.sync.discardFile = async () => { throw new Error('EPERM: Zed.md is open in another program'); };
  assert.equal((await b.sync.sync()).ok, false);
  assert.deepEqual(b.files(), ['Note.md', 'Zed.md']);
  b.sync.discardFile = async (file) => { fs.rmSync(file, { force: true }); };
  fs.renameSync(path.join(a.tree, 'Note.md'), path.join(a.tree, 'note.md'));
  assert.equal((await a.sync.sync()).ok, true);
  for (const c of [b, a, b, a]) assert.equal((await c.sync.sync()).ok, true);
  for (const c of [a, b]) {
    assert.deepEqual(c.files(), ['note.md']);
    assert.equal(fs.readFileSync(path.join(c.tree, 'note.md'), 'utf8'), 'text\n');
  }
});

test('a sync that cannot save which notes it changed says so in its error', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a, b } = await syncedComputers({ 'Gone.md': 'gone\n', 'Zed.md': 'zed\n' });
  for (const name of ['Gone.md', 'Zed.md']) fs.rmSync(path.join(a.tree, name));
  assert.equal((await a.sync.sync()).ok, true);
  fs.mkdirSync(appliedFile(b) + '.tmp');
  b.sync.discardFile = async (file) => {
    if (path.basename(file) === 'Zed.md') throw new Error('EPERM: Zed.md is open in another program');
    fs.rmSync(file, { force: true });
  };
  const failed = await b.sync.sync();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /^EPERM: Zed\.md is open in another program; could not save which notes this sync changed: /);
});

test('the list of unfinished notes keeps only paths inside the notes folder with a known version', () => {
  const { readApplied } = require('../../src/git-pull.mts');
  const gitDir = tmp();
  const oid = 'b'.repeat(40);
  const notes = { 'Folder/Note.md': oid, 'Gone.md': null, '../Outside.md': oid, 'Folder/../../Up.md': oid, '/Root.md': oid, 'C:/Drive.md': oid, 'Back\\slash.md': oid, './Here.md': oid, 'a//b.md': oid, '.trash/Old.md': oid, 'notes.json': oid, 'Short.md': 'abc', 'Number.md': 5 };
  fs.writeFileSync(path.join(gitDir, 'notes-sync-applied.json'), JSON.stringify({ theirs: oid, notes }));
  const applied = readApplied(gitDir);
  assert.equal(applied.theirs, oid);
  assert.deepEqual(Object.fromEntries(applied.notes), { 'Folder/Note.md': oid, 'Gone.md': null });
  assert.deepEqual(Object.fromEntries(readApplied(tmp()).notes), {});
});

test('a case-only rename outside ASCII leaves one name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a } = await syncedComputers({ 'école.md': 'school\n' });
  fs.renameSync(path.join(a.tree, 'école.md'), path.join(a.tree, 'École.md'));
  assert.deepEqual(await a.sync.commit(), { ok: true });
  assert.deepEqual(committed(a.sync), ['École.md']);
});

test('a note that replaces a folder of the same name is committed', { skip: !gitAvailable && 'git not installed' }, async () => {
  const { a } = await syncedComputers({ 'Plan.md/a.md': 'inside\n' });
  fs.rmSync(path.join(a.tree, 'Plan.md'), { recursive: true });
  fs.writeFileSync(path.join(a.tree, 'Plan.md'), 'a note now\n');
  assert.deepEqual(await a.sync.commit(), { ok: true });
  assert.deepEqual(committed(a.sync), ['Plan.md']);
});

test('a case-only rename is committed when an edit or a new note was staged under the old name', { skip: !gitAvailable && 'git not installed' }, async () => {
  const tree = tmpDir('notes-git-staged-');
  const sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.writeFileSync(path.join(tree, 'note.md'), 'one\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  fs.writeFileSync(path.join(tree, 'note.md'), 'one\ntwo\n');
  fs.writeFileSync(path.join(tree, 'new.md'), 'new\n');
  git(tree, ['--git-dir', sync.gitDir, '--work-tree', tree, 'add', 'note.md', 'new.md']);
  fs.renameSync(path.join(tree, 'note.md'), path.join(tree, 'Note.md'));
  fs.renameSync(path.join(tree, 'new.md'), path.join(tree, 'New.md'));
  fs.writeFileSync(path.join(tree, 'Note.md'), 'one\ntwo\nthree\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(committed(sync), ['New.md', 'Note.md']);
  assert.equal(git(sync.dir, ['show', 'HEAD:Note.md']), 'one\ntwo\nthree');
});

test('a commit fails and the next one works when git cannot list the new files', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const tree = tmpDir('notes-git-unlisted-');
  const sync = new GitSync(tmp(), { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.writeFileSync(path.join(tree, 'note.md'), 'note\n');
  const inTree = sync._inTree.bind(sync);
  const broken = t.mock.method(sync, '_inTree', async (at, args, ...rest) => (args.includes('--others') ? { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'boom' } : inTree(at, args, ...rest)));
  assert.deepEqual(await sync.commit(), { ok: false, error: 'boom' });
  assert.equal(sync.status().commits, 0);
  broken.mock.restore();
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(committed(sync), ['note.md']);
});

test('files outside the notes folder keep their history by id at .linked, and a problem with them never blocks the notes folder', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const tree = tmpDir('notes-git-tree3-');
  const outside = tmpDir('notes-git-outside-');
  const at = (id, leaf) => '.linked/' + id.slice(0, 2) + '/' + id + '/' + leaf;
  const files = () => git(dir + '/history', ['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort();
  const versions = async (sync, id) => { const commits = await sync.linkedHistory(id, 10); const texts = []; await sync.eachFileAt(commits, (i, text) => { texts[i] = text; }); return texts; };
  const A = 'a1111111-aaaa-4aaa-8aaa-111111111111', B = 'b2222222-bbbb-4bbb-8bbb-222222222222', G = 'c3333333-cccc-4ccc-8ccc-333333333333';
  fs.writeFileSync(path.join(tree, 'Home.md'), 'home one\n');
  const agents = path.join(outside, 'AGENTS.md'), memory = path.join(outside, 'memory.md'), big = path.join(outside, 'big.log');
  fs.writeFileSync(agents, '\uFEFFagents one\r\n');
  fs.writeFileSync(memory, 'memory one\n');
  fs.writeFileSync(big, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
  let linked = [{ id: A, filePath: agents }, { id: B, filePath: memory }, { id: 'd4444444', filePath: big }, { id: '../escape', filePath: agents }];
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree, linkedFiles: () => linked });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(files(), [at(A, 'AGENTS.md'), at(B, 'memory.md'), 'Home.md'], 'readable files by id and name; over 4 MB and unsafe ids stay out');
  assert.deepEqual(await sync.commit(), { ok: true, nothingToCommit: true });

  fs.writeFileSync(agents, '\uFEFFagents two\r\n');
  assert.deepEqual(await sync.commit(), { ok: true }, 'an edit made outside Notes is a new version');
  const renamed = path.join(outside, 'AGENTS renamed.md');
  fs.renameSync(agents, renamed);
  fs.writeFileSync(renamed, 'agents three\n');
  fs.unlinkSync(memory);
  linked = [{ id: A, filePath: renamed }, { id: B, filePath: memory }];
  fs.mkdirSync(path.join(tree, '.linked'));
  fs.writeFileSync(path.join(tree, '.linked', 'own.md'), 'a real folder of that name\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(files(), [at(A, 'AGENTS renamed.md'), 'Home.md'], 'a missing file leaves the tree; a real .linked folder stays out');
  assert.deepEqual(await versions(sync, A), ['agents three\n', '\uFEFFagents two\r\n', '\uFEFFagents one\r\n'], 'history follows the id across a rename, byte for byte');
  assert.deepEqual(await versions(sync, B), ['memory one\n'], 'a removed file keeps its versions');

  const stage = sync._stageLinked;
  sync._stageLinked = async () => ({ ok: false, code: 1, stdout: '', stderr: 'boom', error: 'boom' });
  fs.writeFileSync(path.join(tree, 'Home.md'), 'home two\n');
  assert.deepEqual(await sync.commit(), { ok: true }, 'the notes folder still commits');
  assert.deepEqual(files(), [at(A, 'AGENTS renamed.md'), 'Home.md'], 'linked files keep their last good state');
  assert.match(sync.status().lastError || '', /outside the notes folder.*boom/);
  sync._stageLinked = stage;

  const realStat = fs.promises.stat;
  fs.promises.stat = (p, ...rest) => (p === renamed ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : realStat.call(fs.promises, p, ...rest));
  fs.writeFileSync(path.join(tree, 'Home.md'), 'home busy\n');
  try { assert.deepEqual(await sync.commit(), { ok: true }); } finally { fs.promises.stat = realStat; }
  assert.deepEqual(files(), [at(A, 'AGENTS renamed.md'), 'Home.md'], 'a file that cannot be read for now keeps its last version');

  fs.writeFileSync(path.join(outside, '.git'), 'gitdir: elsewhere\n');
  linked = [{ id: G, filePath: path.join(outside, '.git') }];
  fs.writeFileSync(path.join(tree, 'Home.md'), 'home three\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(sync.status().lastError, null, 'the error clears once linked files stage again');
  assert.deepEqual(files(), [at(G, 'file'), 'Home.md'], 'a name git refuses is kept under a plain leaf; unlinked files leave');
  assert.equal((await sync.fileHistory('Home.md', 10)).length, 4, 'the notes folder history is untouched');
  const hashed = await sync._hashFiles([renamed, path.join(outside, 'nope.md'), path.join(outside, '.git')]);
  assert.equal(hashed[1], null, 'a file that cannot be read costs its own slot');
  assert.match(hashed[0] + hashed[2], /^[0-9a-f]{80}$/, 'the rest of the batch is still hashed');
});

test('typing with short pauses makes no version; one comes after the quiet, and a pause, a blur or a note switch has no say', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const dir = tmp();
  const write = (v, body) => fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ v, notes: [{ id: 'n1', body }] }));
  write(1, '');
  const sync = new GitSync(dir, { timing: { quietMs: 2500, maxWaitMs: 60000 } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  const commit = t.mock.method(sync, 'commit');
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const commits = () => sync.status().commits;

  const sentences = ['Half a sent', 'Half a sentence, finished.', 'Half a sentence, finished.\n\nA new paragraph.', 'Half a sentence, finished.\n\nA new paragraph. And mo'];
  for (let i = 0; i < sentences.length; i++) {
    write(i + 2, sentences[i]);
    sync.noteChanged();
    await settle(150);
    assert.equal(commits(), 0);
    assert.equal(sync.status().pending, true);
  }
  for (const gone of ['attentionLost', 'attentionBack', 'settle']) assert.equal(typeof sync[gone], 'undefined');

  await firstCommit(commit);
  assert.equal(commits(), 1, sync.status().lastError || '');
  assert.equal(sync.status().pending, false);
  assert.equal(await sync.eachNotesAt([(await sync.history(1))[0].hash], (_i, text) => { assert.match(text, /And mo/); }), true);
  await settle(400);
  assert.equal(commits(), 1);
  await sync.flush();
});

test('continuous typing still gets a version at the cap', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { timing: { quietMs: 5000, maxWaitMs: 600 } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  const commit = t.mock.method(sync, 'commit');
  for (let i = 2; i < 12 && commit.mock.callCount() === 0; i++) {
    fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":' + i + '}');
    sync.noteChanged();
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(commit.mock.callCount(), 1, 'the cap started a version while the typing went on');
  await firstCommit(commit);
  assert.equal(sync.status().commits, 1, sync.status().lastError || '');
  await sync.flush();
});

test('quitting and Save a version now do not wait for the quiet', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { timing: { quietMs: 60000, maxWaitMs: 600000 } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":2}');
  sync.noteChanged();
  assert.equal((await sync.commit('manual commit')).ok, true);
  assert.equal(sync.status().commits, 1);
  assert.equal(sync.status().pending, false);
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":3}');
  sync.noteChanged();
  await sync.flush();
  assert.equal(sync.status().commits, 2);
  assert.equal(sync.timer, null);
});

test('a background sync is not due while edits wait for their quiet, so it cannot cut a version early', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { timing: { quietMs: 60000, maxWaitMs: 600000 } });
  await sync.configure({ gitEnabled: true, gitRemote: 'https://example.invalid/notes.git' });
  assert.equal(sync.syncDue(0), true);
  sync.noteChanged();
  assert.equal(sync.syncDue(0), false);
  sync.state.remote = '';
  await sync.flush();
  sync.state.remote = 'https://example.invalid/notes.git';
  assert.equal(sync.syncDue(0), true);
});

test('a change does nothing while history is off', () => {
  const sync = new GitSync(tmp());
  sync.noteChanged();
  assert.equal(sync.timer, null);
  assert.equal(sync.status().pending, false);
});

test('built without a debounce, history uses the default version timing; a debounce sets every delay', () => {
  const { DEFAULT_TIMING } = require('../../src/version-timing.mts');
  assert.deepEqual(new GitSync(tmp()).clock.timing, DEFAULT_TIMING);
  assert.deepEqual(new GitSync(tmp(), { debounceMs: undefined }).clock.timing, DEFAULT_TIMING);
  assert.equal(new GitSync(tmp(), { debounceMs: 10 }).clock.timing.quietMs, 10);
  assert.equal(new GitSync(tmp(), { debounceMs: 10, timing: { quietMs: 99 } }).clock.timing.quietMs, 99);
});

test('a failed commit attempt restarts the wait cap instead of leaving every later change due at once', { skip: !gitAvailable && 'git not installed' }, async (t) => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"v":1}');
  const sync = new GitSync(dir, { timing: { quietMs: 20, maxWaitMs: 500 }, beforeSnapshot: () => { throw new Error('no snapshot today'); } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  const commit = t.mock.method(sync, 'commit');
  sync.noteChanged();
  await firstCommit(commit);
  assert.match(sync.status().lastError, /no snapshot today/);
  assert.equal(sync.clock.pendingSince, null);
  await sync.flush();
});

test('an edit made while a version is being written keeps its own wait: no early sync, and quitting still versions it', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const file = path.join(dir, 'notes.json');
  fs.writeFileSync(file, '{"v":1}');
  let editDuringCommit = true;
  const sync = new GitSync(dir, { timing: { quietMs: 60000, maxWaitMs: 600000 }, beforeSnapshot: () => {
    if (!editDuringCommit) return;
    editDuringCommit = false;
    sync.noteChanged();
  } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  sync.noteChanged();
  assert.equal((await sync.commit('first')).ok, true);
  assert.equal(sync.status().commits, 1);
  assert.equal(sync.status().pending, true);
  assert.notEqual(sync.timer, null);
  assert.notEqual(sync.clock.pendingSince, null);
  sync.state.remote = 'https://example.invalid/notes.git';
  assert.equal(sync.syncDue(0), false);
  sync.state.remote = '';
  fs.writeFileSync(file, '{"v":2}');
  await sync.flush();
  assert.equal(sync.status().commits, 2);
  assert.equal(sync.status().pending, false);
  assert.equal(sync.timer, null);
});

test('a manual version stops the waiting timer, and one that cannot start leaves the edit to be versioned at quit', { skip: !gitAvailable && 'git not installed' }, async () => {
  const dir = tmp();
  const file = path.join(dir, 'notes.json');
  fs.writeFileSync(file, '{"v":1}');
  const sync = new GitSync(dir, { timing: { quietMs: 60000, maxWaitMs: 600000 } });
  await sync.configure({ gitEnabled: true, gitRemote: '' });
  sync.noteChanged();
  await sync.commit('manual');
  assert.equal(sync.timer, null);
  assert.equal(sync.status().pending, false);

  fs.writeFileSync(file, '{"v":2}');
  sync.noteChanged();
  const ready = sync._ready;
  sync._ready = async () => ({ ok: false, error: 'git unavailable' });
  assert.equal((await sync.commit()).ok, false);
  assert.equal(sync.status().pending, true);
  sync._ready = ready;
  await sync.flush();
  assert.equal(sync.status().commits, 2);
});

test('flush with history off commits nothing and does not throw', async () => {
  const sync = new GitSync(tmp());
  await sync.flush();
  assert.equal(sync.status().commits, 0);
});
