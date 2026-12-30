import fs from 'node:fs';
import path from 'node:path';
import { run, runBytes, AUTHOR } from './git-run.mts';
import { sameEntry } from './same-entry.mts';
import { isRecord } from './shared/helpers.mts';

type PullContext = {
  dir: string;
  gitDir: string;
  tree: string;
  now: () => number;
  discard: (absPath: string) => Promise<void>;
  env?: Record<string, string>;
};
type PullResult = { ok: true, changed: string[], copies: string[], merged: boolean } | { ok: false, error: string };
type StageEntry = { mode: string, oid: string, stage: number, path: string };
type TreeChange = { path: string, oldOid: string | null, newOid: string | null, mode: string };

type Applied = { theirs: string | null, notes: Map<string, string | null> };

const REMOTE_REF = 'refs/remotes/origin/main';
const ZERO_OID = /^0+$/;
const OID = /^[0-9a-f]{40,64}$/;
const APPLIED_FILE = 'notes-sync-applied.json';
const MAX_BLOB_BYTES = 256 * 1024 * 1024;

const isTracked = (rel: string) => rel !== 'notes.json' && !rel.split('/')[0].startsWith('.');

async function commitOf(dir: string, ref: string) {
  const r = await run(['rev-parse', '--verify', '-q', ref + '^{commit}'], dir);
  return r.ok ? r.stdout.trim() : null;
}

async function isAncestor(dir: string, older: string, newer: string) {
  return (await run(['merge-base', '--is-ancestor', older, newer], dir)).ok;
}

const isInsideTree = (rel: string) => !rel.includes('\\') && !/^[A-Za-z]:/.test(rel) && rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
const noneApplied = (): Applied => ({ theirs: null, notes: new Map() });

function readApplied(gitDir: string): Applied {
  let text: string;
  try { text = fs.readFileSync(path.join(gitDir, APPLIED_FILE), 'utf8'); }
  catch (err) {
    if (isRecord(err) && err.code === 'ENOENT') return noneApplied();
    throw new Error('could not read which notes the last sync left unfinished: ' + (err instanceof Error ? err.message : String(err)), { cause: err });
  }
  let saved: unknown;
  try { saved = JSON.parse(text); } catch (_) { return noneApplied(); }
  if (!isRecord(saved) || typeof saved.theirs !== 'string' || !OID.test(saved.theirs) || !isRecord(saved.notes)) return noneApplied();
  const isVersion = (oid: unknown): oid is string | null => oid === null || (typeof oid === 'string' && OID.test(oid));
  const notes = new Map(Object.entries(saved.notes).flatMap(([rel, oid]): [string, string | null][] => (isInsideTree(rel) && isTracked(rel) && isVersion(oid) ? [[rel, oid]] : [])));
  return { theirs: saved.theirs, notes };
}

function saveApplied(gitDir: string, applied: Applied) {
  const file = path.join(gitDir, APPLIED_FILE);
  if (!applied.notes.size) { fs.rmSync(file, { force: true }); return; }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ theirs: applied.theirs, notes: Object.fromEntries(applied.notes) }));
  fs.renameSync(tmp, file);
}

function keepApplied(gitDir: string, applied: Applied) {
  try { saveApplied(gitDir, applied); return ''; } catch (err) { return 'could not save which notes this sync changed: ' + (err instanceof Error ? err.message : String(err)); }
}

function stampOf(at: number) {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + '-' + two(d.getMinutes());
}

function conflictName(rel: string, stamp: string, taken: (candidate: string) => boolean) {
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const base = rel.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = dir + stem + ' (conflict ' + stamp + (n > 1 ? ' ' + n : '') + ')' + ext;
    if (!taken(candidate)) return candidate;
  }
}

function parseMergeTree(out: string) {
  const tokens = out.split('\0');
  const entries: StageEntry[] = [];
  for (let i = 1; i < tokens.length && tokens[i] !== ''; i++) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(tokens[i]);
    if (m) entries.push({ mode: m[1], oid: m[2], stage: Number(m[3]), path: m[4] });
  }
  return { tree: tokens[0].trim(), entries };
}

function parseDiffTree(out: string): TreeChange[] {
  const tokens = out.split('\0');
  const changes: TreeChange[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(tokens[i]);
    if (!m) continue;
    changes.push({ path: tokens[i + 1], oldOid: ZERO_OID.test(m[3]) ? null : m[3], newOid: ZERO_OID.test(m[4]) ? null : m[4], mode: ZERO_OID.test(m[4]) ? m[1] : m[2] });
  }
  return changes;
}

function parseLsTree(out: string): TreeChange[] {
  return out.split('\0').flatMap((line) => {
    const m = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    return m ? [{ path: m[3], oldOid: null, newOid: m[2], mode: m[1] }] : [];
  });
}

async function treePaths(dir: string, tree: string) {
  const r = await run(['ls-tree', '-r', '-z', '--name-only', tree], dir, 60000);
  return new Set(r.ok ? r.stdout.split('\0').filter(Boolean).map((p) => p.toLowerCase()) : []);
}

const onDiskFor = (ctx: PullContext, applied: Applied) => (rel: string) => !applied.notes.has(rel) && fs.existsSync(path.join(ctx.tree, ...rel.split('/')));

async function resolveConflicts(ctx: PullContext, mergedTree: string, entries: StageEntry[], stamp: string, applied: Applied) {
  const sides = new Map<string, { ours?: StageEntry, theirs?: StageEntry }>();
  for (const e of entries) {
    const side = sides.get(e.path) || {};
    if (e.stage === 2) side.ours = e;
    if (e.stage === 3) side.theirs = e;
    sides.set(e.path, side);
  }
  const taken = await treePaths(ctx.dir, mergedTree);
  const onDisk = onDiskFor(ctx, applied);
  const lines: string[] = [];
  const copies: string[] = [];
  for (const [rel, { ours, theirs }] of sides) {
    const keep = ours || theirs;
    if (!keep) { lines.push('0 ' + '0'.repeat(40) + '\t' + rel); continue; }
    lines.push(keep.mode + ' ' + keep.oid + ' 0\t' + rel);
    if (ours && theirs && ours.oid !== theirs.oid && isTracked(rel)) {
      const copy = conflictName(rel, stamp, (c) => taken.has(c.toLowerCase()) || onDisk(c));
      taken.add(copy.toLowerCase());
      lines.push(theirs.mode + ' ' + theirs.oid + ' 0\t' + copy);
      copies.push(copy);
    }
  }
  const tree = await editedTree(ctx, mergedTree, lines);
  return tree ? { tree, copies } : null;
}

async function editedTree(ctx: PullContext, tree: string, lines: string[]) {
  const env = { GIT_INDEX_FILE: path.join(ctx.gitDir, 'notes-sync-index') };
  try {
    if (!(await run(['read-tree', tree], ctx.dir, 60000, undefined, env)).ok) return null;
    if (!(await run(['update-index', '-z', '--index-info'], ctx.dir, 60000, lines.map((l) => l + '\0').join(''), env)).ok) return null;
    const written = await run(['write-tree'], ctx.dir, 60000, undefined, env);
    return written.ok ? written.stdout.trim() : null;
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

async function filesOf(dir: string, tree: string) {
  const r = await run(['ls-tree', '-r', '-z', tree], dir, 120000);
  return r.ok ? parseLsTree(r.stdout).filter((f) => isTracked(f.path)) : null;
}

function byLowerCase(files: TreeChange[]) {
  const groups = new Map<string, TreeChange[]>();
  for (const file of files) { const key = file.path.toLowerCase(); groups.set(key, (groups.get(key) || []).concat(file)); }
  return groups;
}

type Names = { files: Set<string>, notes: Map<string, TreeChange[]>, folders: Map<string, string[]> };

function namesOf(files: TreeChange[]): Names {
  const folders = new Map<string, string[]>();
  for (const { path: rel } of files) {
    const parts = rel.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const key = parts.slice(0, depth).join('/').toLowerCase();
      const spellings = folders.get(key) || [];
      if (!spellings.includes(parts[depth - 1])) folders.set(key, spellings.concat(parts[depth - 1]).sort());
    }
  }
  return { files: new Set(files.map((f) => f.path)), notes: byLowerCase(files), folders };
}

function folderName(key: string, name: string, ours: Names, theirs: Names, base: Names) {
  const [our = [], their = [], old = []] = [ours, theirs, base].map((names) => names.folders.get(key));
  if (our.length > 1 || their.length > 1) return name;
  if (!our.length) return their[0] || name;
  return their.length && old[0] === our[0] ? their[0] : our[0];
}

function textsOfOneNote(key: string, merged: TreeChange[], ours: Names, theirs: Names, base: Names) {
  const [our, their, old] = [ours, theirs, base].map((names) => names.notes.get(key) || []);
  if (our.length !== 1 || their.length !== 1 || old.length !== 1) return null;
  const [mine, other, before] = [our[0].newOid, their[0].newOid, old[0].newOid];
  const isVersion = merged.every((f) => [mine, other, before].includes(f.newOid)) || merged.every((f) => f.newOid === merged[0].newOid);
  if (!isVersion) return null;
  if (mine === before) return { keep: other, copy: null };
  return { keep: mine, copy: other === mine || other === before ? null : other };
}

async function settleSpellings(ctx: PullContext, merged: { tree: string, copies: string[] }, ours: string, theirs: string, stamp: string, applied: Applied) {
  const mergeBase = await run(['merge-base', ours, theirs], ctx.dir);
  const files = await filesOf(ctx.dir, merged.tree);
  const ourFiles = await filesOf(ctx.dir, ours), theirFiles = await filesOf(ctx.dir, theirs);
  const baseFiles = mergeBase.ok ? await filesOf(ctx.dir, mergeBase.stdout.trim()) : [];
  if (!files || !ourFiles || !theirFiles || !baseFiles) return null;
  const inOurs = namesOf(ourFiles), inTheirs = namesOf(theirFiles), inBase = namesOf(baseFiles);
  const absOf = (rel: string) => path.join(ctx.tree, ...rel.split('/'));
  const settledPath = (rel: string) => {
    const parts = rel.split('/');
    let settled = '', parentsMatch = true;
    parts.slice(0, -1).forEach((name, i) => {
      const key = parts.slice(0, i + 1).join('/').toLowerCase();
      const wanted = folderName(key, name, inOurs, inTheirs, inBase);
      parentsMatch = parentsMatch && inBase.folders.get(key)?.length === 1 && ![inOurs, inTheirs].some((side) => (side.folders.get(key) || []).length > 1);
      settled += (parentsMatch || sameEntry(absOf(settled + name), absOf(settled + wanted)) ? wanted : name) + '/';
    });
    return settled + parts[parts.length - 1];
  };
  const rank = (rel: string) => (inOurs.files.has(rel) ? 0 : 2) + (inTheirs.files.has(rel) ? 1 : 0);
  const placed = files.map((file) => ({ file, rel: settledPath(file.path) }));
  const kept = new Map<string, typeof placed[number]>();
  const holders = new Map<string, typeof placed[number]>();
  const claim = (claims: typeof kept, name: string, entry: typeof placed[number]) => {
    const keep = claims.get(name);
    if (!keep || rank(entry.file.path) < rank(keep.file.path)) claims.set(name, entry);
  };
  for (const entry of placed) {
    claim(kept, entry.rel.toLowerCase(), entry);
    claim(holders, entry.rel, entry);
  }
  const mergedNotes = byLowerCase(files);
  const taken = new Set(kept.keys());
  const copied = new Set<string>();
  const removed: string[] = [], added: string[] = [], keeps: string[] = [];
  const settledNames = new Map(placed.map(({ file, rel }) => [file.path, rel]));
  const copies = merged.copies.map((copy) => settledNames.get(copy) || copy);
  for (const entry of placed) {
    const { file, rel } = entry;
    const key = rel.toLowerCase();
    const texts = textsOfOneNote(key, mergedNotes.get(key) || [], inOurs, inTheirs, inBase);
    const holder = holders.get(rel) || entry;
    const keep = !texts && holder !== entry ? holder : kept.get(key) || entry;
    const sideBySide = [inOurs, inTheirs].some((side) => side.files.has(keep.file.path) && side.files.has(file.path));
    const isDouble = keep !== entry && (rel === keep.rel || (!sideBySide && (!!texts || sameEntry(absOf(keep.file.path), absOf(file.path)))));
    if (!isDouble && rel === file.path) continue;
    removed.push('0 ' + '0'.repeat(40) + '\t' + file.path);
    if (!isDouble) { added.push(file.mode + ' ' + file.newOid + ' 0\t' + rel); continue; }
    if (texts) keeps.push(keep.file.mode + ' ' + texts.keep + ' 0\t' + keep.rel);
    const other = texts ? texts.copy : file.newOid === keep.file.newOid ? null : file.newOid;
    if (!other || copied.has(key + '\0' + other)) continue;
    copied.add(key + '\0' + other);
    const copy = conflictName(keep.rel, stamp, (c) => taken.has(c.toLowerCase()) || onDiskFor(ctx, applied)(c));
    taken.add(copy.toLowerCase());
    copies.push(copy);
    added.push(file.mode + ' ' + other + ' 0\t' + copy);
  }
  if (!removed.length) return merged;
  const tree = await editedTree(ctx, merged.tree, removed.concat(added, keeps));
  return tree ? { tree, copies } : null;
}

type Look = { oid: string, mtimeMs: number, size: number };

async function lookAtFiles(dir: string, files: string[]) {
  const looks = new Map<string, Look>();
  const present = files.flatMap((f) => { try { const st = fs.statSync(f); return st.isFile() ? [{ f, st }] : []; } catch (_) { return []; } });
  if (!present.length) return looks;
  const r = await run(['hash-object', '--no-filters', '--stdin-paths'], dir, 120000, present.map((p) => p.f).join('\n') + '\n');
  if (!r.ok) throw new Error('could not read the notes folder: ' + r.error);
  const got = r.stdout.split(/\r?\n/).filter((l) => /^[0-9a-f]{40,64}$/.test(l));
  present.forEach(({ f, st }, i) => { if (got[i]) looks.set(f, { oid: got[i], mtimeMs: st.mtimeMs, size: st.size }); });
  return looks;
}

function stillAsLooked(file: string, look: Look | null) {
  let st: fs.Stats | undefined;
  try { st = fs.statSync(file, { throwIfNoEntry: false }); } catch (_) { return false; }
  if (!look) return !st;
  return !!st && st.mtimeMs === look.mtimeMs && st.size === look.size;
}

function writeIfStill(file: string, data: Buffer, look: Look | null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.notes-sync-' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  if (!stillAsLooked(file, look)) { fs.rmSync(tmp, { force: true }); return false; }
  try { fs.renameSync(tmp, file); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
  return true;
}

function unpark(parked: string, from: string) {
  if (!fs.existsSync(from)) fs.renameSync(parked, from);
  else fs.rmSync(parked, { force: true });
}

function renameByCase(from: string, to: string, data: Buffer) {
  const parked = from + '.notes-case-' + process.pid + '.tmp';
  fs.renameSync(from, parked);
  let written: boolean;
  try { written = writeIfStill(to, data, null); }
  catch (err) { unpark(parked, from); throw err; }
  if (!written) { unpark(parked, from); return false; }
  try { fs.rmSync(parked, { force: true }); } catch (err) { console.error('[sync] could not remove ' + parked, err); }
  return true;
}

function respellFolder(parent: string, name: string) {
  const wanted = path.join(parent, name);
  if (!fs.existsSync(wanted)) return;
  const entries = fs.readdirSync(parent);
  if (entries.includes(name)) return;
  const plain = (text: string) => text.normalize('NFC').toLowerCase();
  const onDisk = entries.find((entry) => plain(entry) === plain(name) && sameEntry(path.join(parent, entry), wanted));
  if (onDisk) fs.renameSync(path.join(parent, onDisk), wanted);
}

function respellFolders(tree: string, changes: TreeChange[]) {
  const folders = new Set(changes.flatMap((c) => (c.newOid && c.path.includes('/') ? [c.path.slice(0, c.path.lastIndexOf('/'))] : [])));
  const settled = new Set<string>();
  for (const folder of [...folders].sort()) {
    let parent = tree;
    for (const name of folder.split('/')) {
      const wanted = path.join(parent, name);
      if (!settled.has(wanted)) respellFolder(parent, name);
      settled.add(wanted);
      parent = wanted;
    }
  }
}

function writeCopy(ctx: PullContext, file: string, data: Buffer, stamp: string) {
  const dir = path.dirname(file);
  const copy = path.join(dir, conflictName(path.basename(file), stamp, (c) => fs.existsSync(path.join(dir, c))));
  const rel = path.relative(ctx.tree, copy).split(path.sep).join('/');
  if (!writeIfStill(copy, data, null)) throw new Error('could not write the conflict copy ' + rel);
  return rel;
}

async function blobOf(ctx: PullContext, c: TreeChange) {
  const data = c.newOid ? await runBytes(['cat-file', 'blob', c.newOid], ctx.dir, MAX_BLOB_BYTES) : null;
  if (!data) throw new Error('could not read ' + c.path + ' from the repository');
  return data;
}

async function withSurvivors(ctx: PullContext, changes: TreeChange[], target: string) {
  const relevant = changes.filter((c) => isTracked(c.path));
  const arriving = new Set(relevant.filter((c) => c.newOid).map((c) => c.path.toLowerCase()));
  const lone = relevant.filter((c) => !c.newOid && !arriving.has(c.path.toLowerCase()));
  if (!lone.length) return relevant;
  const files = await filesOf(ctx.dir, target);
  if (!files) return null;
  const left = byLowerCase(files);
  const absOf = (rel: string) => path.join(ctx.tree, ...rel.split('/'));
  return relevant.concat([...new Set(lone.flatMap((c) => (left.get(c.path.toLowerCase()) || []).filter((f) => sameEntry(absOf(f.path), absOf(c.path))).slice(0, 1)))]);
}

async function applyChanges(ctx: PullContext, relevant: TreeChange[], stamp: string, applied: Applied) {
  const absOf = (rel: string) => path.join(ctx.tree, ...rel.split('/'));
  const looks = await lookAtFiles(ctx.dir, relevant.map((c) => absOf(c.path)));
  const changed: string[] = [];
  const copies: string[] = [];
  const byName = byLowerCase(relevant);
  respellFolders(ctx.tree, relevant);
  const same = (one: TreeChange, other: TreeChange) => sameEntry(absOf(one.path), absOf(other.path));
  const lookOf = (c: TreeChange) => looks.get(absOf(c.path)) || null;
  const folders = new Set(relevant.flatMap((c) => {
    const parts = c.newOid ? c.path.toLowerCase().split('/') : [];
    return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
  }));
  const removals: { gone: TreeChange, placed: TreeChange[] }[] = [];
  const remove = async ({ gone, placed }: { gone: TreeChange, placed: TreeChange[] }) => {
    const look = lookOf(gone);
    if (!look || look.oid !== gone.oldOid || placed.some((c) => same(c, gone)) || !stillAsLooked(absOf(gone.path), look)) return;
    await ctx.discard(absOf(gone.path));
    applied.notes.set(gone.path, null);
    changed.push(gone.path);
  };
  const blocksFolder = (c: TreeChange) => !c.newOid && folders.has(c.path.toLowerCase());
  for (const gone of relevant.filter(blocksFolder)) await remove({ gone, placed: [] });
  for (const group of byName.values()) {
    const leaving = group.filter((c) => !c.newOid && !blocksFolder(c));
    const placed: TreeChange[] = [];
    for (const arriving of group.filter((c) => c.newOid)) {
      const to = absOf(arriving.path);
      const data = await blobOf(ctx, arriving);
      const twin = placed.find((c) => same(c, arriving));
      if (twin) {
        if (twin.newOid !== arriving.newOid) copies.push(writeCopy(ctx, to, data, stamp));
        continue;
      }
      const isNewName = !arriving.oldOid && !fs.existsSync(to);
      const gone = leaving.find((c) => lookOf(c)?.oid === c.oldOid && (isNewName || same(c, arriving)));
      const look = lookOf(gone || arriving);
      placed.push(arriving);
      if (gone) leaving.splice(leaving.indexOf(gone), 1);
      else if (look && look.oid === arriving.newOid) continue;
      const moved = gone ? stillAsLooked(absOf(gone.path), look) && renameByCase(absOf(gone.path), to, data)
        : (look ? look.oid : null) === arriving.oldOid && writeIfStill(to, data, look);
      if (!moved) { copies.push(writeCopy(ctx, to, data, stamp)); continue; }
      if (gone) applied.notes.set(gone.path, null);
      applied.notes.set(arriving.path, arriving.newOid);
      changed.push(arriving.path);
    }
    for (const gone of leaving) removals.push({ gone, placed });
  }
  for (const removal of removals) await remove(removal);
  return { changed, copies };
}

async function withApplied(ctx: PullContext, changes: TreeChange[], applied: Applied, target: string) {
  if (!applied.notes.size) return changes;
  const files = await filesOf(ctx.dir, target);
  if (!files) return null;
  const inTarget = new Map(files.map((f) => [f.path, f]));
  const listed = new Map(changes.map((c) => [c.path, c]));
  const synthetic: TreeChange[] = [];
  for (const [rel, oid] of applied.notes) {
    const change = listed.get(rel);
    if (change) { change.oldOid = oid; continue; }
    const now = inTarget.get(rel);
    synthetic.push({ path: rel, oldOid: oid, newOid: now ? now.newOid : null, mode: now ? now.mode : '100644' });
  }
  return changes.concat(synthetic).filter((c) => c.oldOid !== c.newOid);
}

async function fetchRemote(dir: string, env?: Record<string, string>) {
  const r = await run(['fetch', '-q', 'origin', '+refs/heads/main:' + REMOTE_REF], dir, 120000, undefined, env);
  if (r.ok) return { ok: true as const, empty: false };
  if (/couldn't find remote ref|could not find remote ref/i.test(r.error || '')) return { ok: true as const, empty: true };
  return { ok: false as const, error: r.error || 'fetch failed' };
}

async function pullInto(ctx: PullContext): Promise<PullResult> {
  const fetched = await fetchRemote(ctx.dir, ctx.env);
  if (!fetched.ok) return { ok: false, error: fetched.error };
  const applied = readApplied(ctx.gitDir);
  const none = () => {
    saveApplied(ctx.gitDir, noneApplied());
    return { ok: true as const, changed: [], copies: [], merged: false };
  };
  if (fetched.empty) return none();
  const theirs = await commitOf(ctx.dir, REMOTE_REF);
  if (!theirs) return none();
  const ours = await commitOf(ctx.dir, 'HEAD');
  if (ours === theirs || (ours && await isAncestor(ctx.dir, theirs, ours))) return none();
  const stillFor = applied.theirs !== null && await isAncestor(ctx.dir, applied.theirs, theirs) && !(ours && await isAncestor(ctx.dir, applied.theirs, ours));
  if (!stillFor) applied.notes.clear();
  applied.theirs = theirs;
  const stamp = stampOf(ctx.now());
  let target = theirs;
  let merged = false;
  let mergeCopies: string[] = [];
  if (ours && !(await isAncestor(ctx.dir, ours, theirs))) {
    const m = await run(['merge-tree', '--write-tree', '-z', '--allow-unrelated-histories', ours, theirs], ctx.dir, 120000);
    if (m.code !== 0 && m.code !== 1) return { ok: false, error: /write-tree|unknown option/i.test(m.error || '') ? 'this git is too old to merge (Notes needs git 2.41 or newer)' : m.error || 'merge failed' };
    const { tree, entries } = parseMergeTree(m.stdout);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { ok: false, error: 'merge failed: ' + (m.error || 'no tree') };
    const resolved = entries.length ? await resolveConflicts(ctx, tree, entries, stamp, applied) : { tree, copies: [] };
    if (!resolved) return { ok: false, error: 'could not settle the conflicts' };
    const settled = await settleSpellings(ctx, resolved, ours, theirs, stamp, applied);
    if (!settled) return { ok: false, error: 'could not settle the conflicts' };
    const commit = await run(AUTHOR.concat(['commit-tree', settled.tree, '-p', ours, '-p', theirs, '-m', 'sync ' + stamp]), ctx.dir, 60000);
    if (!commit.ok) return { ok: false, error: commit.error || 'could not record the merge' };
    target = commit.stdout.trim();
    merged = true;
    mergeCopies = settled.copies;
  }
  const diff = ours
    ? await run(['diff-tree', '-r', '-z', '--no-renames', '--raw', ours, target], ctx.dir, 120000)
    : await run(['ls-tree', '-r', '-z', target], ctx.dir, 120000);
  if (!diff.ok) return { ok: false, error: diff.error || 'could not compare versions' };
  const listed = await withApplied(ctx, ours ? parseDiffTree(diff.stdout) : parseLsTree(diff.stdout), applied, target);
  const changes = listed && await withSurvivors(ctx, listed, target);
  if (!changes) return { ok: false, error: 'could not list the new version' };
  let done: { changed: string[], copies: string[] };
  try { done = await applyChanges(ctx, changes, stamp, applied); }
  catch (err) {
    const unsaved = keepApplied(ctx.gitDir, applied);
    if (unsaved) throw new Error((err instanceof Error ? err.message : String(err)) + '; ' + unsaved, { cause: err });
    throw err;
  }
  const moved = await run(['update-ref', '-m', 'notes sync', 'HEAD', target].concat(ours ? [ours] : []), ctx.dir);
  if (!moved.ok) return { ok: false, error: [moved.error || 'could not move to the new version', keepApplied(ctx.gitDir, applied)].filter(Boolean).join('; ') };
  const cleared = keepApplied(ctx.gitDir, noneApplied());
  if (cleared) console.error('[sync] ' + cleared);
  const reset = await run(['read-tree', target], ctx.dir, 120000);
  if (!reset.ok) return { ok: false, error: reset.error || 'could not reset the index' };
  return { ok: true, changed: done.changed, copies: mergeCopies.concat(done.copies), merged };
}

export type { PullContext, PullResult, Applied };
export { pullInto, conflictName, parseMergeTree, parseDiffTree, stampOf, readApplied, saveApplied };
