import fs from 'node:fs';
import path from 'node:path';
import { run, runBytes, spawnGit, AUTHOR } from './git-run.mts';
import type { GitRun } from './git-run.mts';
import { pullInto, readApplied, saveApplied } from './git-pull.mts';
import type { PullResult } from './git-pull.mts';
import { sameEntry } from './same-entry.mts';
import { MAX_TEXT_BYTES, NOTE_FILE_EXT, IMAGE_EXT, extOf, isRecord, isAuthFailure } from './shared/helpers.mts';
import { VersionClock, DEFAULT_TIMING, uniformTiming } from './version-timing.mts';
import type { VersionTiming } from './version-timing.mts';

const COPY_RETRIES = 8;
const NOTE_EXTS = [...NOTE_FILE_EXT, 'mdlock'];
const LINKED_DIR = '.linked';
const anyCase = (ext: string) => ext.replace(/[a-z]/g, (c) => '[' + c + c.toUpperCase() + ']');
const TREE_EXCLUDE = ['*', '!*/'].concat(NOTE_EXTS.map((ext) => '!*.' + ext), Array.from(IMAGE_EXT, (ext) => '!*.' + anyCase(ext)), ['.trash/', '.obsidian/']).join('\n') + '\n';
const MAX_PICTURE_BYTES = 25 * 1024 * 1024;
const isPicturePath = (rel: string) => /\.[^./]+$/.test(rel) && IMAGE_EXT.has(extOf(rel));
const STALE_LOCK_MS = 10000;
const COMMIT_TIMEOUT_MS = 10 * 60 * 1000;
const HASH_BATCH = 500;
const RACY_MS = 3000;
const STAT_TIMEOUT_MS = 5000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const PLAIN_NAME = /^[^\u0000-\u001f/\\:*?"<>|]{1,200}$/;
const NAME_GIT_REFUSES = /^(\.+|\.git|git~\d+|(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?)$|[. ]$/i;

type FileCommit = { hash: string; at: number; path: string };
type LinkedFile = { id: string; filePath: string };
type KeptOut = { id: string; filePath: string | null };
type SeenFile = { mtimeMs: number; size: number; hash: string };
type Pulled = { changed: string[], copies: string[] };

const REMOTE_CHANGED = 'sync failed: the repository was changed while it ran';
const isRemoteFailure = (error: string | null) => !!error && /^(push|sync) failed/.test(error);



const ignoreLine = (rel: string) => '/' + rel.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/, '\\ ');

const KEPT_OUT_FIELDS = new Set(['body', 'title', 'tags']);

const withoutKeptOut = (doc: unknown, ids: Set<string>) => {
  if (!isRecord(doc) || !Array.isArray(doc.notes)) return doc;
  return Object.assign({}, doc, { notes: doc.notes.map((n: unknown) => (isRecord(n) && typeof n.id === 'string' && ids.has(n.id) ? Object.fromEntries(Object.entries(n).filter(([k]) => !KEPT_OUT_FIELDS.has(k))) : n)) });
};

const linkedDir = (id: string) => LINKED_DIR + '/' + id.slice(0, 2).toLowerCase() + '/' + id + '/';

function linkedPath(file: LinkedFile) {
  const name = path.basename(file.filePath);
  return linkedDir(file.id) + (PLAIN_NAME.test(name) && !NAME_GIT_REFUSES.test(name) ? name : 'file');
}

function lookAt(filePath: string): Promise<fs.Stats | 'gone' | 'unsure'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('unsure'), STAT_TIMEOUT_MS);
    fs.promises.stat(filePath).then(
      (s) => { clearTimeout(timer); resolve(s.isFile() && s.size <= MAX_TEXT_BYTES ? s : 'gone'); },
      (err: unknown) => { clearTimeout(timer); resolve(isRecord(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? 'gone' : 'unsure'); },
    );
  });
}

function eachBlob(specs: string[], cwd: string, timeoutMs: number, visit: (index: number, text: string | null) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawnGit(['cat-file', '--batch'], cwd);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    let pending: Buffer[] = [], have = 0, need = -1, index = 0, done = false;
    const joined = () => { const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, have); pending = [all]; return all; };
    const keepFrom = (all: Buffer, at: number) => { pending = [all.subarray(at)]; have = all.length - at; };
    const drain = () => {
      while (index < specs.length) {
        if (need < 0) {
          const all = joined();
          const eol = all.indexOf(10);
          if (eol === -1) return;
          const header = all.toString('utf8', 0, eol);
          keepFrom(all, eol + 1);
          const size = Number(header.slice(header.lastIndexOf(' ') + 1));
          if (/ (missing|ambiguous)$/.test(header) || !Number.isInteger(size)) { visit(index++, null); continue; }
          need = size + 1;
        }
        if (have < need) return;
        const all = joined();
        const text = all.toString('utf8', 0, need - 1);
        keepFrom(all, need);
        need = -1;
        visit(index++, text);
      }
    };
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      while (index < specs.length) visit(index++, null);
      resolve(ok);
    };
    child.stdout.on('data', (d: Buffer) => { pending.push(d); have += d.length; if (need < 0 || have >= need) drain(); });
    child.stdin.on('error', () => {});
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
    child.stdin.end(specs.map((s) => s + '\n').join(''));
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class GitSync {
  dataDir: string;
  source: string;
  dir: string;
  snapshot: string;
  clock: VersionClock;
  now: () => number;
  timer: NodeJS.Timeout | null;
  busy: Promise<GitResult> | null;
  state: GitState;
  onChange: (state: GitState) => void;
  beforeSnapshot: () => void;
  changeCount: number;
  workTree: () => string | null;
  linkedFiles: () => LinkedFile[];
  keptOut: () => KeptOut[];
  linkedSeen: Map<string, SeenFile>;
  linkedError: string | null;
  gitDir: string;
  discardFile: (absPath: string) => Promise<void>;
  onPulled: (pulled: Pulled) => void | Promise<void>;
  remoteEnv: (url: string) => Record<string, string> | undefined;
  onAuthFailed: (url: string) => Promise<unknown>;
  lastSyncTry: number;
  constructor(dataDir: string, opts?: { debounceMs?: number, timing?: Partial<VersionTiming>, now?: () => number, onChange?: (state: GitState) => void, beforeSnapshot?: () => void, workTree?: () => string | null, linkedFiles?: () => LinkedFile[], keptOut?: () => KeptOut[], discardFile?: (absPath: string) => Promise<void>, onPulled?: (pulled: Pulled) => void | Promise<void>, remoteEnv?: (url: string) => Record<string, string> | undefined, onAuthFailed?: (url: string) => Promise<unknown> }) {
    opts = opts || {};
    this.dataDir = dataDir;
    this.source = path.join(dataDir, 'notes.json');
    this.dir = path.join(dataDir, 'history');
    this.snapshot = path.join(this.dir, 'notes.json');
    this.clock = new VersionClock(Object.assign({}, opts.debounceMs == null ? DEFAULT_TIMING : uniformTiming(opts.debounceMs), opts.timing));
    this.now = opts.now || Date.now;
    this.timer = null;
    this.busy = null;
    this.state = { available: null, enabled: false, initialized: false, repoDir: this.dir, remote: '', commits: 0, lastCommitAt: null, lastPushAt: null, lastError: null, pending: false };
    this.onChange = opts.onChange || (() => {});
    this.beforeSnapshot = opts.beforeSnapshot || (() => {});
    this.changeCount = 0;
    this.workTree = opts.workTree || (() => null);
    this.linkedFiles = opts.linkedFiles || (() => []);
    this.keptOut = opts.keptOut || (() => []);
    this.linkedSeen = new Map();
    this.linkedError = null;
    this.gitDir = path.join(this.dir, '.git');
    this.discardFile = opts.discardFile || (async (absPath) => { fs.rmSync(absPath, { force: true }); });
    this.onPulled = opts.onPulled || (() => {});
    this.remoteEnv = opts.remoteEnv || (() => undefined);
    this.onAuthFailed = opts.onAuthFailed || (async () => false);
    this.lastSyncTry = 0;
  }

  _inTree(tree: string, args: string[], timeoutMs?: number, input?: string) {
    return run(['-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'core.excludesFile=' + this._treeExclude(), '--git-dir', this.gitDir, '--work-tree', tree].concat(args), tree, timeoutMs, input);
  }

  _unstage(tree: string, rels: string[]) {
    return this._inTree(tree, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], 120000, rels.map((rel) => ':(icase,literal)' + rel).join('\0'));
  }

  async _respellIndex(tree: string) {
    const list = (args: string[]) => this._inTree(tree, args.concat('-z', '--', '.', ':(exclude)' + LINKED_DIR), 120000);
    const untracked = await list(['-c', 'core.ignorecase=false', 'ls-files', '--others']);
    if (!untracked.ok) return untracked;
    const onDisk = new Map(untracked.stdout.split('\0').filter(Boolean).map((rel) => [rel.toLowerCase(), rel]));
    if (!onDisk.size) return untracked;
    const tracked = await list(['ls-files', '-s']);
    if (!tracked.ok) return tracked;
    const moves = tracked.stdout.split('\0').filter(Boolean).flatMap((entry) => {
      const tab = entry.indexOf('\t');
      const old = entry.slice(tab + 1);
      const now = onDisk.get(old.toLowerCase());
      return now && sameEntry(path.join(tree, old), path.join(tree, now)) ? ['0 ' + '0'.repeat(40) + '\t' + old + '\0', entry.slice(0, tab) + '\t' + now + '\0'] : [];
    });
    return moves.length ? this._inTree(tree, ['update-index', '-z', '--index-info'], 120000, moves.join('')) : tracked;
  }

  _treeExclude() {
    const file = path.join(this.dir, '.notes-tree-exclude');
    let have = '';
    try { have = fs.readFileSync(file, 'utf8'); } catch (_) {  }
    if (!have.startsWith(TREE_EXCLUDE)) fs.writeFileSync(file, TREE_EXCLUDE);
    return file;
  }

  async _picturesOverCap(tree: string): Promise<GitRun | string[]> {
    const listed = await this._inTree(tree, ['ls-files', '-z', '-c', '-o', '--exclude-standard'], 120000);
    if (!listed.ok) return listed;
    const pictures = listed.stdout.split('\0').filter((rel) => rel && isPicturePath(rel) && rel.split('/')[0] !== LINKED_DIR);
    const sizes = await Promise.all(pictures.map((rel) => fs.promises.stat(path.join(tree, ...rel.split('/'))).then((s) => s.size, () => 0)));
    return pictures.filter((_, i) => sizes[i] > MAX_PICTURE_BYTES);
  }

  async _addTree(tree: string, leftOut: string[]) {
    const pathspecs = ['.', ':(exclude)' + LINKED_DIR].concat(leftOut.map((rel) => ':(exclude,literal)' + rel)).join('\0');
    for (let pass = 0; ; pass++) {
      const added = await this._inTree(tree, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], 120000, pathspecs);
      const file = this._treeExclude();
      const have = fs.readFileSync(file, 'utf8');
      const fresh = added.ok ? [] : Array.from(String(added.error).matchAll(/'([^'\n]+)\/' does not have a commit checked out/g), (m) => '/' + m[1].replace(/[\\*?[\]!#]/g, '\\$&') + '/').filter((line) => !have.split('\n').includes(line));
      if (!fresh.length || pass >= 50) return added;
      fs.appendFileSync(file, fresh.join('\n') + '\n');
    }
  }

  _clearStaleLock() {
    const lock = path.join(this.gitDir, 'index.lock');
    try { if (Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true }); } catch (_) {  }
  }

  async _stage(): Promise<GitRun | null> {
    this._clearStaleLock();
    const tree = this.workTree();
    if (tree) {
      const cleared = await this._unstage(tree, ['notes.json'].concat(this._keptOutOf(tree)));
      if (!cleared.ok) return cleared;
      const respelled = await this._respellIndex(tree);
      if (!respelled.ok) return respelled;
      const big = await this._picturesOverCap(tree);
      if (!Array.isArray(big)) return big;
      const added = await this._addTree(tree, big);
      if (!added.ok) return added;
      const keptNow = this._keptOutOf(tree);
      const recleared = keptNow.length ? await this._unstage(tree, keptNow) : added;
      if (!recleared.ok) return recleared;
      const held = await this._holdPulled(tree, keptNow);
      if (!held.ok) return held;
      const linked = await this._stageLinked();
      this.linkedError = linked.ok ? null : linked.error || 'git could not stage them';
      if (!linked.ok) {
        this.linkedSeen.clear();
        await run(['reset', '-q', 'HEAD', '--', LINKED_DIR], this.dir);
      }
      return added;
    }
    if (!(await this.takeSnapshot())) return null;
    return run(['add', '-A', '--', 'notes.json'], this.dir);
  }

  async _holdPulled(tree: string, keptOut: string[]): Promise<GitRun> {
    const applied = readApplied(this.gitDir);
    const kept = new Set(keptOut.map((rel) => rel.toLowerCase()));
    const rels = Array.from(applied.notes.keys()).filter((rel) => !kept.has(rel.toLowerCase()));
    const none: GitRun = { ok: true, code: 0, stdout: '', stderr: '', error: null };
    if (!rels.length) return none;
    const staged = await this._inTree(tree, ['ls-files', '-s', '-z'], 120000);
    if (!staged.ok) return staged;
    const hasHead = (await run(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], this.dir)).ok;
    const head = hasHead ? await this._inTree(tree, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], 120000) : none;
    if (!head.ok) return head;
    const entries = (out: string, pattern: RegExp) => new Map(out.split('\0').flatMap((record): [string, { mode: string, oid: string }][] => {
      const m = pattern.exec(record);
      return m ? [[m[3], { mode: m[1], oid: m[2] }]] : [];
    }));
    const onDisk = entries(staged.stdout, /^(\d+) ([0-9a-f]{40,64}) \d\t([\s\S]+)$/);
    const inHead = entries(head.stdout, /^(\d+) blob ([0-9a-f]{40,64})\t([\s\S]+)$/);
    const lines: string[] = [];
    for (const rel of rels) {
      if ((onDisk.get(rel)?.oid ?? null) !== applied.notes.get(rel)) { applied.notes.delete(rel); continue; }
      const was = inHead.get(rel);
      lines.push((was ? was.mode + ' ' + was.oid : '0 ' + '0'.repeat(40)) + '\t' + rel + '\0');
    }
    if (lines.length < rels.length) saveApplied(this.gitDir, applied);
    return lines.length ? this._inTree(tree, ['update-index', '-z', '--index-info'], 120000, lines.join('')) : none;
  }

  _keptOutOf(tree: string) {
    const kept = this.keptOut().flatMap((k) => {
      if (!k.filePath) return [];
      const rel = path.relative(tree, k.filePath);
      return rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..' ? [rel.split(path.sep).join('/')] : [];
    });
    const file = path.join(this.gitDir, 'info', 'exclude');
    const text = kept.map(ignoreLine).join('\n') + (kept.length ? '\n' : '');
    let have: string | null = null;
    try { have = fs.readFileSync(file, 'utf8'); } catch (_) {  }
    if (have !== text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
    return kept;
  }

  async _stageLinked(): Promise<GitRun> {
    const owned = await this._ownedLinked();
    const listed = await run(['ls-files', '-s', '-z', '--', LINKED_DIR], this.dir, 60000);
    if (!listed.ok) return listed;
    if (!owned) return { ok: false, code: 1, stdout: '', stderr: '', error: 'could not read which linked files this PC keeps' };
    const staged = new Map<string, string>();
    for (const record of listed.stdout.split('\0')) {
      const m = /^\d+ ([0-9a-f]{40,64}) \d\t([\s\S]+)$/.exec(record);
      if (m) staged.set(m[2], m[1]);
    }
    const wanted = this.linkedFiles().filter((f) => SAFE_ID.test(f.id) && !/[\u0000-\u001f]/.test(f.filePath));
    const looks = await Promise.all(wanted.map((f) => lookAt(f.filePath)));
    const present = wanted.flatMap((file, i) => { const stat = looks[i]; return typeof stat === 'object' ? [{ file, stat }] : []; });
    const unsure = wanted.filter((_, i) => looks[i] === 'unsure');
    const keep = new Set(present.map((p) => p.file.filePath).concat(unsure.map((f) => f.filePath)));
    for (const filePath of this.linkedSeen.keys()) if (!keep.has(filePath)) this.linkedSeen.delete(filePath);
    const hashes = present.map(({ file, stat }) => {
      const seen = this.linkedSeen.get(file.filePath);
      return seen && seen.mtimeMs === stat.mtimeMs && seen.size === stat.size ? seen.hash : null;
    });
    const stale = present.flatMap((_, i) => (hashes[i] ? [] : [i]));
    const fresh = await this._hashFiles(stale.map((i) => present[i].file.filePath));
    const settled = Date.now() - RACY_MS;
    stale.forEach((at, k) => {
      const { file, stat } = present[at];
      const hash = fresh[k] || null;
      hashes[at] = hash;
      if (hash && stat.mtimeMs < settled) this.linkedSeen.set(file.filePath, { mtimeMs: stat.mtimeMs, size: stat.size, hash });
      else this.linkedSeen.delete(file.filePath);
    });
    const wantedPaths = new Map(present.flatMap((p, i) => { const hash = hashes[i]; return hash ? [[linkedPath(p.file), hash] as const] : []; }));
    for (const file of present.filter((_, i) => !hashes[i]).map((p) => p.file).concat(unsure)) {
      const was = staged.get(linkedPath(file));
      if (was) wantedPaths.set(linkedPath(file), was);
    }
    const dropped = Array.from(staged.keys()).filter((p) => !wantedPaths.has(p) && owned.has(p));
    const changes = Array.from(wantedPaths).filter(([p, hash]) => staged.get(p) !== hash).map(([p, hash]) => '100644 ' + hash + '\t' + p + '\0')
      .concat(dropped.map((p) => '0 ' + '0'.repeat(40) + '\t' + p + '\0'));
    const droppedSet = new Set(dropped);
    const nowOwned = new Set(Array.from(owned).filter((p) => !droppedSet.has(p)).concat(Array.from(wantedPaths.keys())));
    if (!changes.length) {
      if (nowOwned.size !== owned.size || Array.from(nowOwned).some((p) => !owned.has(p))) this._saveOwnedLinked(nowOwned);
      return { ok: true, code: 0, stdout: '', stderr: '', error: null };
    }
    const updated = await run(['update-index', '-z', '--index-info'], this.dir, 120000, changes.join(''));
    if (updated.ok) this._saveOwnedLinked(nowOwned);
    return updated;
  }

  async _hashFiles(paths: string[]): Promise<(string | null)[]> {
    const hashes: (string | null)[] = [];
    while (hashes.length < paths.length) {
      const batch = paths.slice(hashes.length, hashes.length + HASH_BATCH);
      const r = await run(['hash-object', '-w', '--no-filters', '--stdin-paths'], this.dir, 120000, batch.join('\n') + '\n');
      const got = r.stdout.split(/\r?\n/).filter((line) => /^[0-9a-f]{40,64}$/.test(line)).slice(0, batch.length);
      hashes.push(...got);
      if (got.length < batch.length) hashes.push(...new Array<null>(r.ok ? batch.length - got.length : 1).fill(null));
    }
    return hashes;
  }

  _keptError() {
    const last = this.state.lastError;
    return isRemoteFailure(last) ? last : this._linkedNotice();
  }

  _linkedNotice() {
    return this.linkedError ? 'Files outside the notes folder were not saved to history: ' + this.linkedError : null;
  }

  _staged() {
    const tree = this.workTree();
    return tree ? this._inTree(tree, ['diff', '--cached', '--quiet']) : run(['diff', '--cached', '--quiet'], this.dir);
  }

  status() {
    return Object.assign({}, this.state);
  }

  _set(patch: Partial<GitState>) {
    Object.assign(this.state, patch);
    this.onChange(this.status());
  }

  async available() {
    if (this.state.available !== null) return this.state.available;
    const r = await run(['--version'], this.dataDir);
    this._set({ available: r.ok });
    return r.ok;
  }

  async configure(settings: Settings) {
    this.state.enabled = !!settings.gitEnabled;
    this.clock.committed();
    const wantedRemote = String(settings.gitRemote || '').trim();
    if (!this.state.enabled) { this._set({ pending: false }); return this.status(); }
    if (!(await this.available())) { this._set({ lastError: 'Notes could not start git.' }); return this.status(); }
    await this.ensureRepo();
    if (wantedRemote && /^-/.test(wantedRemote)) { this._set({ remote: '', lastError: 'That does not look like a repository URL.' }); await this.syncRemote(''); }
    else await this.syncRemote(wantedRemote);
    await this.refreshCounts();
    return this.status();
  }

  async ensureRepo() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(path.join(this.dir, '.git'))) {
      const r = await run(['init', '-q', '-b', 'main'], this.dir);
      if (!r.ok) { this._set({ lastError: r.error }); return false; }
    }
    this._set({ initialized: true });
    return true;
  }

  async syncRemote(url: string) {
    if (!this.state.initialized) return;
    const origin = async () => { const r = await run(['remote', 'get-url', 'origin'], this.dir); return r.ok ? r.stdout.trim() : ''; };
    const have = await origin();
    if (url && /^\s*-/.test(String(url))) { this._set({ lastError: 'That does not look like a repository URL.' }); return; }
    let changed: GitRun | null = null;
    if (!url && have) changed = await run(['remote', 'remove', 'origin'], this.dir);
    else if (url && !have) changed = await run(['remote', 'add', '--', 'origin', url], this.dir);
    else if (url && have !== url) changed = await run(['remote', 'set-url', '--', 'origin', url], this.dir);
    const failure = changed && !changed.ok ? changed.error : null;
    const kept = failure && url ? await origin() : '';
    const remote = kept || url;
    const error = kept && kept === url ? null : failure;
    const last = this.state.lastError;
    const fresh = this._stillSet(remote) ? {} : { lastPushAt: null, lastError: isRemoteFailure(last) ? this._linkedNotice() : last };
    this._set({ remote, ...fresh, ...(error ? { lastError: 'sync failed: ' + error } : {}) });
  }

  async refreshCounts() {
    if (!this.state.initialized) return;
    const count = await run(['rev-list', '--count', 'HEAD'], this.dir);
    const last = await run(['log', '-1', '--format=%ct'], this.dir);
    this._set({
      commits: count.ok ? parseInt(count.stdout.trim(), 10) || 0 : 0,
      lastCommitAt: last.ok && last.stdout.trim() ? parseInt(last.stdout.trim(), 10) * 1000 : null,
    });
  }

  async takeSnapshot() {
    this.beforeSnapshot();
    let lastErr = null;
    for (let i = 0; i < COPY_RETRIES; i++) {
      try {
        if (!fs.existsSync(this.source)) return false;
        if (fs.existsSync(this.snapshot)) { try { fs.chmodSync(this.snapshot, 0o666); } catch (_) {  } }
        const ids = new Set(this.keptOut().map((k) => k.id));
        if (ids.size) fs.writeFileSync(this.snapshot, JSON.stringify(withoutKeptOut(JSON.parse(fs.readFileSync(this.source, 'utf8')), ids), null, 2));
        else fs.copyFileSync(this.source, this.snapshot);
        try { fs.chmodSync(this.snapshot, 0o666); } catch (_) {  }
        return true;
      } catch (err) {
        lastErr = err;
        await wait(30 * (i + 1));
      }
    }
    throw lastErr;
  }

  noteChanged() {
    if (!this.state.enabled) return;
    this.changeCount++;
    this._set({ pending: true });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.commit().catch(() => {}); }, this.clock.changed(this.now()));
  }

  async flush() {
    const waiting = this.timer !== null || this.state.pending;
    this._stopTimer();
    if (waiting) await this.commit(undefined, { pull: false });
    if (this.busy) await this.busy;
  }

  async _serial(job: () => Promise<GitResult>): Promise<GitResult> {
    const prev = this.busy;
    const work = (async () => {
      if (prev) { try { await prev; } catch (_) {  } }
      return job();
    })();
    this.busy = work;
    try { return await work; } finally { if (this.busy === work) this.busy = null; }
  }

  async _ready(): Promise<GitResult | null> {
    if (!(await this.available())) return { ok: false, error: 'git unavailable' };
    if (!this.state.initialized && !(await this.ensureRepo())) return { ok: false, error: this.state.lastError };
    return null;
  }

  _stopTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  _changedSince(count: number) {
    if (this.changeCount !== count) return true;
    this._stopTimer();
    return false;
  }

  async _commitNow(message?: string): Promise<GitResult> {
    const seen = this.changeCount;
    this.clock.committed();
    const notReady = await this._ready();
    if (notReady) return notReady;
    let add: GitRun | null;
    try { add = await this._stage(); }
    catch (err) { this._set({ lastError: 'snapshot failed: ' + err.message, pending: this._changedSince(seen) }); return { ok: false, error: err.message }; }
    if (!add) { this._set({ pending: this._changedSince(seen), lastError: this._keptError() }); return { ok: true, nothingToCommit: true }; }
    if (!add.ok) { this._set({ lastError: add.error, pending: this._changedSince(seen) }); return { ok: false, error: add.error }; }
    const staged = await this._staged();
    if (staged.ok) { this._set({ pending: this._changedSince(seen), lastError: this._keptError() }); return { ok: true, nothingToCommit: true }; }
    const stamp = new Date(this.now()).toISOString().replace('T', ' ').slice(0, 19);
    const r = await run(AUTHOR.concat(['commit', '-q', '-m', message || ('notes ' + stamp)]), this.dir, COMMIT_TIMEOUT_MS);
    if (!r.ok) { this.linkedSeen.clear(); this._set({ lastError: r.error, pending: this._changedSince(seen) }); return { ok: false, error: r.error }; }
    if (this.workTree()) { try { fs.rmSync(this.snapshot, { force: true }); } catch (_) {  } }
    this._set({ lastError: this._linkedNotice(), pending: this._changedSince(seen) });
    await this.refreshCounts();
    return { ok: true };
  }

  async commit(message?: string, opts?: { pull?: boolean }) {
    if (!this.state.enabled) return { ok: false, skipped: 'disabled' };
    const pull = !opts || opts.pull !== false;
    return this._serial(async () => {
      const r = await this._commitNow(message);
      if (r.ok && !r.nothingToCommit && this.state.remote) await (pull ? this._pushOrSync() : this._pushNow(this.state.remote));
      return r;
    });
  }

  async push() {
    if (!this.state.enabled || !this.state.remote) return { ok: false, skipped: 'no remote' };
    return this._serial(() => this._pushOrSync());
  }

  async sync(): Promise<GitResult> {
    if (!this.state.enabled || !this.state.remote) return { ok: false, skipped: 'no remote' };
    this.lastSyncTry = this.now();
    return this._serial(async () => {
      const committed = await this._commitNow();
      if (!committed.ok) return committed;
      const remote = this.state.remote;
      const pulled = await this._pull(remote);
      if (!pulled.ok) return pulled;
      return this._pushNow(remote);
    });
  }

  syncDue(minGapMs: number) {
    return this.state.enabled && !!this.state.remote && !this.busy && this.timer === null && this.now() - this.lastSyncTry >= minGapMs;
  }

  _stillSet(remote: string) {
    return !!remote && this.state.remote === remote;
  }

  async _pushNow(remote: string): Promise<GitResult> {
    if (!this._stillSet(remote)) return { ok: false, error: REMOTE_CHANGED };
    const r = await run(['push', '-q', '-u', 'origin', 'HEAD:main'], this.dir, 60000, undefined, this.remoteEnv(remote));
    if (!r.ok) return this._remoteFailed(remote, 'push failed: ', r.error);
    if (!this._stillSet(remote)) return { ok: false, error: REMOTE_CHANGED };
    this._set({ lastPushAt: this.now(), lastError: this._linkedNotice() });
    return { ok: true };
  }

  async _remoteFailed(remote: string, what: 'push failed: ' | 'sync failed: ', error: string | null): Promise<GitResult> {
    if (this._stillSet(remote)) this._set({ lastError: what + error });
    await this._checkAuth(remote, error);
    return { ok: false, error };
  }

  async _checkAuth(remote: string, error: string | null) {
    if (!isAuthFailure(error)) return;
    try { await this.onAuthFailed(remote); } catch (err) { console.error('[sync] checking the sign-in', err); }
  }

  async _pushOrSync(): Promise<GitResult> {
    const remote = this.state.remote;
    const pushed = await this._pushNow(remote);
    if (pushed.ok || !/\[rejected\]|fetch first|non-fast-forward/i.test(pushed.error || '')) return pushed;
    const pulled = await this._pull(remote);
    return pulled.ok ? this._pushNow(remote) : pulled;
  }

  async _pull(remote: string): Promise<GitResult> {
    const notReady = await this._ready();
    if (notReady) return notReady;
    const tree = this.workTree();
    if (!tree) return { ok: true };
    const owned = await this._ownedLinked();
    if (!this._stillSet(remote)) return { ok: false, error: REMOTE_CHANGED };
    if (!owned) { this._set({ lastError: 'sync failed: could not read which files this PC keeps' }); return { ok: false, error: 'could not read the index' }; }
    let r: PullResult;
    try { r = await pullInto({ dir: this.dir, gitDir: this.gitDir, tree, now: this.now, discard: this.discardFile, env: this.remoteEnv(remote) }); }
    catch (err) { r = { ok: false, error: err instanceof Error ? err.message : String(err) }; }
    if (!r.ok) return this._remoteFailed(remote, 'sync failed: ', r.error);
    if (r.changed.length || r.copies.length || r.merged) {
      await this.refreshCounts();
      try { await this.onPulled({ changed: r.changed, copies: r.copies }); } catch (err) { console.error('[sync] after a pull', err); }
    }
    return { ok: true };
  }

  _ownedFile() {
    return path.join(this.gitDir, 'notes-linked-own');
  }

  async _ownedLinked(): Promise<Set<string> | null> {
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this._ownedFile(), 'utf8'));
      if (Array.isArray(saved) && saved.every((p) => typeof p === 'string')) return new Set(saved);
    } catch (_) {  }
    const listed = await run(['ls-files', '-z', '--', LINKED_DIR], this.dir, 60000);
    if (!listed.ok) return null;
    const mine = new Set(this.linkedFiles().map((f) => f.id));
    const owned = new Set(listed.stdout.split('\0').filter((p) => p && mine.has(p.split('/')[2] || '')));
    this._saveOwnedLinked(owned);
    return owned;
  }

  _saveOwnedLinked(owned: Set<string>) {
    const file = this._ownedFile();
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Array.from(owned).sort()));
    fs.renameSync(tmp, file);
  }

  async history(limit?: number, onlyPath?: string) {
    if (!this.state.initialized) return [];
    const r = await run(['log', '--format=%H%x1f%ct%x1f%s', '-n', String(limit || 50)].concat(onlyPath ? ['--', onlyPath] : []), this.dir);
    if (!r.ok) return [];
    return r.stdout.split('\n').filter(Boolean).map((line) => {
      const [hash, ts, subject] = line.split('\x1f');
      return { hash, at: parseInt(ts, 10) * 1000, subject };
    });
  }

  async eachNotesAt(hashes: string[], visit: (index: number, text: string | null) => void) {
    if (!hashes.length) return true;
    return eachBlob(hashes.map((h) => h + ':notes.json'), this.dir, 20000, visit);
  }

  async _trackedPath(relPath: string) {
    const r = await run(['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], this.dir, 60000);
    if (!r.ok) return relPath;
    const want = relPath.toLowerCase();
    return r.stdout.split('\0').find((p) => p === relPath) || r.stdout.split('\0').find((p) => p.toLowerCase() === want) || relPath;
  }

  async _fileLog(logArgs: string[], pathspec: string, limit?: number): Promise<FileCommit[]> {
    const r = await run(['-c', 'core.quotePath=false', 'log'].concat(logArgs, ['--format=%x1e%H%x1f%ct', '--name-only', '-n', String(limit || 50), '--', pathspec]), this.dir, 60000);
    if (!r.ok) return [];
    return r.stdout.split('\x1e').map((chunk) => chunk.trim()).filter(Boolean).map((chunk) => {
      const [head, ...rest] = chunk.split('\n');
      const [hash, ts] = head.split('\x1f');
      return { hash, at: parseInt(ts, 10) * 1000, path: rest.map((l) => l.trim()).find(Boolean) || pathspec };
    });
  }

  async fileHistory(relPath: string, limit?: number): Promise<FileCommit[]> {
    if (!this.state.initialized) return [];
    return this._fileLog(['--follow'], await this._trackedPath(relPath), limit);
  }

  async linkedHistory(id: string, limit?: number): Promise<FileCommit[]> {
    if (!this.state.initialized || !SAFE_ID.test(id)) return [];
    return this._fileLog(['--no-renames', '--diff-filter=AM'], linkedDir(id), limit);
  }

  async eachFileAt(commits: readonly FileCommit[], visit: (index: number, text: string | null) => void) {
    if (!commits.length) return true;
    return eachBlob(commits.map((c) => c.hash + ':' + c.path), this.dir, 20000, visit);
  }

  async versions(limit: number, skip: number): Promise<RawVersion[]> {
    if (!this.state.initialized) return [];
    const r = await run(['-c', 'core.quotePath=false', 'log', '-M', '-z', '--name-status', '--format=%x1e%H%x1f%ct', '-n', String(limit), '--skip=' + skip], this.dir, 60000);
    if (!r.ok) return [];
    return r.stdout.split('\x1e').filter((chunk) => chunk.trim()).map(parseVersion);
  }

  async blobBefore(hash: string, relPath: string, maxBytes: number): Promise<{ ok: true, data: Buffer } | { ok: false, reason: 'missing' | 'too large' }> {
    const spec = hash + '^:' + relPath;
    const size = await run(['cat-file', '-s', spec], this.dir);
    const bytes = size.ok ? parseInt(size.stdout.trim(), 10) : NaN;
    if (!Number.isInteger(bytes)) return { ok: false, reason: 'missing' };
    if (bytes > maxBytes) return { ok: false, reason: 'too large' };
    const data = await runBytes(['cat-file', 'blob', spec], this.dir, maxBytes + 1);
    return data ? { ok: true, data } : { ok: false, reason: 'missing' };
  }
}

type RawVersion = { hash: string, at: number, files: { status: string, path: string }[] };

function parseVersion(chunk: string): RawVersion {
  const tokens = chunk.split('\0');
  const [hash, ts] = tokens[0].trim().split('\x1f');
  const files: RawVersion['files'] = [];
  for (let i = 1; i < tokens.length; i++) {
    const status = tokens[i].trim();
    if (!/^[ACDMRTUXB]\d*$/.test(status)) continue;
    const step = status[0] === 'R' || status[0] === 'C' ? 2 : 1;
    const file = tokens[i + step];
    if (file === undefined) break;
    files.push({ status: status[0], path: file });
    i += step;
  }
  return { hash, at: parseInt(ts, 10) * 1000, files };
}

export type { FileCommit, LinkedFile, KeptOut, RawVersion, Pulled };
export { GitSync, LINKED_DIR, NOTE_EXTS, MAX_PICTURE_BYTES, isPicturePath, parseVersion };
