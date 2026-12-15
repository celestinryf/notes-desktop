'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GitSync } = require('../../src/gitSync.mts');
const { LFS_ATTRIBUTES, isLfsPath, pointerText, parsePointer, blobId, lfsBlobIdOf } = require('../../src/git-lfs.mts');
const { isHistoryNotice } = require('../../src/shared/helpers.mts');
const { execFileSync } = require('child_process');
const { git, sh } = require('../helpers/git-repos');
const { tmpDir } = require('../helpers/tmp');

const ls = (repo, ref) => sh(['ls-tree', '-r', '--name-only', ref || 'HEAD'], repo).split('\n').filter(Boolean);
const blobAt = (repo, spec) => sh(['cat-file', 'blob', spec], repo);
const write = (tree, rel, data) => { fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true }); fs.writeFileSync(path.join(tree, rel), data); };

async function computer(remote) {
  const dir = tmpDir('notes-files-data-');
  const tree = tmpDir('notes-files-tree-');
  const sync = new GitSync(dir, { debounceMs: 10, workTree: () => tree });
  await sync.configure({ gitEnabled: true, gitRemote: remote || '' });
  return { dir, tree, sync };
}

function bareRemote() {
  const remote = path.join(tmpDir('notes-files-remote-'), 'notes.git');
  sh(['init', '-q', '--bare', '-b', 'main', remote], path.dirname(remote));
  return remote;
}

test('which files go through Git LFS: binary kinds in any case, never text, rtf or a name without an extension', () => {
  for (const rel of ['a.pdf', 'Folder/B.PDF', 'scan.Jpeg', 'memo.webm', 'deck.pptx', 'book.xlsx', 'x.docx', '.pdf']) assert.equal(isLfsPath(rel), true, rel);
  for (const rel of ['a.md', 'notes.txt', 'letter.rtf', 'script.py', 'pdf', 'folder.pdf/note.md', 'a.pdf.md']) assert.equal(isLfsPath(rel), false, rel);
  assert.match(LFS_ATTRIBUTES, /^\*\.\[pP\]\[dD\]\[fF\] filter=lfs diff=lfs merge=lfs -text$/m);
  assert.match(LFS_ATTRIBUTES, /^\*\.7\[zZ\] filter=lfs/m, 'digits stay as they are');
  assert.doesNotMatch(LFS_ATTRIBUTES, /\[rR\]\[tT\]\[fF\]/);
});

test('an LFS pointer is built, read and hashed exactly as git and git-lfs do', async () => {
  const data = crypto.randomBytes(5000);
  const file = path.join(tmpDir('notes-files-ptr-'), 'x.pdf');
  fs.writeFileSync(file, data);
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  const pointer = pointerText(sha, data.length);
  assert.deepEqual(parsePointer(Buffer.from(pointer)), { sha256: sha, size: 5000 });
  assert.equal(parsePointer(Buffer.from(pointer + 'x')), null);
  assert.equal(parsePointer(Buffer.alloc(300, 'a')), null);
  assert.equal(parsePointer(data), null);
  assert.equal(blobId(pointer), execFileSync(git.file, ['hash-object', '--stdin'], { input: pointer, env: git.env, encoding: 'utf8' }).trim());
  assert.equal(await lfsBlobIdOf(file), blobId(pointer));
  await assert.rejects(lfsBlobIdOf(file + '.missing'));
});

test('the notes folder commits every kind of file: binaries as LFS pointers, code as text; secrets and clutter stay out and are named', async () => {
  const { tree, sync } = await computer();
  const pdf = crypto.randomBytes(4096);
  write(tree, 'Docs/Report.PDF', pdf);
  write(tree, 'Projects/app/main.py', 'print("hi")\n');
  write(tree, 'Projects/app/.env', 'TOKEN=secret\n');
  write(tree, 'Projects/app/.env.example', 'TOKEN=\n');
  write(tree, 'keys/id_ed25519', 'PRIVATE');
  write(tree, 'keys/id_ed25519.pub', 'ssh-ed25519 AAAA');
  write(tree, 'cert.pem', 'PEM');
  write(tree, 'Note.md', 'text\n');
  write(tree, '.DS_Store', 'junk');
  write(tree, 'Docs/~$Report.docx', 'office lock');
  write(tree, 'Projects/app/node_modules/dep/index.js', 'x');
  write(tree, '.notes-moving.json', '{}');
  write(tree, '.trash/Gone.pdf', 'binned');

  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(ls(sync.dir).sort(), ['Docs/Report.PDF', 'Note.md', 'Projects/app/.env.example', 'Projects/app/main.py', 'keys/id_ed25519.pub'].sort());
  const stored = Buffer.from(blobAt(sync.dir, 'HEAD:Docs/Report.PDF') + '\n');
  assert.deepEqual(parsePointer(stored), { sha256: crypto.createHash('sha256').update(pdf).digest('hex'), size: pdf.length }, 'the PDF is an LFS pointer in git');
  assert.ok(fs.existsSync(path.join(sync.gitDir, 'lfs', 'objects')), 'its bytes are in the LFS store');
  assert.equal(blobAt(sync.dir, 'HEAD:Projects/app/main.py'), 'print("hi")', 'code is plain text in git');

  const notice = sync.status().lastError;
  assert.ok(isHistoryNotice(notice), 'a notice, not a failure');
  assert.match(notice, /^Some files were not synced: 3 that look like secrets \(Projects\/app\/\.env, cert\.pem, keys\/id_ed25519\)\.$/);
  assert.equal(fs.readdirSync(tree).includes('.gitattributes'), false, 'nothing is written into the notes folder');

  fs.rmSync(path.join(tree, 'Projects/app/.env'));
  fs.rmSync(path.join(tree, 'cert.pem'));
  fs.rmSync(path.join(tree, 'keys/id_ed25519'));
  write(tree, 'Note.md', 'text 2\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(sync.status().lastError, null, 'the notice goes once the files are gone');
});

test('a file over the size limit is held back and named, keeps its last committed version, and goes in once it is small again', async () => {
  const { tree, sync } = await computer();
  const big = path.join(tree, 'server.log');
  write(tree, 'server.log', 'small\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  fs.truncateSync(big, 51 * 1024 * 1024);
  write(tree, 'huge.dat', '');
  fs.truncateSync(path.join(tree, 'huge.dat'), 51 * 1024 * 1024);
  write(tree, 'Note.md', 'one\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(ls(sync.dir).sort(), ['Note.md', 'server.log']);
  assert.equal(blobAt(sync.dir, 'HEAD:server.log'), 'small', 'the old version stays in the tree, so the other computer keeps it');
  assert.match(sync.status().lastError, /2 over the size limit \(huge\.dat, server\.log\)/);
  assert.match(fs.readFileSync(path.join(sync.gitDir, 'info', 'exclude'), 'utf8'), /^\/huge\.dat$/m, 'an untracked big file is not even added next time');

  fs.writeFileSync(big, 'small again\n');
  write(tree, 'Note.md', 'two\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.equal(blobAt(sync.dir, 'HEAD:server.log'), 'small again');
  assert.match(sync.status().lastError, /1 over the size limit \(huge\.dat\)/);
});

test('without Git LFS, binary files stay out and the notice says why; text still syncs', async () => {
  const { tree, sync } = await computer();
  sync.lfs = null;
  sync.skipped.noLfs = true;
  write(tree, 'a.pdf', crypto.randomBytes(100));
  write(tree, 'a.md', 'a\n');
  assert.deepEqual(await sync.commit(), { ok: true });
  assert.deepEqual(ls(sync.dir), ['a.md']);
  assert.match(sync.status().lastError, /because Git LFS is missing/);
});

test('two computers: a PDF and an image reach the other computer as real files, edits flow back, and a clash keeps both', async () => {
  const remote = bareRemote();
  const pc = await computer(remote);
  const mac = await computer(remote);
  const pdf = crypto.randomBytes(20000);
  const png = crypto.randomBytes(3000);
  write(pc.tree, 'Docs/Quiz.pdf', pdf);
  write(pc.tree, 'Pictures/cat.png', png);
  write(pc.tree, 'Note.md', 'pc\n');
  assert.deepEqual(await pc.sync.sync(), { ok: true });
  assert.ok(fs.existsSync(path.join(remote, 'lfs', 'objects')), 'the bytes were uploaded to the remote LFS store');

  assert.deepEqual(await mac.sync.sync(), { ok: true });
  assert.deepEqual(fs.readFileSync(path.join(mac.tree, 'Docs/Quiz.pdf')), pdf, 'the real PDF, not its pointer');
  assert.deepEqual(fs.readFileSync(path.join(mac.tree, 'Pictures/cat.png')), png);
  assert.deepEqual(await mac.sync.commit(), { ok: true, nothingToCommit: true }, 'a pulled binary is not seen as a change on the other computer');

  const edited = crypto.randomBytes(21000);
  write(mac.tree, 'Docs/Quiz.pdf', edited);
  assert.deepEqual(await mac.sync.sync(), { ok: true });
  assert.deepEqual(await pc.sync.sync(), { ok: true });
  assert.deepEqual(fs.readFileSync(path.join(pc.tree, 'Docs/Quiz.pdf')), edited, 'an untouched file takes the other computer\'s edit');

  const pcSide = crypto.randomBytes(1000);
  const macSide = crypto.randomBytes(1100);
  write(pc.tree, 'Pictures/cat.png', pcSide);
  write(mac.tree, 'Pictures/cat.png', macSide);
  assert.deepEqual(await pc.sync.sync(), { ok: true });
  assert.deepEqual(await mac.sync.sync(), { ok: true });
  assert.deepEqual(fs.readFileSync(path.join(mac.tree, 'Pictures/cat.png')), macSide, 'this computer keeps its own version');
  const copy = fs.readdirSync(path.join(mac.tree, 'Pictures')).find((f) => /^cat \(conflict .+\)\.png$/.test(f));
  assert.ok(copy, 'the other version sits beside it');
  assert.deepEqual(fs.readFileSync(path.join(mac.tree, 'Pictures', copy)), pcSide, 'as real bytes');
});
