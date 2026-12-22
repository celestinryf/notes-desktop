import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as H from './shared/helpers.mts';
import { isObjectLike, isRecord } from './shared/helpers.mts';
import * as Themes from './shared/themes.mts';
import { isMacPlatform, systemBinOf } from './shared/primary-key.mts';
import * as F from './files.mts';
import * as L from './lock.mts';
import * as FM from './shared/front-matter.mts';
import { VaultLinker, nameHints } from './vault-links.mts';
import { restoreFromBin, removeFromBin, forgetBinRecord, binReachable } from './recycle-bin.mts';
import type { Recycled } from './recycle-bin.mts';
import { DEFAULT_TEX_OPTIONS, texOptionsFrom, texOptionsPatch } from './tex-build.mts';

const SCHEMA_VERSION = 2;
const BIN_NAME = systemBinOf(process.platform) || 'Recycle Bin';
const TAGS_IN_FILES_VERSION = 2;
const MAX_BACKUPS = 10;
const BACKUP_MIN_INTERVAL_MS = 10 * 60 * 1000;
const JOURNAL_MIN_BYTES = 1024 * 1024;
const JOURNAL_SHARE_OF_BASE = 0.25;
const SET_ASIDE_KEPT = 3;
const SET_ASIDE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_JOURNAL_INFIX = '.stale-';
const SAVE_PAUSED = {
  unreadable: 'Your notes file could not be read (it may be locked by another program). Saving is paused so nothing is overwritten; restart Notes once it is free.',
  notKept: 'Your notes file is damaged and Notes could not keep a copy of it. Saving is paused so it is not overwritten; restart Notes to try again.',
  notReplaced: 'Your notes file is damaged and Notes could not replace it with the newest backup (it may be read-only or locked). Saving is paused so nothing is lost; restart Notes once the file can be changed.',
  journalNotKept: 'Your notes file is damaged, and Notes could not keep a copy of your latest edits before restoring the newest backup. Saving is paused so they are not lost; restart Notes to try again.',
  journalUnreadable: 'Your notes file is damaged, and Notes could not read your latest edits (they may be locked by another program) to add them to the newest backup. Saving is paused so they are not lost; restart Notes once they are free.',
} as const;
const DAMAGED_COPY_INFIX = '.corrupt-';
const OUTSIDE_COPY_INFIX = '.outside-';
const OUTSIDE_WRITE_RETRY_MS = 2000;
const SCAN_YIELD_EVERY = 256;
const SCAN_READERS = 16;
const SCAN_TARGETED_MAX = 1000;
const BUSY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
const NEW_FILE_TRIES = 100;

type Change = { notes?: Note[]; dropped?: string[]; folders?: boolean; vaults?: boolean; settings?: boolean };
type MoveReport = { notesDir: string; notes: number; folders: number; links: number; renamed: { kind: 'note' | 'folder'; from: string; to: string }[] };
type ScanChange = Change & { notes: Note[]; dropped: string[] };
type RollbackScope = { notes: readonly Note[]; folders: boolean; vaults: boolean; settings: boolean };
type DiskDir = { full: string; key: string; name: string; parentKey: string };
type FoundFile = { full: string; key: string; name: string; dirKey: string };
type DiskFile = FoundFile & { mtime: number | null; text?: string | null };
type DiskView = { dirs: DiskDir[]; files: DiskFile[]; changed: Set<string> | null };
type DiskStamp = { size: number; mtimeMs: number; ino: number };
type LibraryBase = { stamp: DiskStamp | null; journalId: string | null; settings: Settings; folders: Folder[] };
type OutsideEdit =
  | { kind: 'merged'; notes: Note[]; dropped: string[]; refresh: string[]; settings: (keyof Settings)[]; settingsBefore: Settings; folders: boolean }
  | { kind: 'set-aside'; file: string }
  | { kind: 'restored' }
  | { kind: 'unreadable' };
type RowTaken = 'same' | 'changed' | 'relinked';

const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  hotkey: 'CommandOrControl+Alt+N',
  theme: 'system',
  colorScheme: 'notes',
  customColors: null,
  fontSize: 16,
  openAtLogin: true,
  alwaysOnTop: false,
  autoUpdate: true,
  sort: 'updated',
  sidebarCollapsed: false,
  hintsShown: [],
  listCollapsed: false,
  listMode: 'tree',
  listLayout: 1,
  lastFolderId: null,
  sidebarWidth: H.PANE_LIMITS.sidebarWidth.def,
  listWidth: H.PANE_LIMITS.listWidth.def,
  expandedFolders: [],
  treeExpanded: [],
  tagsCollapsed: false,
  editorMode: 'rendered',
  editorAlign: 'center',
  editorWidth: 760,
  columnLayout: 3,
  panes: null,
  gitEnabled: true,
  gitRemote: '',
  ttsVoice: '',
  ttsRate: 1,
  zoomLevel: 0,
  window: null,
});

const EDITOR_WIDTH = { min: 480, max: 1600 };

type NoteInput = Partial<Omit<Note, 'tags'>> & { tags?: string[] | string };
type NoteUpdate = NoteInput & { force?: boolean };
type LinkOptions = { title?: string; tags?: string[] | string; folderId?: string | null };

const FILE_KINDS: readonly string[] = ['text', 'pdf', 'docx', 'sheet', 'image', 'binary'];

const isPublicView = (n: Note | PublicNote): n is PublicNote => !('lock' in n && n.lock !== undefined) && 'locked' in n && typeof n.locked === 'boolean';
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFileKind = (v: unknown): v is FileKind => typeof v === 'string' && FILE_KINDS.includes(v);
const isPresent = <T,>(v: T | null): v is T => v !== null;

function clampEditorWidth(v: number) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.editorWidth;
  if (n <= 0) return 0;
  return Math.min(EDITOR_WIDTH.max, Math.max(EDITOR_WIDTH.min, Math.round(n)));
}

const FOLDER_NAME_MAX = 80;

function stem(fileName: string) {
  const ext = path.extname(fileName);
  return ext ? fileName.slice(0, -ext.length) : fileName;
}

function cleanFolderName(name: unknown) {
  const s = String(name == null ? '' : name).replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return (s || 'Untitled folder').slice(0, FOLDER_NAME_MAX);
}

const MAX_BOOK_PAGES = 5000;

function sanitizeFolder(raw: unknown, now: number): Folder | null {
  if (!isObjectLike(raw)) return null;
  return folderFrom(raw, now);
}

const folderOrder = (f: Folder) => (f.order === null ? Number.MAX_SAFE_INTEGER : f.order);
const compareFolders = (a: Folder, b: Folder) => folderOrder(a) - folderOrder(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.createdAt - b.createdAt;

function folderFrom(raw: Record<string, unknown>, now: number): Folder {
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    name: cleanFolderName(raw.name),
    parentId: typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : null,
    createdAt: isFiniteNumber(raw.createdAt) ? raw.createdAt : now,
    order: isFiniteNumber(raw.order) ? raw.order : null,
    vaultId: typeof raw.vaultId === 'string' && raw.vaultId ? raw.vaultId : null,
    dirPath: typeof raw.dirPath === 'string' && raw.dirPath ? raw.dirPath : null,
    book: !!raw.book,
    pageOrder: Array.isArray(raw.pageOrder) ? raw.pageOrder.filter((x: unknown) => typeof x === 'string' && x).slice(0, MAX_BOOK_PAGES) : [],
  };
}

function sanitizeVault(raw: unknown, now: number): Vault | null {
  if (!isObjectLike(raw) || typeof raw.path !== 'string' || !raw.path) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    name: cleanFolderName(raw.name || path.basename(raw.path)),
    path: path.resolve(raw.path),
    remote: typeof raw.remote === 'string' ? raw.remote.trim().slice(0, 500) : '',
    autoSync: raw.autoSync !== false,
    syncMinutes: Number.isFinite(Number(raw.syncMinutes)) ? Math.min(240, Math.max(1, Math.round(Number(raw.syncMinutes)))) : 5,
    createdAt: isFiniteNumber(raw.createdAt) ? raw.createdAt : now,
    home: !!raw.home,
  };
}

const VAULT_EXT = new Set<string>(H.NOTE_FILE_EXT);
const LOCK_EXT = 'mdlock';
const LOCKED_NAME = 'Locked note';
const isLockPath = (p: string | null | undefined) => F.extOf(String(p || '')) === LOCK_EXT;
const scannedFile = (name: string) => VAULT_EXT.has(F.extOf(name)) || isLockPath(name);

function lockFileText(lock: NoteLock, tags: readonly string[]) {
  return JSON.stringify({ notesLock: 1, tags, lock }, null, 2) + '\n';
}

function readLockFile(text: string | null | undefined) {
  const raw = parseLine(String(text || ''));
  const lock = isRecord(raw) ? L.sanitizeLock(raw.lock) : null;
  return isRecord(raw) && lock ? { lock, tags: H.parseTags(raw.tags || []) } : null;
}

function derivedStem(body: string) {
  return H.safeFilename(H.deriveTitle({ title: '', body }));
}

function numberedName(name: string, base: string) {
  return name === base || (name.startsWith(base + ' ') && /^\d+$/.test(name.slice(base.length + 1)));
}

function homeTitle(fileName: string, body: string, locked: boolean) {
  const s = stem(fileName);
  return numberedName(s, locked ? LOCKED_NAME : derivedStem(body)) ? '' : s;
}

function moveFileSync(from: string, to: string) {
  try { retryWhileBusy(() => fs.renameSync(from, to)); } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    try { retryWhileBusy(() => fs.rmSync(from)); } catch (rmErr) { try { fs.rmSync(to, { force: true }); } catch (_) {  } throw rmErr; }
  }
}
const VAULT_SKIP_DIRS = new Set(['.git', '.trash', '.obsidian', 'node_modules', '.vscode', '.idea']);
const MOVING_MARKER = '.notes-moving.json';

function folderDirName(name: string) {
  const safe = H.safeFilename(name);
  return /^\./.test(safe) || VAULT_SKIP_DIRS.has(safe.toLowerCase()) ? H.safeFilename('Folder ' + safe.replace(/^\.+/, '')) : safe;
}

function clearUnfinishedMove(dir: string, marker: string) {
  const raw = fs.existsSync(marker) ? parseLine(fs.readFileSync(marker, 'utf8')) : null;
  if (!isRecord(raw)) return;
  const inside = (rel: unknown): string | null => {
    if (typeof rel !== 'string' || !rel) return null;
    const full = path.resolve(dir, rel);
    const folds = F.diskFoldsCase(dir);
    return F.pathKey(full, folds).startsWith(F.pathKey(dir, folds) + '\\') ? full : null;
  };
  for (const entry of Array.isArray(raw.files) ? raw.files : []) {
    const full = isRecord(entry) ? inside(entry.rel) : null;
    const at = isRecord(entry) && isFiniteNumber(entry.at) ? entry.at : null;
    const mtime = full ? F.mtimeOf(full) : null;
    if (full && at !== null && mtime !== null && Math.abs(mtime - at) < 2000) { try { fs.rmSync(full, { force: true }); } catch (_) {  } }
  }
  const dirs = (Array.isArray(raw.dirs) ? raw.dirs : []).map(inside).filter((d): d is string => !!d).sort((a, b) => b.length - a.length);
  for (const d of dirs) { try { fs.rmdirSync(d); } catch (_) {  } }
  fs.rmSync(marker, { force: true });
}

function assertVaultDirName(name: string) {
  const safe = H.safeFilename(name);
  if (/^\./.test(safe) || VAULT_SKIP_DIRS.has(safe.toLowerCase())) throw Object.assign(new Error('A vault folder cannot be named "' + safe + '": the app does not scan folders with that name.'), { code: 'ENAME' });
}

function uniqueName(dir: string, base: string, ext: string) {
  let candidate = base + ext;
  let i = 2;
  while (fs.existsSync(path.join(dir, candidate))) { candidate = base + ' ' + i + ext; i++; }
  return candidate;
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryWhileBusy<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return fn(); } catch (err) {
      if (attempt >= 4 || !BUSY_CODES.includes(err.code)) throw err;
      sleepSync(20 * (attempt + 1));
    }
  }
}

function appendOnce(file: string, text: string) {
  const fd = retryWhileBusy(() => fs.openSync(file, 'a'));
  try { fs.appendFileSync(fd, text, 'utf8'); } finally { fs.closeSync(fd); }
}

function replaceFile(tmp: string, target: string) {
  try { retryWhileBusy(() => fs.renameSync(tmp, target)); } catch (err) {
    if (!BUSY_CODES.includes(err.code)) throw err;
    try {
      fs.copyFileSync(tmp, target);
      fs.unlinkSync(tmp);
    } catch (_) {
      throw err;
    }
  }
}

function writeFileAtomic(file: string, text: string) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    replaceFile(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {  }
    throw err;
  }
}

function parseLibrary(text: string | null): { library: Record<string, unknown>; error: null } | { library: null; error: Error } {
  if (text === null) return { library: null, error: new Error('notes.json is not valid UTF-8') };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (err) { return { library: null, error: err }; }
  return isRecord(raw) ? { library: raw, error: null } : { library: null, error: new Error('notes.json holds no notes library') };
}

function removeIfPresent(file: string) {
  try { fs.rmSync(file, { force: true }); return true; } catch (_) { return false; }
}

type FileUndo =
  | { kind: 'moved'; from: string; to: string }
  | { kind: 'created'; file: string }
  | { kind: 'made-dir'; dir: string }
  | { kind: 'removed-dir'; dir: string }
  | { kind: 'rewrote'; file: string; before: Buffer | null };

function sameEntry(a: string, b: string) {
  try {
    const x = fs.statSync(a, { bigint: true });
    const y = fs.statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch (_) { return false; }
}

function renamedName(from: string, current: string, base: string, ext: string) {
  const dir = path.dirname(from);
  const target = path.join(dir, base + ext);
  const inPlace = base.toLowerCase() === current.toLowerCase() && (!fs.existsSync(target) || sameEntry(from, target));
  return inPlace ? base + ext : uniqueName(dir, base, ext);
}

function bytesBefore(file: string): Buffer | null {
  try { return fs.readFileSync(file); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function putBack(file: string, before: Buffer | null) {
  if (before) fs.writeFileSync(file, before);
  else fs.rmSync(file);
}

function undoStep(step: FileUndo) {
  try {
    if (step.kind === 'moved') {
      if (fs.existsSync(step.from) && !sameEntry(step.from, step.to)) return false;
      moveFileSync(step.to, step.from);
    } else if (step.kind === 'created') fs.rmSync(step.file);
    else if (step.kind === 'made-dir') fs.rmdirSync(step.dir);
    else if (step.kind === 'removed-dir') fs.mkdirSync(step.dir);
    else putBack(step.file, step.before);
    return true;
  } catch (_) { return false; }
}

class FileSteps {
  done: FileUndo[];
  removeAfter: string[];
  constructor() {
    this.done = [];
    this.removeAfter = [];
  }

  makeDir(dir: string) {
    const missing: string[] = [];
    for (let d = path.resolve(dir); !fs.existsSync(d) && path.dirname(d) !== d; d = path.dirname(d)) missing.push(d);
    fs.mkdirSync(dir, { recursive: true });
    for (const d of missing.reverse()) this.done.push({ kind: 'made-dir', dir: d });
  }

  createFile(dir: string, base: string, ext: string, text: string) {
    for (let tries = 1; ; tries++) {
      const file = path.join(dir, uniqueName(dir, base, ext));
      let fd: number;
      try { fd = fs.openSync(file, 'wx'); } catch (err) {
        if (err.code === 'EEXIST' && tries < NEW_FILE_TRIES) continue;
        throw err;
      }
      this.done.push({ kind: 'created', file });
      try { fs.writeFileSync(fd, text, 'utf8'); } finally { fs.closeSync(fd); }
      return file;
    }
  }

  move(from: string, to: string) {
    moveFileSync(from, to);
    this.done.push({ kind: 'moved', from, to });
  }

  writeText(file: string, body: string) {
    this.done.push({ kind: 'rewrote', file, before: bytesBefore(file) });
    return F.writeTextInPlace(file, body);
  }

  replaceFile(file: string, text: string) {
    const before = bytesBefore(file);
    writeFileAtomic(file, text);
    this.done.push({ kind: 'rewrote', file, before });
    return F.mtimeOf(file);
  }

  removeDir(dir: string) {
    try { fs.rmdirSync(dir); } catch (_) { return; }
    this.done.push({ kind: 'removed-dir', dir });
  }

  removeAfterCommit(file: string) {
    const dir = path.dirname(file);
    const aside = path.join(dir, uniqueName(dir, '.' + path.basename(file), '.notes-removed'));
    this.move(file, aside);
    this.removeAfter.push(aside);
  }

  undo() {
    for (let step = this.done.pop(); step; step = this.done.pop()) {
      if (!undoStep(step)) { this.forget(); return false; }
    }
    this.forget();
    return true;
  }

  forget() {
    this.done = [];
    this.removeAfter = [];
  }

  finish() {
    this.done = [];
    for (const file of this.removeAfter.splice(0)) { try { retryWhileBusy(() => fs.rmSync(file, { force: true })); } catch (_) {  } }
  }
}

function setAsideTime(suffix: string) {
  const m = /^(\d+)(?:-\d+)?$/.exec(suffix);
  return m ? Number(m[1]) : null;
}

function moveAside(from: string, to: string) {
  try { retryWhileBusy(() => fs.renameSync(from, to)); return true; } catch (_) { return false; }
}

function copyToNewFile(from: string, target: string) {
  try { fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL); } catch (err) {
    if (err.code !== 'EEXIST') removeIfPresent(target);
    throw err;
  }
}

function copyAside(from: string, to: string): string | null {
  for (let n = 0; n < 100; n++) {
    const target = n ? to + '-' + n : to;
    try { retryWhileBusy(() => copyToNewFile(from, target)); return target; } catch (err) {
      if (err.code !== 'EEXIST') return null;
    }
  }
  return null;
}

function backupStamp(name: string) {
  return name.startsWith('notes-') && name.endsWith('.json') ? H.parseFileStamp(name.slice('notes-'.length, -'.json'.length)) : null;
}

function readWithRetry(file: string): { bytes: Buffer | null; error: Error | null } {
  let error: Error | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try { return { bytes: fs.readFileSync(file), error: null }; } catch (err) {
      if (err.code === 'ENOENT') return { bytes: null, error: null };
      error = err;
      sleepSync(50 * (attempt + 1));
    }
  }
  return { bytes: null, error };
}

const UTF8_KEEPING_BOM = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: Uint8Array): string | null {
  try { return UTF8_KEEPING_BOM.decode(bytes); } catch (_) { return null; }
}

function parseLine(line: string): unknown {
  try { return JSON.parse(line); } catch (_) { return null; }
}

function parseUtf8(bytes: Uint8Array): unknown {
  const text = decodeUtf8(bytes);
  return text === null ? null : parseLine(text);
}

function splitLines(bytes: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
    lines.push(bytes.subarray(start, end));
    start = end + 1;
  }
  lines.push(bytes.subarray(start));
  return lines;
}

function parseJournal(bytes: Buffer) {
  const lines = splitLines(bytes).map(decodeUtf8).filter((l) => l === null || l.trim()).map((l) => (l === null ? null : parseLine(l)));
  const first = lines[0];
  const header = isRecord(first) && !Object.hasOwn(first, 'change') ? first : null;
  const journalId = header && typeof header.journalId === 'string' ? header.journalId : null;
  return { header, journalId, records: header ? lines.slice(1) : lines };
}

function baseMatches(file: string, header: Record<string, unknown>) {
  const stamp = stampOf(file);
  return !!stamp && stamp.size === header.baseSize && stamp.mtimeMs === header.baseMtime;
}

function stampOf(file: string): DiskStamp | null {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch (_) { return null; }
}

const sameStamp = (a: DiskStamp | null, b: DiskStamp | null) => (a && b ? a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino : a === b);
const byName = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);
const keysInOrder = (_key: string, v: unknown) => (isRecord(v) ? Object.fromEntries(Object.entries(v).sort(byName)) : v);
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a, keysInOrder) === JSON.stringify(b, keysInOrder);
const sameFields = (a: object, b: object) => {
  for (const key of new Set(Object.keys(a).concat(Object.keys(b)))) {
    const x: unknown = Reflect.get(a, key);
    const y: unknown = Reflect.get(b, key);
    if (x !== y && !(typeof x === 'object' && typeof y === 'object' && sameValue(x, y))) return false;
  }
  return true;
};
const isSettingKey = (key: string): key is keyof Settings => Object.hasOwn(DEFAULT_SETTINGS, key);

function libraryBase(stamp: DiskStamp | null, doc: unknown, now: number): LibraryBase {
  const d = isRecord(doc) ? doc : {};
  const folders: unknown[] = Array.isArray(d.folders) ? d.folders : [];
  return { stamp, journalId: typeof d.journalId === 'string' ? d.journalId : null, settings: sanitizeSettings(d.settings), folders: folders.map((f) => sanitizeFolder(f, now)).filter(isPresent) };
}

function readLibrary(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, 'notes.json');
  const readBase = () => {
    const base = readWithRetry(file);
    const raw = base.bytes === null ? null : parseUtf8(base.bytes);
    return isRecord(raw) ? raw : null;
  };
  let raw = readBase();
  for (let attempt = 0; raw && attempt < 3; attempt++) {
    const read = readWithRetry(path.join(dir, 'notes.journal'));
    if (read.bytes === null) return raw;
    const journal = parseJournal(read.bytes);
    if (journal.header && journal.journalId && raw.journalId === journal.journalId) return replayJournal(raw, journal.records, !baseMatches(file, journal.header));
    const again = readBase();
    if (!again || again.journalId === raw.journalId) return raw;
    raw = again;
  }
  return raw;
}

function restoreFields<T extends object>(target: T, copy: T) {
  for (const k of Object.keys(target)) if (!Object.hasOwn(copy, k)) Reflect.deleteProperty(target, k);
  Object.assign(target, copy);
}

const copyNote = (n: Note): Note => Object.assign({}, n, { tags: n.tags.slice() });
const copySettings = (s: Settings): Settings => Object.assign({}, s, { expandedFolders: s.expandedFolders.slice(), treeExpanded: s.treeExpanded.slice(), hintsShown: s.hintsShown.slice() });
const touchesContent = (c: Change) => !!((c.notes && c.notes.length) || (c.dropped && c.dropped.length) || c.folders);
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function replayJournal(doc: Record<string, unknown>, lines: unknown[], baseWasEdited: boolean, touched?: Set<string>): Record<string, unknown> {
  const records = lines.flatMap((line) => (isRecord(line) && Array.isArray(line.change) ? line.change : []));
  const out = Object.assign({}, doc);
  const notes: unknown[] = Array.isArray(doc.notes) ? doc.notes.slice() : [];
  const idOf = (n: unknown) => (isObjectLike(n) && typeof n.id === 'string' ? n.id : null);
  const inBase = new Map<string, number>();
  notes.forEach((n, i) => { const nid = idOf(n); if (nid !== null && !inBase.has(nid)) inBase.set(nid, i); });
  const front: unknown[] = [];
  const inFront = new Map<string, number>();
  const dropped = new Set<string>();
  const baseIsNewer = (current: unknown, next: Record<string, unknown>) => baseWasEdited && isObjectLike(current) && isFiniteNumber(current.updatedAt) && isFiniteNumber(next.updatedAt) && current.updatedAt > next.updatedAt;
  for (const rec of records) {
    if (!isRecord(rec)) continue;
    const note = rec.note;
    const nid = idOf(note);
    if (nid !== null && isRecord(note)) {
      if (touched) touched.add(nid);
      dropped.delete(nid);
      const i = inBase.get(nid);
      const j = inFront.get(nid);
      if (i !== undefined) { if (!baseIsNewer(notes[i], note)) notes[i] = note; }
      else if (j !== undefined) front[j] = note;
      else { inFront.set(nid, front.length); front.push(note); }
    } else if (typeof rec.drop === 'string') {
      dropped.add(rec.drop);
      if (touched) touched.add(rec.drop);
    } else if (Array.isArray(rec.folders)) out.folders = rec.folders;
    else if (Array.isArray(rec.vaults)) out.vaults = rec.vaults;
    else if (isRecord(rec.settings)) out.settings = rec.settings;
  }
  out.notes = front.reverse().concat(notes).filter((n) => { const nid = idOf(n); return nid === null || !dropped.has(nid); });
  return out;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const skippedDir = (name: string) => VAULT_SKIP_DIRS.has(name) || name.startsWith('.');

function readFoundFiles(found: readonly FoundFile[], known: Map<string, Note>) {
  return mapLimit(found, SCAN_READERS, async (f): Promise<DiskFile> => {
    const note = known.get(f.key);
    if (note) {
      const mtime = await F.mtimeOfAsync(f.full);
      if (note.fileMtime === mtime) return Object.assign({ mtime }, f);
    }
    try { const r = await F.readTextAsync(f.full); return Object.assign({ mtime: r.mtime, text: r.body }, f); }
    catch (_) { return Object.assign({ mtime: F.mtimeOf(f.full), text: null }, f); }
  });
}

async function readVaultTree(root: string, known: Map<string, Note>): Promise<DiskView | null> {
  try { fs.readdirSync(root); } catch (_) { return null; }
  const dirs: DiskDir[] = [];
  const found: FoundFile[] = [];
  let seen = 0;
  const folds = F.diskFoldsCase(root);
  const walk = async (dir: string, dirKey: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (++seen % SCAN_YIELD_EVERY === 0) await yieldToLoop();
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skippedDir(e.name)) continue;
        const key = F.pathKey(full, folds);
        dirs.push({ full, key, name: e.name, parentKey: dirKey });
        await walk(full, key);
      } else if (e.isFile() && scannedFile(e.name)) {
        found.push({ full, key: F.pathKey(full, folds), name: e.name, dirKey });
      }
    }
  };
  await walk(root, F.pathKey(root, folds));
  return { dirs, files: await readFoundFiles(found, known), changed: null };
}

async function readVaultPaths(root: string, paths: readonly string[], known: Map<string, Note>, folderKeys: ReadonlySet<string>): Promise<DiskView | null> {
  const folds = F.diskFoldsCase(root);
  const rootKey = F.pathKey(root, folds);
  const found: FoundFile[] = [];
  const changed = new Set<string>();
  for (const p of new Set(paths)) {
    const full = path.resolve(root, p);
    const key = F.pathKey(full, folds);
    if (key === rootKey) return null;
    if (!key.startsWith(rootKey + '\\')) continue;
    const parts = path.relative(root, full).split(/[\\/]/);
    if (parts.slice(0, -1).some(skippedDir)) continue;
    const st = await fs.promises.lstat(full).catch(() => null);
    if (!st) {
      if (folderKeys.has(key)) return null;
      changed.add(key);
      continue;
    }
    if (st.isDirectory()) {
      if (skippedDir(parts[parts.length - 1]) || folderKeys.has(key)) continue;
      return null;
    }
    if (!st.isFile() || !scannedFile(full)) continue;
    const dirKey = F.pathKey(path.dirname(full), folds);
    if (!folderKeys.has(dirKey)) return null;
    changed.add(key);
    found.push({ full, key, name: path.basename(full), dirKey });
  }
  return { dirs: [], files: await readFoundFiles(found, known), changed };
}

function readVaultText(full: string, mtime: number | null) {
  try { const r = F.readText(full); return { mtime: r.mtime, text: r.body }; } catch (_) { return { mtime, text: null }; }
}

function clampFontSize(n: number) {
  const v = Number(n);
  if (!Number.isFinite(v)) return DEFAULT_SETTINGS.fontSize;
  return Math.min(28, Math.max(12, Math.round(v)));
}

const TABS_MAX = 50;

function sanitizePanes(raw: unknown): Panes {
  const p: Record<string, unknown> = isRecord(raw) ? raw : {};
  const side = (v: unknown): PaneSide => {
    const o: Record<string, unknown> = isObjectLike(v) ? v : {};
    const ids = Array.isArray(o.ids) ? Array.from(new Set<string>(o.ids.filter((x: unknown) => typeof x === 'string' && x && x.length <= 100))).slice(0, TABS_MAX) : [];
    return { ids, current: typeof o.current === 'string' && ids.includes(o.current) ? o.current : null };
  };
  const left = side(p.left);
  const right = side(p.right);
  right.ids = right.ids.filter((id) => !left.ids.includes(id));
  if (right.current && !right.ids.includes(right.current)) right.current = null;
  const ratio = Number(p.ratio);
  return {
    split: !!p.split,
    ratio: Number.isFinite(ratio) ? Math.min(0.8, Math.max(0.2, Math.round(ratio * 1000) / 1000)) : 0.5,
    active: p.split && p.active === 'right' ? 'right' : 'left',
    left,
    right: p.split ? right : { ids: [], current: null },
  };
}

function sanitizeSettings(input: unknown) {
  const src: Record<string, unknown> = isRecord(input) ? input : {};
  const s: Settings = Object.assign({}, DEFAULT_SETTINGS, src);
  const acc = H.parseAccelerator(s.hotkey, isMacPlatform(process.platform));
  s.hotkey = acc.ok && acc.value ? acc.value : DEFAULT_SETTINGS.hotkey;
  s.theme = ['system', 'light', 'dark'].includes(s.theme) ? s.theme : 'system';
  s.customColors = Themes.cleanCustom(s.customColors);
  s.colorScheme = Themes.cleanSchemeId(s.colorScheme, s.customColors);
  s.fontSize = clampFontSize(s.fontSize);
  s.openAtLogin = !!s.openAtLogin;
  s.alwaysOnTop = !!s.alwaysOnTop;
  s.autoUpdate = !!s.autoUpdate;
  s.sidebarCollapsed = !!s.sidebarCollapsed;
  s.listCollapsed = !!s.listCollapsed;
  s.listMode = s.listMode === 'list' ? 'list' : 'tree';
  if ((Number(src.listLayout) || 0) < 1) s.listMode = 'tree';
  s.listLayout = 1;
  s.treeExpanded = Array.isArray(s.treeExpanded) ? s.treeExpanded.filter((x) => typeof x === 'string').slice(0, 5000) : [];
  s.tagsCollapsed = !!s.tagsCollapsed;
  s.lastFolderId = typeof s.lastFolderId === 'string' && s.lastFolderId ? s.lastFolderId : null;
  s.zoomLevel = Number.isFinite(Number(s.zoomLevel)) ? Math.max(-3, Math.min(5, Math.round(Number(s.zoomLevel) * 2) / 2)) : 0;
  s.sidebarWidth = H.clampPane('sidebarWidth', s.sidebarWidth);
  s.listWidth = H.clampPane('listWidth', s.listWidth);
  s.expandedFolders = Array.isArray(s.expandedFolders) ? s.expandedFolders.filter((x) => typeof x === 'string').slice(0, 5000) : [];
  s.hintsShown = Array.isArray(s.hintsShown) ? s.hintsShown.filter((x) => typeof x === 'string').slice(0, 100) : [];
  s.editorMode = s.editorMode === 'source' ? 'source' : 'rendered';
  s.editorAlign = ['left', 'center', 'right'].includes(s.editorAlign) ? s.editorAlign : DEFAULT_SETTINGS.editorAlign;
  s.editorWidth = clampEditorWidth(s.editorWidth);
  const layout = Number(src.columnLayout) || 0;
  if (layout < 2 && s.editorWidth === 760 && s.editorAlign === 'left') s.editorAlign = DEFAULT_SETTINGS.editorAlign;
  if (layout < 3 && s.editorWidth === 0) s.editorWidth = DEFAULT_SETTINGS.editorWidth;
  s.columnLayout = 3;
  s.panes = s.panes == null ? null : sanitizePanes(s.panes);
  s.gitEnabled = !!s.gitEnabled;
  s.gitRemote = typeof s.gitRemote === 'string' ? s.gitRemote.trim().slice(0, 500) : '';
  s.ttsVoice = typeof s.ttsVoice === 'string' ? s.ttsVoice.slice(0, 200) : '';
  s.ttsRate = Number.isFinite(Number(s.ttsRate)) ? Math.min(2, Math.max(0.5, Math.round(Number(s.ttsRate) * 10) / 10)) : 1;
  s.sort = ['updated', 'created', 'title'].includes(s.sort) ? s.sort : 'updated';
  if (s.window && typeof s.window === 'object') {
    const w = s.window;
    const ok = (['width', 'height'] as const).every((k) => Number.isFinite(w[k]) && w[k] > 100) && (['x', 'y'] as const).every((k) => Number.isFinite(w[k]));
    s.window = ok ? { x: Math.round(w.x), y: Math.round(w.y), width: Math.round(w.width), height: Math.round(w.height) } : null;
  } else s.window = null;
  return s;
}

const STICKY_COLORS = ['peach', 'cream', 'leaf', 'sky', 'rose', 'ink'];

function sanitizeSticky(raw: unknown): Sticky | null {
  if (!isObjectLike(raw)) return null;
  const num = <D,>(v: unknown, d: D): number | D => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : d);
  return {
    x: num(raw.x, null), y: num(raw.y, null),
    w: Math.max(180, Math.min(1600, num(raw.w, 280))), h: Math.max(140, Math.min(1600, num(raw.h, 260))),
    color: typeof raw.color === 'string' && STICKY_COLORS.includes(raw.color) ? raw.color : 'peach',
    onTop: raw.onTop !== false,
  };
}

function sanitizeLive(raw: unknown): Live | null {
  if (!isObjectLike(raw) || (raw.role !== 'host' && raw.role !== 'guest') || typeof raw.url !== 'string') return null;
  return { role: raw.role, url: raw.url, token: typeof raw.token === 'string' ? raw.token : undefined, port: isFiniteNumber(raw.port) ? raw.port : undefined, pending: raw.pending ? true : undefined };
}

function sanitizeNote(raw: unknown, now: number): Note | null {
  if (!isObjectLike(raw)) return null;
  return noteFrom(raw, now);
}

function noteFrom(raw: Record<string, unknown>, now: number): Note {
  const createdAt = isFiniteNumber(raw.createdAt) ? raw.createdAt : now;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' && !L.sanitizeLock(raw.lock) ? raw.body : '',
    tags: H.parseTags(raw.tags || []),
    folderId: typeof raw.folderId === 'string' && raw.folderId ? raw.folderId : null,
    filePath: typeof raw.filePath === 'string' && raw.filePath ? raw.filePath : null,
    fileKind: isFileKind(raw.fileKind) ? raw.fileKind : null,
    fileMtime: isFiniteNumber(raw.fileMtime) ? raw.fileMtime : null,
    vaultId: typeof raw.vaultId === 'string' && raw.vaultId ? raw.vaultId : null,
    trashedFrom: typeof raw.trashedFrom === 'string' && raw.trashedFrom ? raw.trashedFrom : undefined,
    sticky: sanitizeSticky(raw.sticky),
    live: sanitizeLive(raw.live),
    lock: L.sanitizeLock(raw.lock),
    remindAt: isFiniteNumber(raw.remindAt) ? Math.round(raw.remindAt) : null,
    remindedAt: isFiniteNumber(raw.remindedAt) ? Math.round(raw.remindedAt) : null,
    pinned: !!raw.pinned,
    keepOutOfHistory: raw.keepOutOfHistory === true,
    texOptions: texOptionsFrom(raw.texOptions),
    createdAt,
    updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : createdAt,
    trashedAt: isFiniteNumber(raw.trashedAt) ? raw.trashedAt : null,
  };
}

function isFileNote(note: Note | null): note is FileNote {
  return !!(note && note.filePath);
}

function tagsInFile(note: Note): note is FileNote {
  return !note.lock && FM.fileKeepsTags(note);
}

function fileOwnedFields(note: Note): (keyof Note)[] {
  if (!note.filePath) return [];
  const fields: (keyof Note)[] = ['body', 'fileMtime', 'fileKind', 'lock'];
  if (tagsInFile(note)) fields.push('tags');
  if (note.vaultId) fields.push('title', 'filePath', 'folderId', 'vaultId');
  return fields;
}

function syncFileTags(note: Note) {
  if (!tagsInFile(note)) return false;
  const tags = FM.noteTags(note.body);
  if (tags.join(',') === note.tags.join(',')) return false;
  note.tags = tags;
  return true;
}

function withTags(body: string, tags: readonly string[]) {
  return FM.setNoteTags(body, H.parseTags(FM.noteTags(body).concat(tags)));
}

class Store {
  dir: string;
  file: string;
  journalFile: string;
  backupDir: string;
  now: () => number;
  notes: Note[];
  plain: Map<string, string>;
  recycling: Set<string>;
  keys: Map<string, Buffer>;
  pathKeys: WeakMap<Note, { filePath: string; key: string }>;
  folders: Folder[];
  vaults: Vault[];
  settings: Settings;
  lastBackupAt: number | null;
  lastCompactedAt: number;
  loadError: Error | null;
  onFileText: ((id: string) => void) | null;
  onContentChange: (() => void) | null;
  onIndexChange: ((update: IndexUpdate) => void) | null;
  saveBlocked: boolean | undefined;
  recoveredFromBackup: boolean | undefined;
  damage: keyof typeof SAVE_PAUSED | null;
  staleJournal: boolean;
  journalKeptAs: string | null;
  journalId: string | null;
  journalReady: boolean;
  journalTorn: boolean;
  journalBytes: number;
  journalRecords: number;
  baseBytes: number;
  revision: number;
  base: LibraryBase;
  touched: Set<string>;
  taken: { stamp: DiskStamp | null; edits: OutsideEdit[]; failedAt: number | null } | null;
  unreadable: DiskStamp | null;
  unannounced: OutsideEdit[];
  onOutsideEdit: ((edit: OutsideEdit) => void) | null;
  fileSteps: FileSteps | null;
  constructor(dir: string, opts?: { now?: () => number }) {
    opts = opts || {};
    this.dir = dir;
    this.file = path.join(dir, 'notes.json');
    this.journalFile = path.join(dir, 'notes.journal');
    this.backupDir = path.join(dir, 'backups');
    this.now = opts.now || Date.now;
    this.notes = [];
    this.plain = new Map();
    this.recycling = new Set();
    this.keys = new Map();
    this.pathKeys = new WeakMap();
    this.folders = [];
    this.vaults = [];
    this.settings = Object.assign({}, DEFAULT_SETTINGS);
    this.lastBackupAt = null;
    this.damage = null;
    this.staleJournal = false;
    this.journalKeptAs = null;
    this.lastCompactedAt = 0;
    this.loadError = null;
    this.onFileText = null;
    this.onContentChange = null;
    this.onIndexChange = null;
    this.journalId = null;
    this.journalReady = false;
    this.journalTorn = false;
    this.journalBytes = 0;
    this.journalRecords = 0;
    this.baseBytes = 0;
    this.revision = 0;
    this.base = libraryBase(null, null, this.now());
    this.touched = new Set();
    this.taken = null;
    this.unreadable = null;
    this.unannounced = [];
    this.onOutsideEdit = null;
    this.fileSteps = null;
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    let raw: unknown = null;
    this.saveBlocked = false;
    this.recoveredFromBackup = false;
    this.damage = null;
    this.staleJournal = false;
    this.journalKeptAs = null;
    this.loadError = null;
    this.journalId = null;
    this.journalReady = false;
    this.journalTorn = false;
    this.journalBytes = 0;
    this.journalRecords = 0;
    this.baseBytes = 0;
    this.lastCompactedAt = 0;
    this.touched = new Set();
    this.taken = null;
    this.unreadable = null;
    this.unannounced = [];
    const stampBeforeRead = stampOf(this.file);
    const base = readWithRetry(this.file);
    const stamp = base.bytes === null ? null : stampBeforeRead;
    if (base.error) {
      this.loadError = base.error;
      this.saveBlocked = true;
    } else if (base.bytes !== null) {
      const text = decodeUtf8(base.bytes);
      this.baseBytes = text === null ? 0 : text.length;
      const parsed = parseLibrary(text);
      if (parsed.library) {
        raw = parsed.library;
      } else {
        this.loadError = parsed.error;
        if (!this._keepCopy(this.file, DAMAGED_COPY_INFIX)) {
          this.damage = 'notKept';
          this.saveBlocked = true;
        }
        raw = this._loadNewestBackup();
        this.recoveredFromBackup = true;
      }
    }
    const onDisk = raw;
    if (!this.saveBlocked || this.recoveredFromBackup) raw = this._replayJournal(raw);
    const now = this.now();
    const doc: Record<string, unknown> = isObjectLike(raw) ? raw : {};
    const notes: unknown[] = Array.isArray(doc.notes) ? doc.notes : [];
    const folders: unknown[] = Array.isArray(doc.folders) ? doc.folders : [];
    const vaults: unknown[] = Array.isArray(doc.vaults) ? doc.vaults : [];
    this.notes = notes.map((n) => sanitizeNote(n, now)).filter(isPresent);
    this.folders = folders.map((f) => sanitizeFolder(f, now)).filter(isPresent);
    this.vaults = vaults.map((v) => sanitizeVault(v, now)).filter(isPresent);
    this.vaults.forEach((v, i) => { if (v.home && this.vaults.findIndex((x) => x.home) !== i) v.home = false; });
    this.settings = sanitizeSettings(doc.settings);
    this._repairLinks();
    this.base = libraryBase(stamp, onDisk, now);
    const version = isFiniteNumber(doc.schemaVersion) ? doc.schemaVersion : 1;
    const upgrade = raw !== null && !this.saveBlocked && version < SCHEMA_VERSION;
    if (upgrade && version < TAGS_IN_FILES_VERSION) this._moveVaultTagsIntoFiles();
    if (this.staleJournal && !this.saveBlocked) {
      this.journalKeptAs = this._keepCopy(this.journalFile, STALE_JOURNAL_INFIX);
      if (!this.journalKeptAs) {
        this.damage = 'journalNotKept';
        this.saveBlocked = true;
      }
    }
    if ((this.recoveredFromBackup || upgrade) && !this.saveBlocked) {
      try { this.save(); } catch (_) {
        if (this.recoveredFromBackup) {
          this.damage = 'notReplaced';
          this.saveBlocked = true;
        }
      }
    }
    return this;
  }

  _moveVaultTagsIntoFiles() {
    for (const n of this.notes) {
      if (!tagsInFile(n)) continue;
      let disk: { body: string; mtime: number };
      try { disk = F.readText(n.filePath); } catch (_) { continue; }
      const text = FM.setNoteTags(disk.body, H.parseTags(FM.noteTags(disk.body).concat(n.tags)));
      try { n.fileMtime = text === disk.body ? disk.mtime : F.writeTextInPlace(n.filePath, text); } catch (_) { continue; }
      n.body = text;
      n.tags = FM.noteTags(text);
    }
  }

  _repairLinks() {
    const vaultIds = new Set(this.vaults.map((v) => v.id));
    for (const f of this.folders) if (f.vaultId && !vaultIds.has(f.vaultId)) { f.vaultId = null; f.dirPath = null; }
    for (const n of this.notes) if (n.vaultId && !vaultIds.has(n.vaultId)) n.vaultId = null;
    this._repairFolderGraph();
    const ids = new Set(this.folders.map((f) => f.id));
    this.settings.expandedFolders = this.settings.expandedFolders.filter((id) => ids.has(id));
    this.settings.treeExpanded = this.settings.treeExpanded.filter((id) => ids.has(id));
  }

  _repairFolderGraph() {
    const seen = new Set();
    this.folders = this.folders.filter((f) => { if (seen.has(f.id)) return false; seen.add(f.id); return true; });
    const byId = new Map(this.folders.map((f) => [f.id, f]));
    for (const f of this.folders) {
      if (f.parentId === f.id || (f.parentId && !byId.has(f.parentId))) f.parentId = null;
    }
    for (const f of this.folders) {
      const trail = new Set([f.id]);
      let cur: Folder | undefined = f;
      while (cur && cur.parentId) {
        if (trail.has(cur.parentId)) { cur.parentId = null; break; }
        trail.add(cur.parentId);
        cur = byId.get(cur.parentId);
      }
    }
    for (const n of this.notes) if (n.folderId && !byId.has(n.folderId)) n.folderId = null;
  }

  _loadNewestBackup(): unknown {
    for (const f of this._backupsOldestFirst(this.now()).reverse()) {
      let bytes: Buffer;
      try { bytes = fs.readFileSync(path.join(this.backupDir, f)); } catch (_) { continue; }
      const doc = parseUtf8(bytes);
      if (isRecord(doc)) return doc;
    }
    return null;
  }

  _replayJournal(raw: unknown): unknown {
    const read = readWithRetry(this.journalFile);
    if (read.error) {
      if (this.recoveredFromBackup) this.damage ??= 'journalUnreadable';
      this.loadError = read.error;
      this.saveBlocked = true;
      return raw;
    }
    if (read.bytes === null) return raw;
    const journal = parseJournal(read.bytes);
    if (!journal.header || !journal.journalId || !isRecord(raw) || raw.journalId !== journal.journalId) {
      if (!journal.records.length) return raw;
      if (this.recoveredFromBackup) this.staleJournal = true;
      else if (!moveAside(this.journalFile, this.journalFile + STALE_JOURNAL_INFIX + this.now())) this.saveBlocked = true;
      if (!this.recoveredFromBackup || !isRecord(raw) || !journal.header || !isFiniteNumber(journal.header.baseMtime) || !isFiniteNumber(raw.savedAt) || journal.header.baseMtime <= raw.savedAt) return raw;
      this.journalRecords = journal.records.length;
      return replayJournal(raw, journal.records, true, this.touched);
    }
    const baseWasEdited = !baseMatches(this.file, journal.header);
    this.journalId = journal.journalId;
    this.journalReady = !baseWasEdited;
    this.journalBytes = read.bytes.length;
    this.journalRecords = journal.records.length;
    return replayJournal(raw, journal.records, baseWasEdited, this.touched);
  }

  serialize(journalId?: string | null) {
    return { schemaVersion: SCHEMA_VERSION, savedAt: this.now(), journalId: journalId === undefined ? this.journalId : journalId, settings: this.settings, vaults: this.vaults, folders: this.folders, notes: this.notes };
  }

  saveBlockedText() {
    if (!this.saveBlocked) return null;
    return SAVE_PAUSED[this.damage ?? 'unreadable'];
  }

  _keepCopy(file: string, infix: string) {
    return this._identicalCopy(file, infix) ?? copyAside(file, file + infix + this.now());
  }

  _identicalCopy(file: string, infix: string) {
    let original: Buffer;
    let names: string[];
    try {
      original = fs.readFileSync(file);
      names = fs.readdirSync(path.dirname(file));
    } catch (_) { return null; }
    const prefix = path.basename(file) + infix;
    const same = (copy: string) => {
      try { return fs.statSync(copy).size === original.length && fs.readFileSync(copy).equals(original); } catch (_) { return false; }
    };
    return names.filter((name) => name.startsWith(prefix)).map((name) => path.join(path.dirname(file), name)).find(same) ?? null;
  }

  _assertCanSave() {
    const text = this.saveBlockedText();
    if (text) throw Object.assign(new Error(text), { code: 'ESAVEBLOCKED' });
  }

  save(change?: Change) {
    this._assertCanSave();
    this.revision++;
    if (change) {
      this._touch(change);
      const budget = this.journalReady && this._journalIntact() && !this._compactionDue() ? Math.max(JOURNAL_MIN_BYTES, this.baseBytes * JOURNAL_SHARE_OF_BASE) - this.journalBytes : 0;
      const records = this._records(change, budget);
      if (records && !records.bytes) return this;
      if (records) {
        this._append(records.text, records.bytes);
        return this;
      }
    }
    this._keepOutsideEdit();
    this._compact();
    return this;
  }

  flush() {
    this.syncWithDisk();
    if (this.journalRecords > 0 || this.journalTorn) this.save();
    return this;
  }

  syncWithDisk(opts?: { unreadable?: 'wait' | 'set-aside' }): OutsideEdit | null {
    if (this.saveBlocked) return null;
    const edit = this._takeOutsideEdit(!!opts && opts.unreadable === 'set-aside');
    for (let next = this.unannounced.shift(); next; next = this.unannounced.shift()) if (this.onOutsideEdit) this.onOutsideEdit(next);
    return edit;
  }

  _takeOutsideEdit(setAsideUnreadable: boolean): OutsideEdit | null {
    const stamp = stampOf(this.file);
    if (sameStamp(stamp, this.base.stamp) && (!this.journalReady || this._journalIntact())) return null;
    if (stamp && sameStamp(stamp, this.unreadable) && !setAsideUnreadable) return { kind: 'unreadable' };
    const pending = this.taken && sameStamp(stamp, this.taken.stamp) ? this.taken : null;
    if (pending && pending.failedAt !== null && this.now() - pending.failedAt < OUTSIDE_WRITE_RETRY_MS) return null;
    const taken = pending || this._takeIn(stamp, setAsideUnreadable);
    if (!taken) return { kind: 'unreadable' };
    try { this._compact(); } catch (err) { taken.failedAt = this.now(); throw err; }
    return taken.edits[taken.edits.length - 1];
  }

  _takeIn(stamp: DiskStamp | null, setAsideUnreadable: boolean) {
    const edit: OutsideEdit = stamp && !sameStamp(stamp, this.base.stamp) ? this._readOutsideEdit(setAsideUnreadable) : { kind: 'restored' };
    if (edit.kind === 'unreadable') { this.unreadable = stamp; return null; }
    this.taken = { stamp, edits: (this.taken ? this.taken.edits : []).concat(edit), failedAt: null };
    return this.taken;
  }

  _readOutsideEdit(setAsideUnreadable: boolean): OutsideEdit {
    const read = readWithRetry(this.file);
    if (read.bytes === null && !read.error) return { kind: 'restored' };
    const doc = read.bytes === null ? null : parseUtf8(read.bytes);
    if (!isRecord(doc)) return setAsideUnreadable ? { kind: 'set-aside', file: this._setAside() } : { kind: 'unreadable' };
    if (this.base.journalId === null || doc.journalId !== this.base.journalId) return { kind: 'set-aside', file: this._setAside() };
    return this._mergeOutside(doc);
  }

  _mergeOutside(doc: Record<string, unknown>): OutsideEdit {
    this.revision++;
    const settingsBefore = structuredClone(this.settings);
    const notes = Array.isArray(doc.notes) ? this._mergeNotes(doc.notes) : { changed: [], dropped: [], refresh: [], sealed: false };
    const folders = Array.isArray(doc.folders) && this._mergeFolders(doc.folders);
    const settings = isRecord(doc.settings) ? this._mergeSettings(doc.settings) : [];
    this._repairLinks();
    if (notes.changed.length || notes.dropped.length) {
      this._contentChanged();
      this._indexChanged({ notes: notes.changed, dropped: notes.dropped, purge: notes.sealed });
    }
    return { kind: 'merged', notes: notes.changed, dropped: notes.dropped, refresh: notes.refresh, settings, settingsBefore, folders };
  }

  _mergeNotes(rows: unknown[]) {
    const now = this.now();
    const theirs = new Map<string, Note>();
    for (const raw of rows) { const n = sanitizeNote(raw, now); if (n && !theirs.has(n.id)) theirs.set(n.id, n); }
    const keepsOurs = (n: Note) => this.touched.has(n.id) || this.recycling.has(n.id);
    const dropped = this.notes.filter((n) => !theirs.has(n.id) && !keepsOurs(n) && !this._fileBringsBack(n)).map((n) => n.id);
    if (dropped.length) this._backup((target) => fs.writeFileSync(target, JSON.stringify(this.serialize(), null, 2)));
    const going = new Set(dropped);
    const changed: Note[] = [];
    const refresh: string[] = [];
    const kept: Note[] = [];
    let sealed = false;
    for (const n of this.notes) {
      if (going.has(n.id)) { this.relock(n.id); continue; }
      kept.push(n);
      const t = theirs.get(n.id);
      if (!t || keepsOurs(n)) continue;
      const lockBefore = n.lock;
      const taken = this._takeOutsideRow(n, t);
      if (taken === 'same') continue;
      changed.push(n);
      if (taken === 'relinked' && n.filePath) refresh.push(n.id);
      if (n.lock && !sameValue(lockBefore, n.lock)) sealed = true;
    }
    const known = new Set(this.notes.map((n) => n.id));
    const added = Array.from(theirs.values()).filter((t) => !known.has(t.id) && !this.touched.has(t.id));
    for (const t of added) if (t.filePath) { t.fileMtime = null; refresh.push(t.id); }
    this.notes = added.concat(kept);
    return { changed: added.concat(changed), dropped, refresh, sealed };
  }

  _fileBringsBack(note: Note) {
    return !!note.vaultId && isFileNote(note) && fs.existsSync(note.filePath);
  }

  _takeOutsideRow(note: Note, theirs: Note): RowTaken {
    const relinked = !note.vaultId && theirs.filePath !== note.filePath;
    const next: Note = Object.assign({}, theirs);
    if (relinked) next.fileMtime = null;
    else for (const k of fileOwnedFields(note)) Object.assign(next, { [k]: note[k] });
    if (sameFields(next, note)) return 'same';
    if (!sameValue(next.lock, note.lock)) this.relock(note.id);
    restoreFields(note, next);
    return relinked ? 'relinked' : 'changed';
  }

  _mergeFolders(rows: unknown[]) {
    const now = this.now();
    const theirs = new Map<string, Folder>();
    for (const raw of rows) { const f = sanitizeFolder(raw, now); if (f && !theirs.has(f.id)) theirs.set(f.id, f); }
    const base = new Map(this.base.folders.map((f) => [f.id, f]));
    const editedOutside = (id: string) => !sameValue(base.get(id) || null, theirs.get(id) || null);
    const editedHere = (f: Folder) => !sameValue(base.get(f.id) || null, f);
    const ours = new Set(this.folders.map((f) => f.id));
    let changed = false;
    const kept: Folder[] = [];
    for (const f of this.folders) {
      const t = theirs.get(f.id);
      if (f.vaultId || (t && t.vaultId) || !editedOutside(f.id) || editedHere(f)) { kept.push(f); continue; }
      changed = true;
      if (t) { restoreFields(f, t); kept.push(f); }
    }
    for (const t of theirs.values()) if (!ours.has(t.id) && !base.has(t.id) && !t.vaultId) { kept.push(t); changed = true; }
    this.folders = kept;
    return changed;
  }

  _mergeSettings(raw: Record<string, unknown>) {
    const theirs = sanitizeSettings(Object.assign({}, this.base.settings, raw));
    const base = this.base.settings;
    const taken: (keyof Settings)[] = [];
    const patch: SettingsPatch = {};
    for (const key of Object.keys(raw)) {
      if (!isSettingKey(key) || sameValue(theirs[key], base[key]) || !sameValue(this.settings[key], base[key])) continue;
      Object.assign(patch, { [key]: theirs[key] });
      taken.push(key);
    }
    if (taken.length) this.settings = sanitizeSettings(Object.assign({}, this.settings, patch));
    return taken;
  }

  _setAside() {
    return this._keepAside(this.file, OUTSIDE_COPY_INFIX);
  }

  _keepAside(file: string, infix: string) {
    let at = this.now();
    while (fs.existsSync(file + infix + at)) at++;
    const target = file + infix + at;
    fs.copyFileSync(file, target);
    return target;
  }

  _keepOutsideEdit() {
    const stamp = stampOf(this.file);
    if (!stamp || sameStamp(stamp, this.base.stamp) || (this.taken && sameStamp(stamp, this.taken.stamp))) return;
    this.unannounced.push({ kind: 'set-aside', file: this._setAside() });
  }

  _keepGrownJournal() {
    const stamp = stampOf(this.journalFile);
    if (this.journalId !== null && stamp && stamp.size > 0 && stamp.size !== this.journalBytes) this._keepAside(this.journalFile, STALE_JOURNAL_INFIX);
  }

  _journalIntact() {
    const stamp = stampOf(this.journalFile);
    return !!stamp && stamp.size === this.journalBytes;
  }

  _touch(change: Change) {
    for (const n of change.notes || []) this.touched.add(n.id);
    for (const id of change.dropped || []) this.touched.add(id);
  }

  _compactionDue() {
    if (!fs.existsSync(this.file) || !fs.existsSync(this.journalFile)) return true;
    const since = this.now() - this.lastCompactedAt;
    return since < 0 || since >= BACKUP_MIN_INTERVAL_MS;
  }

  _compact() {
    fs.mkdirSync(this.dir, { recursive: true });
    this._keepGrownJournal();
    const journalId = crypto.randomUUID();
    const text = JSON.stringify(this.serialize(journalId), null, 2);
    writeFileAtomic(this.file, text);
    const stamp = stampOf(this.file);
    this.base = { stamp, journalId, settings: structuredClone(this.settings), folders: structuredClone(this.folders) };
    this.touched = new Set();
    this.unreadable = null;
    if (this.taken) { this.unannounced.push(...this.taken.edits); this.taken = null; }
    this.journalId = journalId;
    this.baseBytes = text.length;
    this.lastCompactedAt = this.now();
    this._maybeBackup();
    this.journalRecords = 0;
    this.journalTorn = false;
    this.journalReady = stamp !== null && this._startJournal(journalId, stamp);
    this._removeSetAsideCopies(SET_ASIDE_KEPT);
  }

  _startJournal(journalId: string, base: DiskStamp) {
    const header = JSON.stringify({ journalId, baseSize: base.size, baseMtime: base.mtimeMs });
    try { writeFileAtomic(this.journalFile, header); } catch (_) { return false; }
    this.journalBytes = Buffer.byteLength(header);
    return true;
  }

  _removeSetAsideCopies(keep: number) {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch (_) { return; }
    const now = this.now();
    for (const prefix of [path.basename(this.journalFile) + STALE_JOURNAL_INFIX, path.basename(this.file) + OUTSIDE_COPY_INFIX]) {
      const copies = names.filter((f) => f.startsWith(prefix) && path.join(this.dir, f) !== this.journalKeptAs).flatMap((name) => {
        const at = setAsideTime(name.slice(prefix.length));
        return at === null ? [] : [{ name, at }];
      }).sort((a, b) => b.at - a.at);
      copies.forEach((c, i) => {
        if (i < keep && now - c.at <= SET_ASIDE_MAX_AGE_MS) return;
        try { fs.unlinkSync(path.join(this.dir, c.name)); } catch (_) {  }
      });
    }
  }

  _append(records: string, bytes: number) {
    const before = this.journalBytes;
    try { appendOnce(this.journalFile, records); } catch (err) {
      try { fs.truncateSync(this.journalFile, before); } catch (_) {
        this.journalReady = false;
        this.journalTorn = true;
        this.journalBytes = stampOf(this.journalFile)?.size ?? before;
      }
      throw err;
    }
    this.journalBytes = before + bytes;
    this.journalRecords++;
  }

  _foldTornRecord() {
    if (!this.journalTorn) return;
    try { this.save(); } catch (_) {  }
  }

  _records(change: Change, budget: number): { text: string; bytes: number } | null {
    const touched = Array.from(new Set(change.notes || []));
    const index = touched.length > 1 ? new Map(this.notes.map((n, i) => [n, i])) : null;
    const placed = touched.map((n) => ({ n, at: index ? (index.get(n) ?? -1) : this.notes.indexOf(n) }));
    const records: unknown[] = placed.filter((p) => p.at === -1).map((p) => ({ drop: p.n.id }));
    for (const p of placed.filter((x) => x.at !== -1).sort((a, b) => b.at - a.at)) records.push({ note: p.n });
    for (const id of change.dropped || []) records.push({ drop: id });
    if (change.folders) records.push({ folders: this.folders });
    if (change.vaults) records.push({ vaults: this.vaults });
    if (change.settings) records.push({ settings: this.settings });
    if (!records.length) return { text: '', bytes: 0 };
    const parts: string[] = [];
    let bytes = 0;
    for (const r of records) {
      const part = JSON.stringify(r);
      bytes += Buffer.byteLength(part) + 1;
      if (bytes > budget) return null;
      parts.push(part);
    }
    const text = '\n{"change":[' + parts.join(',') + ']}';
    return { text, bytes: Buffer.byteLength(text) };
  }

  _maybeBackup() {
    const now = this.now();
    if (this.lastBackupAt === null || this.lastBackupAt > now) this.lastBackupAt = this._newestBackupAt(now);
    if (!fs.existsSync(this.file) || now - this.lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
    this._backup((target) => fs.copyFileSync(this.file, target));
  }

  _backupNames() {
    try { return fs.readdirSync(this.backupDir).filter((f) => f.endsWith('.json')); } catch (_) { return []; }
  }

  _newestBackupAt(now: number) {
    return this._backupNames().reduce((newest, name) => {
      const at = backupStamp(name);
      return at !== null && at <= now && at > newest ? at : newest;
    }, Number.NEGATIVE_INFINITY);
  }

  _backupsOldestFirst(now: number) {
    const rank = (name: string) => { const at = backupStamp(name); return { past: at !== null && at <= now ? 1 : 0, at: at ?? Number.NEGATIVE_INFINITY }; };
    return this._backupNames().map((name) => ({ name, ...rank(name) })).sort((a, b) => a.past - b.past || a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((b) => b.name);
  }

  _backup(write: (target: string) => void) {
    const now = this.now();
    const written = 'notes-' + H.fileStamp(now) + '.json';
    const target = path.join(this.backupDir, written);
    try {
      fs.mkdirSync(this.backupDir, { recursive: true });
      write(target);
    } catch (_) {
      removeIfPresent(target);
      return;
    }
    this.lastBackupAt = now;
    this._pruneBackups(written, now);
  }

  _pruneBackups(written: string, now: number) {
    const others = this._backupsOldestFirst(now).filter((f) => f !== written);
    let excess = others.length + 1 - MAX_BACKUPS;
    for (const name of others) {
      if (excess <= 0) break;
      if (removeIfPresent(path.join(this.backupDir, name))) excess--;
    }
  }

  list(opts?: ListOpts, candidates?: ReadonlySet<string> | null) {
    opts = opts || {};
    const trashed = !!opts.trashed;
    let out = this.notes.filter((n) => !!n.trashedAt === trashed);
    if (opts.pinned) out = out.filter((n) => n.pinned);
    if (opts.tag) out = out.filter((n) => n.tags.includes(String(opts.tag).toLowerCase()));
    if (opts.folderId !== undefined) {
      const fid = opts.folderId || null;
      if (opts.recursive && fid) {
        const inside = this.descendantIds(fid);
        inside.add(fid);
        out = out.filter((n) => n.folderId && inside.has(n.folderId));
      } else {
        out = out.filter((n) => (n.folderId || null) === fid);
      }
    }
    if (opts.reminders) out = out.filter((n) => n.remindAt);
    if (opts.query) out = out.filter((n) => (!candidates || candidates.has(n.id)) && H.matchesQuery(n, opts.query));
    if (opts.reminders) return out.slice().sort((a, b) => (a.remindAt || 0) - (b.remindAt || 0));
    if (opts.folderId && !opts.recursive && !opts.query && !trashed) {
      const f = this.getFolder(opts.folderId);
      if (f && f.book) return this._orderPages(f, out);
    }
    return H.sortNotes(out, opts.sort || this.settings.sort);
  }

  rows(opts?: ListOpts, candidates?: ReadonlySet<string> | null) {
    const query = opts && opts.query;
    return this.list(opts, candidates).map((n) => this._row(n, query));
  }

  page(opts: ListOpts | undefined, candidates: ReadonlySet<string> | null, also: readonly string[], size: number): RowPage {
    const query = opts && opts.query;
    const listed = this.list(opts, candidates);
    const first = listed.slice(0, size);
    const shown = new Set(first.map((n) => n.id));
    return { ids: listed.map((n) => n.id), rows: first.map((n) => this._row(n, query, true)).concat(this.rowsFor(also.filter((id) => !shown.has(id)), query)) };
  }

  rowsFor(ids: readonly string[], query?: string) {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const found = new Map<string, Note>();
    for (const n of this.notes) if (wanted.has(n.id)) found.set(n.id, n);
    return ids.flatMap((id) => { const n = found.get(id); return n ? [this._row(n, query, true)] : []; });
  }

  _row(n: Note, query?: string, forCards?: boolean) {
    return H.listRow(this._rowView(n), query, this.isHome(n.vaultId), forCards);
  }

  _rowView(n: Note) {
    return n.lock ? this.publicNote(n) : n;
  }

  searchIds(query: string, candidates?: ReadonlySet<string> | null) {
    return this.notes.filter((n) => !n.trashedAt && (!candidates || candidates.has(n.id)) && H.matchesQuery(n, query)).map((n) => n.id);
  }

  get(id: string) {
    return this.notes.find((n) => n.id === id) || null;
  }

  create(data?: NoteInput): Note {
    data = data || {};
    if (!data.filePath && this.homeVault()) {
      const folder = data.folderId ? this.getFolder(data.folderId) : null;
      if (folder && folder.vaultId && !this.isHome(folder.vaultId) && !data.lock) return this.createVaultNote(folder.id, data);
      if (!folder || this.isHome(folder.vaultId)) return this._createHomeNote(data, folder);
    }
    const now = this.now();
    const note = noteFrom(Object.assign({}, data, { id: crypto.randomUUID(), createdAt: now, updatedAt: now, trashedAt: null }), now);
    if (note.folderId && !this.getFolder(note.folderId)) note.folderId = null;
    return this._change({ notes: [note] }, () => { this.notes.unshift(note); return note; });
  }

  update(id: string, patch?: NoteUpdate) {
    const note = this.get(id);
    if (!note) return null;
    if (this.recycling.has(id)) throw Object.assign(new Error('This note is moving to the ' + BIN_NAME + '.'), { code: 'EBUSY' });
    patch = patch || {};
    const before = Object.assign({}, note, { tags: note.tags.slice() });
    let changed = false;
    let plainBefore: string | undefined;
    if (note.lock && typeof patch.body === 'string') {
      if (!this.plain.has(id) && patch.body !== '') throw Object.assign(new Error('This note is locked. Unlock it first.'), { code: 'ELOCKED' });
      if (this.plain.has(id) && patch.body !== this.plain.get(id)) {
        plainBefore = this.plain.get(id);
        note.lock = L.encrypt(patch.body, this._keyOf(id), note.lock.salt);
        this.plain.set(id, patch.body);
        changed = true;
      }
      patch = Object.assign({}, patch); delete patch.body;
    }
    const homeFile = isFileNote(note) && note.fileKind === 'text' && this.isHome(note.vaultId);
    if (patch.folderId !== undefined && note.vaultId && note.filePath && !patch.folderId && (note.folderId || null) !== null && !homeFile) throw Object.assign(new Error('A vault note can only move within its vault.'), { code: 'EVAULT' });
    if (patch.folderId && note.filePath && !note.vaultId) {
      const t = this.getFolder(patch.folderId);
      if (t && t.vaultId && !this.isHome(t.vaultId)) throw Object.assign(new Error('A linked file cannot be moved into a vault; copy its text into a new note there instead.'), { code: 'EVAULT' });
    }
    if (tagsInFile(note) && patch.tags !== undefined) {
      const wanted = H.parseTags(patch.tags);
      const next = Object.assign({}, patch);
      delete next.tags;
      if (wanted.join(',') !== note.tags.join(',')) next.body = FM.setNoteTags(typeof patch.body === 'string' ? patch.body : note.body, wanted);
      patch = next;
    }
    return this._withFiles((files) => {
      let linkedWritten = false;
      try {
        if (typeof patch.body === 'string' && patch.body !== note.body && note.filePath) {
          if (note.fileKind !== 'text') throw Object.assign(new Error('This file type is read-only here.'), { code: 'EREADONLY' });
          if (!patch.force && note.fileMtime !== null) {
            const diskM = F.mtimeOf(note.filePath);
            if (diskM !== null && diskM !== note.fileMtime) {
              let onDisk = null;
              try { onDisk = F.readText(note.filePath).body; } catch (_) {  }
              if (onDisk !== note.body && onDisk !== patch.body) throw Object.assign(new Error('This file changed on disk since it was opened.'), { code: 'ECONFLICT' });
            }
          }
          if (note.vaultId) note.fileMtime = files.writeText(note.filePath, patch.body);
          else { note.fileMtime = F.writeTextInPlace(note.filePath, patch.body); linkedWritten = true; }
        }
        if (typeof patch.title === 'string' && patch.title !== note.title && !homeFile) {
          if (note.vaultId && isFileNote(note) && note.fileKind === 'text') note.title = this._renameVaultFile(files, note, patch.title);
          else note.title = patch.title;
          changed = true;
        }
        if (typeof patch.body === 'string' && patch.body !== note.body) { note.body = patch.body; changed = true; }
        if (syncFileTags(note)) changed = true;
        if (homeFile && isFileNote(note)) {
          const title = this._homeRename(files, note, typeof patch.title === 'string' ? patch.title : note.title, note.lock ? null : note.body);
          if (title !== note.title) { note.title = title; changed = true; }
        }
        if (patch.folderId !== undefined && note.vaultId && isFileNote(note)) {
          const fid = patch.folderId || null;
          if (fid !== (note.folderId || null)) {
            if (!fid && !homeFile) throw Object.assign(new Error('A vault note can only move within its vault.'), { code: 'EVAULT' });
            note.filePath = this._moveVaultFile(files, note, fid);
            note.folderId = fid; changed = true;
          }
          delete patch.folderId;
        } else if (patch.folderId && !note.filePath) {
          const target = this.getFolder(patch.folderId);
          if (target && target.vaultId && target.dirPath) {
            this._adopt(files, note, target);
            changed = true;
            delete patch.folderId;
          }
        }
        if (patch.tags !== undefined && !tagsInFile(note)) {
          const tags = H.parseTags(patch.tags);
          if (tags.join(',') !== note.tags.join(',')) { note.tags = tags; changed = true; }
        }
        if (typeof patch.pinned === 'boolean' && patch.pinned !== note.pinned) { note.pinned = patch.pinned; changed = true; }
        if (patch.remindAt !== undefined) {
          const at = isFiniteNumber(patch.remindAt) ? Math.round(patch.remindAt) : null;
          if (at !== note.remindAt) { note.remindAt = at; note.remindedAt = null; changed = true; }
        }
        if (patch.folderId !== undefined) {
          const fid = patch.folderId && this.getFolder(patch.folderId) ? patch.folderId : null;
          if (fid !== (note.folderId || null)) { note.folderId = fid; changed = true; }
        }
        if (changed && note.lock && isFileNote(note) && isLockPath(note.filePath)) note.fileMtime = files.replaceFile(note.filePath, lockFileText(note.lock, note.tags));
        if (!changed && note.filePath === before.filePath) return note;
        note.updatedAt = this.now();
        this.save({ notes: [note] });
      } catch (err) {
        if (this._undoFiles()) {
          Object.assign(note, before, linkedWritten ? { body: note.body, tags: note.tags, fileMtime: note.fileMtime } : {});
          if (plainBefore !== undefined) this.plain.set(id, plainBefore);
          this._foldTornRecord();
        }
        throw err;
      }
      this._contentChanged();
      this._indexChanged({ notes: [note], dropped: [] });
      return note;
    });
  }

  publicNote(n: Note | PublicNote): PublicNote;
  publicNote(n: Note | PublicNote | null): PublicNote | null;
  publicNote(n: Note | PublicNote | null): PublicNote | null {
    if (!n) return n;
    if (isPublicView(n)) return n;
    const { lock, ...rest } = n;
    const unlocked = !!lock && this.plain.has(n.id);
    return Object.assign(rest, { locked: !!lock, unlocked, home: this.isHome(n.vaultId) }, lock ? { body: unlocked ? this.plain.get(n.id) ?? '' : '' } : {});
  }

  lockNote(id: string, password: string) {
    const note = this.get(id);
    if (!note) return null;
    const homeText = isFileNote(note) && note.fileKind === 'text' && this.isHome(note.vaultId) && FM.isMarkdownPath(note.filePath);
    if ((note.filePath || note.vaultId) && !homeText) throw Object.assign(new Error('A file-backed note cannot be locked: the file itself would stay readable.'), { code: 'EFILE' });
    if (!password || !String(password).length) throw Object.assign(new Error('Enter a password.'), { code: 'EPASS' });
    if (note.lock) throw Object.assign(new Error('This note is already locked.'), { code: 'ELOCKED' });
    const body = note.body;
    const { blob, key } = L.lock(body, password);
    const plainPath = homeText ? note.filePath : null;
    this._withFiles((files) => {
      const sealedPath = plainPath ? this._homeFile(files, path.dirname(plainPath), note.title, '', '.' + LOCK_EXT, lockFileText(blob, note.tags)) : null;
      if (plainPath) files.removeAfterCommit(plainPath);
      this._commit(() => {
        note.lock = blob; note.body = ''; note.sticky = null; note.updatedAt = this.now();
        if (sealedPath) { note.filePath = sealedPath; note.fileMtime = F.mtimeOf(sealedPath); }
        return note;
      }, undefined, { notes: [note], dropped: [], purge: true });
    });
    this._removeSetAsideCopies(0);
    this.plain.set(id, body);
    this.keys.set(id, key);
    return this.publicNote(note);
  }

  unlockNote(id: string, password: string) {
    const note = this.get(id);
    if (!note) return null;
    if (!note.lock) return this.publicNote(note);
    const r = L.unlock(note.lock, password);
    if (!r) throw Object.assign(new Error('Wrong password.'), { code: 'EPASS' });
    this.plain.set(id, r.body);
    this.keys.set(id, r.key);
    return this.publicNote(note);
  }

  relock(id: string) {
    const was = this.plain.has(id);
    this.plain.delete(id);
    this.keys.delete(id);
    return was;
  }

  relockAll() {
    const ids = Array.from(this.plain.keys());
    this.plain.clear();
    this.keys.clear();
    return ids;
  }

  removeLock(id: string, password: string) {
    const note = this.get(id);
    if (!note || !note.lock) return this.publicNote(note);
    const r = L.unlock(note.lock, password);
    if (!r) throw Object.assign(new Error('Wrong password.'), { code: 'EPASS' });
    const sealedPath = isFileNote(note) && isLockPath(note.filePath) ? note.filePath : null;
    const text = sealedPath ? FM.setNoteTags(r.body, note.tags) : r.body;
    this._withFiles((files) => {
      const plainPath = sealedPath ? this._homeFile(files, path.dirname(sealedPath), note.title, r.body, '.md', text) : null;
      if (sealedPath) files.removeAfterCommit(sealedPath);
      this._commit(() => {
        note.lock = null; note.body = text; note.updatedAt = this.now();
        if (plainPath) { note.filePath = plainPath; note.fileMtime = F.mtimeOf(plainPath); syncFileTags(note); }
        return note;
      }, undefined, { notes: [note], dropped: [] });
    });
    this.relock(id);
    return this.publicNote(note);
  }

  markReminded(id: string, at: number) {
    const note = this.get(id);
    if (!note) return null;
    return this._change({ notes: [note] }, () => { note.remindedAt = at; return note; });
  }

  setSticky(id: string, sticky: Partial<Sticky> | null) {
    const note = this.get(id);
    if (!note) return null;
    const next = sticky ? sanitizeSticky(Object.assign({}, note.sticky || {}, sticky)) : null;
    if (JSON.stringify(next) === JSON.stringify(note.sticky || null)) return note;
    return this._change({ notes: [note] }, () => { note.sticky = next; return note; });
  }

  _orderPages(folder: Folder, notes: Note[]) {
    const rank = new Map<string, number>((folder.pageOrder || []).map((id, i) => [id, i]));
    return notes.slice().sort((a, b) => {
      const ra = rank.get(a.id) ?? Infinity, rb = rank.get(b.id) ?? Infinity;
      if (ra !== rb) return ra - rb;
      return (a.createdAt - b.createdAt) || a.id.localeCompare(b.id);
    });
  }

  bookPages(folderId: string) {
    const f = this.getFolder(folderId);
    if (!f) return [];
    return this._orderPages(f, this.notes.filter((n) => !n.trashedAt && n.folderId === folderId));
  }

  setBook(folderId: string, on: boolean) {
    const f = this.getFolder(folderId);
    if (!f) return null;
    if (!!f.book === !!on) return f;
    return this._change({ folders: true }, () => {
      f.book = !!on;
      if (f.book && !(f.pageOrder || []).length) f.pageOrder = this.bookPages(folderId).map((n) => n.id);
      return f;
    });
  }

  reorderPages(folderId: string, ids: string[]) {
    const f = this.getFolder(folderId);
    if (!f || !f.book) return null;
    const pages = this.bookPages(folderId).map((n) => n.id);
    const wanted = (Array.isArray(ids) ? ids : []).filter((id, i, a) => pages.includes(id) && a.indexOf(id) === i);
    const next = wanted.concat(pages.filter((id) => !wanted.includes(id)));
    const old = f.pageOrder || [];
    old.forEach((id, i) => {
      if (next.includes(id)) return;
      const n = this.get(id);
      if (!n || !n.trashedAt || n.folderId !== folderId) return;
      let at = 0;
      for (let j = i - 1; j >= 0; j--) { const k = next.indexOf(old[j]); if (k !== -1) { at = k + 1; break; } }
      next.splice(at, 0, id);
    });
    return this._change({ folders: true }, () => { f.pageOrder = next; return f; });
  }

  related(id: string, limit?: number, linking?: ReadonlySet<string> | null) {
    const note = this.get(id);
    if (!note) return null;
    const bodyOf = (n: Note) => (n.lock ? (this.plain.get(n.id) || '') : n.body);
    const view = (n: Note) => ({ id: n.id, title: H.deriveTitle(this.publicNote(n)) || 'Untitled', trashed: !!n.trashedAt, locked: !!n.lock });
    const linker = this._linkerFor(note);
    const linked = H.noteLinkIds(bodyOf(note)).filter((x) => x !== id);
    const outgoing: RelatedItem[] = linked.map((x) => {
      const t = this.get(x);
      return t ? view(t) : { id: x, title: 'Deleted note', missing: true };
    });
    if (linker) for (const t of linker.targets(note)) if (t.id !== id && !linked.includes(t.id.toLowerCase()) && !outgoing.some((o) => o.id === t.id)) outgoing.push(view(t));
    const needle = 'note://' + id.toLowerCase();
    const hints = linking ? null : nameHints(note);
    const linksHere = (n: Note, low: string) => low.includes(needle) || (!!linker && n.vaultId === note.vaultId && (!hints || hints.some((h) => low.includes(h))) && linker.linksTo(n, note));
    const incoming = this.notes.filter((n) => n.id !== id && !n.trashedAt && (!linking || linking.has(n.id) || this.plain.has(n.id)) && linksHere(n, bodyOf(n).toLowerCase())).map(view);
    const seen = new Set([id].concat(outgoing.map((x) => x.id), incoming.map((x) => x.id)));
    const tags = new Set(note.tags || []);
    const byTags = tags.size ? this.notes
      .filter((n) => !n.trashedAt && !seen.has(n.id) && (n.tags || []).some((t) => tags.has(t)))
      .map((n) => ({ n, shared: n.tags.filter((t) => tags.has(t)) }))
      .sort((a, b) => (b.shared.length - a.shared.length) || (b.n.updatedAt - a.n.updatedAt))
      .slice(0, limit || 5)
      .map(({ n, shared }) => Object.assign(view(n), { sharedTags: shared })) : [];
    return { outgoing, incoming, byTags };
  }

  _linkerFor(note: Note) {
    const vault = note.vaultId && note.filePath ? this.getVault(note.vaultId) : null;
    return vault ? new VaultLinker(vault, this.notes) : null;
  }

  resolveWikiLinks(id: string, names: readonly string[]) {
    const note = this.get(id);
    const linker = note ? this._linkerFor(note) : null;
    return names.map((name) => {
      const target = note && linker ? linker.resolveName(note, name) : null;
      return target ? target.id : null;
    });
  }

  wikiLinkFor(sourceId: string, targetId: string) {
    const source = this.get(sourceId);
    const target = this.get(targetId);
    const linker = source ? this._linkerFor(source) : null;
    return source && target && linker ? linker.linkText(source, target) : null;
  }

  setLive(id: string, live: Live | null) {
    const note = this.get(id);
    if (!note) return null;
    const next = sanitizeLive(live);
    if (JSON.stringify(next) === JSON.stringify(note.live || null)) return note;
    return this._change({ notes: [note] }, () => { note.live = next; return note; });
  }

  stickies() {
    return this.notes.filter((n) => n.sticky && !n.trashedAt);
  }

  togglePin(id: string) {
    const note = this.get(id);
    if (!note) return null;
    return this.update(id, { pinned: !note.pinned });
  }

  duplicate(id: string) {
    const note = this.get(id);
    if (!note) return null;
    if (note.lock) {
      const plain = this.plain.get(id);
      if (plain === undefined) throw Object.assign(new Error('This note is locked. Unlock it first.'), { code: 'ELOCKED' });
      const key = this._keyOf(id);
      const copy = this.create({ title: note.title + ' (copy)', body: '', tags: note.tags, folderId: note.folderId, pinned: false, keepOutOfHistory: note.keepOutOfHistory, lock: L.encrypt(plain, key, note.lock.salt) });
      this.plain.set(copy.id, plain);
      this.keys.set(copy.id, key);
      return this.publicNote(copy);
    }
    const folder = note.folderId ? this.getFolder(note.folderId) : null;
    const keepOutOfHistory = note.keepOutOfHistory;
    if (this.isHome(note.vaultId)) return this._createHomeNote({ title: H.deriveTitle(note) + ' (copy)', body: note.body, tags: note.tags, pinned: false, keepOutOfHistory }, folder);
    if (note.vaultId && folder && folder.vaultId && folder.dirPath) return this.createVaultNote(folder.id, { title: note.title + ' (copy)', body: note.body, tags: note.tags, keepOutOfHistory });
    return this.create({ title: (note.title || path.basename(note.filePath || '')) + ' (copy)', body: note.body, tags: note.tags, folderId: note.folderId, pinned: false, keepOutOfHistory });
  }

  splitIntoBook(id: string, opts?: { name?: string; keepOriginal?: boolean }) {
    opts = opts || {};
    const note = this.get(id);
    if (!note || note.trashedAt) throw new Error('Note not found');
    if (note.lock) throw new Error('This note is locked. Remove the lock to split it.');
    const homeText = isFileNote(note) && note.fileKind === 'text' && this.isHome(note.vaultId) && FM.isMarkdownPath(note.filePath);
    if (note.filePath && !homeText) throw new Error('This note is a file on disk; only notes kept in the app can be split.');
    const plan = H.splitAtHeadings(homeText ? FM.splitFrontMatter(note.body).body : note.body, H.deriveTitle(note));
    if (plan.pages.length < 2) throw new Error('This note needs at least two headings (lines starting with #) to split.');
    if (plan.pages.length > MAX_BOOK_PAGES) throw new Error('This note would make more than ' + MAX_BOOK_PAGES + ' pages, the most a book holds.');
    const now = this.now();
    const parent = note.folderId ? this.getFolder(note.folderId) : null;
    const parentId = parent && (!parent.vaultId || (homeText && this.isHome(parent.vaultId))) ? parent.id : null;
    const folder = folderFrom({ name: String(opts.name || '').trim() || plan.name, parentId, createdAt: now, book: true }, now);
    const pages = plan.pages.map((p) => noteFrom({ id: crypto.randomUUID(), title: p.title, body: p.body, tags: note.tags.slice(), folderId: folder.id, pinned: false, keepOutOfHistory: note.keepOutOfHistory, createdAt: now, updatedAt: now, trashedAt: null }, now));
    folder.pageOrder = pages.map((p) => p.id);
    const originalTrashed = !opts.keepOriginal;
    return this._withFiles((files) => {
      const trashed = homeText && isFileNote(note) ? this._writeBookFiles(files, note, folder, pages, parent, originalTrashed) : null;
      return this._change({ notes: pages.concat([note]), folders: true }, () => {
        this.folders.push(folder);
        this.notes.unshift(...pages);
        if (originalTrashed) {
          note.trashedAt = now; note.sticky = null;
          if (trashed) { note.trashedFrom = trashed.from; note.filePath = trashed.to; }
        }
        return { folder, pageIds: folder.pageOrder.slice(), originalTrashed };
      });
    });
  }

  _writeBookFiles(files: FileSteps, note: FileNote, folder: Folder, pages: Note[], parent: Folder | null, trashOriginal: boolean) {
    const parentDir = parent && parent.dirPath && this.isHome(parent.vaultId) ? parent.dirPath : this._homeDir(null);
    assertVaultDirName(folder.name);
    const dirName = uniqueName(parentDir, H.safeFilename(folder.name), '');
    const dir = path.join(parentDir, dirName);
    files.makeDir(dir);
    for (const p of pages) {
      const text = withTags(p.body, note.tags);
      const full = this._homeFile(files, dir, p.title, p.body, '.md', text);
      Object.assign(p, { body: text, filePath: full, fileKind: 'text', fileMtime: F.mtimeOf(full), vaultId: note.vaultId, title: p.title.trim() ? p.title : '' });
      syncFileTags(p);
    }
    let trashed: { from: string; to: string } | null = null;
    if (trashOriginal && note.vaultId) {
      const bin = this._vaultTrashDir(files, note.vaultId);
      const to = path.join(bin, uniqueName(bin, stem(path.basename(note.filePath)), path.extname(note.filePath) || '.md'));
      files.move(note.filePath, to);
      trashed = { from: note.filePath, to };
    }
    Object.assign(folder, { name: dirName, vaultId: note.vaultId, dirPath: dir });
    return trashed;
  }

  undoSplit(folderId: string, pageIds: string[], originalId: string | null) {
    const folder = typeof folderId === 'string' ? this.getFolder(folderId) : null;
    if (!folder || !folder.book || (folder.vaultId && !this.isHome(folder.vaultId))) throw new Error('That book is gone, so there is nothing to undo.');
    const ids = new Set(Array.isArray(pageIds) ? pageIds.filter((x) => typeof x === 'string') : []);
    const pages = this.notes.filter((n) => ids.has(n.id) && n.folderId === folder.id);
    if (pages.some((n) => n.lock || (n.filePath && !this.isHome(n.vaultId)))) throw new Error('A page of that book is locked or a file on disk, so the split cannot be undone.');
    if (pages.some((n) => n.updatedAt !== n.createdAt)) throw new Error('A page was edited after the split, and undoing would lose the edit. Delete the book yourself if you want it gone.');
    const orig = originalId != null ? this.get(originalId) : null;
    if (originalId != null && !orig) throw new Error('The original note was deleted, so the split cannot be undone.');
    const changedOnDisk = (n: Note) => {
      if (!n.filePath) return false;
      if (F.mtimeOf(n.filePath) === n.fileMtime) return false;
      try { return F.readText(n.filePath).body !== n.body; } catch (_) { return true; }
    };
    if (pages.some(changedOnDisk)) throw new Error('A page was edited outside Notes after the split, and undoing would lose the edit. Delete the book yourself if you want it gone.');
    const origInBin = !!orig && this._hasTrashedFile(orig);
    const result = this._change({ notes: orig && !origInBin ? [orig] : [], dropped: pages.map((n) => n.id), folders: true }, () => {
      this.notes = this.notes.filter((n) => !pages.includes(n));
      if (!this.notes.some((n) => n.folderId === folder.id) && !this.folders.some((f) => f.parentId === folder.id)) this.folders = this.folders.filter((f) => f !== folder);
      if (orig && orig.trashedAt && !origInBin) orig.trashedAt = null;
      return { restored: !!orig, removedIds: pages.map((n) => n.id) };
    });
    for (const p of pages) if (p.filePath) { const file = p.filePath; try { retryWhileBusy(() => fs.rmSync(file)); } catch (_) {  } }
    if (folder.dirPath && !this.folders.includes(folder)) { try { fs.rmdirSync(folder.dirPath); } catch (_) {  } }
    if (orig && origInBin) this.restore(orig.id);
    return result;
  }

  moveIntoHome(dir: string): MoveReport {
    this._assertCanSave();
    if (this.homeVault()) throw new Error('The notes are already in a notes folder.');
    this.flush();
    const now = this.now();
    const vault = sanitizeVault({ path: dir, name: 'Notes', home: true, autoSync: false, id: crypto.randomUUID(), createdAt: now }, now);
    if (!vault) throw new Error('The notes folder needs a path.');
    const overlap = this._overlappingVault(vault.path);
    if (overlap) throw Object.assign(new Error('The notes folder overlaps the vault "' + overlap.name + '".'), { code: 'EOVERLAP' });
    fs.mkdirSync(vault.path, { recursive: true });
    const marker = path.join(vault.path, MOVING_MARKER);
    clearUnfinishedMove(vault.path, marker);

    const plainFolders: Folder[] = [];
    const addChildren = (parentId: string | null) => {
      for (const f of this.folders) if (!f.vaultId && (f.parentId || null) === parentId && !plainFolders.includes(f)) { plainFolders.push(f); addChildren(f.id); }
    };
    addChildren(null);
    const notes = this.notes.filter((n) => !n.filePath && !n.vaultId);
    const taken = new Set<string>();
    const claim = (parent: string, base: string, ext: string) => {
      for (let i = 1; ; i++) {
        const full = path.join(parent, (i === 1 ? base : base + ' ' + i) + ext);
        const key = this._key(full);
        if (!taken.has(key) && !fs.existsSync(full)) { taken.add(key); return full; }
      }
    };
    const dirOf = new Map<string, string>();
    for (const f of plainFolders) dirOf.set(f.id, claim((f.parentId && dirOf.get(f.parentId)) || vault.path, folderDirName(f.name), ''));
    const bin = path.join(vault.path, '.trash');
    const plan = new Map<Note, { full: string; origin: string }>();
    for (const n of notes) {
      const at = (n.folderId && dirOf.get(n.folderId)) || vault.path;
      const base = H.safeFilename(n.title.trim() || (n.lock ? LOCKED_NAME : H.deriveTitle({ title: '', body: n.body })));
      const ext = n.lock ? '.' + LOCK_EXT : '.md';
      const full = claim(n.trashedAt ? bin : at, base, ext);
      plan.set(n, { full, origin: n.trashedAt ? path.join(at, path.basename(full)) : full });
    }
    const linkTarget = new Map<string, string>();
    for (const [n, p] of plan) if (!n.lock && !n.trashedAt) linkTarget.set(n.id.toLowerCase(), p.full);
    let links = 0;
    const relinkText = (text: string, fromDir: string) => text.replace(/(!?)(\[[^\]\n]*\])\(note:\/\/([0-9a-f][0-9a-f-]{7,})\/?\)/gi, (whole, bang: string, label: string, id: string) => {
      const target = bang ? null : linkTarget.get(id.toLowerCase());
      if (!target) return whole;
      links++;
      return label + '(' + path.relative(fromDir, target).split(path.sep).map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/') + ')';
    });
    const relink = (body: string, fromDir: string) => body.split(/((?:```|~~~)[\s\S]*?(?:```|~~~|$)|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : relinkText(part, fromDir))).join('');

    const written: string[] = [];
    const made: string[] = [];
    const undo = () => {
      for (const file of written.reverse()) { try { fs.rmSync(file, { force: true }); } catch (_) {  } }
      for (const d of made.reverse()) { try { fs.rmdirSync(d); } catch (_) {  } }
      try { fs.rmSync(marker, { force: true }); } catch (_) {  }
    };
    const texts = new Map<Note, string>();
    try {
      const rel = (p: string) => path.relative(vault.path, p);
      fs.writeFileSync(marker, JSON.stringify({ files: Array.from(plan, ([n, p]) => ({ rel: rel(p.full), at: n.updatedAt })), dirs: Array.from(dirOf.values(), rel).concat(notes.some((n) => n.trashedAt) ? [rel(bin)] : []) }));
      for (const d of dirOf.values()) { fs.mkdirSync(d); made.push(d); }
      if (notes.some((n) => n.trashedAt) && !fs.existsSync(bin)) { fs.mkdirSync(bin); made.push(bin); }
      for (const [n, p] of plan) {
        const text = n.lock ? lockFileText(n.lock, n.tags) : withTags(relink(n.body, path.dirname(p.origin)), n.tags);
        fs.writeFileSync(p.full, text, { encoding: 'utf8', flag: 'wx' });
        written.push(p.full);
        const at = new Date(n.updatedAt);
        fs.utimesSync(p.full, at, at);
        texts.set(n, text);
      }
    } catch (err) {
      undo();
      throw err;
    }
    const renamed: MoveReport['renamed'] = [];
    let report: MoveReport;
    try {
      report = this._commit(() => {
        this.vaults.push(vault);
        for (const f of plainFolders) {
          const d = dirOf.get(f.id) || vault.path;
          if (path.basename(d) !== f.name) renamed.push({ kind: 'folder', from: f.name, to: path.basename(d) });
          f.vaultId = vault.id;
          f.dirPath = d;
          f.name = path.basename(d);
        }
        for (const [n, p] of plan) {
          const text = texts.get(n) || '';
          n.filePath = p.full;
          n.fileKind = 'text';
          n.fileMtime = F.mtimeOf(p.full);
          n.vaultId = vault.id;
          n.body = n.lock ? '' : text;
          if (!n.title.trim()) n.title = '';
          if (n.trashedAt) n.trashedFrom = p.origin;
          syncFileTags(n);
        }
        return { notesDir: vault.path, notes: plan.size, folders: plainFolders.length, links, renamed };
      }, undefined, null);
    } catch (err) {
      undo();
      throw err;
    }
    try { fs.rmSync(marker, { force: true }); } catch (_) {  }
    return report;
  }

  ensureFolder(name: string, parentId: null) {
    const found = this.folders.find((f) => (f.parentId || null) === (parentId || null) && f.name.toLowerCase() === String(name).toLowerCase());
    return found || this.createFolder({ name, parentId: parentId || null });
  }

  _commit<T>(mutate: (remember: (n: Note) => void) => T, change?: Change, indexed?: IndexUpdate): T {
    return this._guarded({ notes: this.notes, folders: true, vaults: true, settings: true }, mutate, change, indexed);
  }

  _change<T>(change: Change, mutate: (remember: (n: Note) => void) => T): T {
    return this._guarded({ notes: change.notes || [], folders: !!change.folders, vaults: !!change.vaults, settings: !!change.settings }, mutate, change);
  }

  _guarded<T>(scope: RollbackScope, mutate: (remember: (n: Note) => void) => T, change: Change | undefined, indexed?: IndexUpdate): T {
    const notes = this.notes.slice();
    const noteCopies = new Map<Note, Note>(scope.notes.map((n) => [n, copyNote(n)]));
    const remember = (n: Note) => { if (!noteCopies.has(n)) noteCopies.set(n, copyNote(n)); };
    const folders = scope.folders ? this.folders.map((f) => [f, Object.assign({}, f)] as const) : null;
    const vaults = scope.vaults ? this.vaults.map((v) => [v, Object.assign({}, v)] as const) : null;
    const settings = scope.settings ? copySettings(this.settings) : null;
    let result: T;
    try {
      result = mutate(remember);
      this.save(change);
    } catch (err) {
      if (!this._undoFiles()) throw err;
      this.notes = notes;
      for (const [n, copy] of noteCopies) restoreFields(n, copy);
      if (folders) { this.folders = folders.map(([f]) => f); for (const [f, copy] of folders) restoreFields(f, copy); }
      if (vaults) { this.vaults = vaults.map(([v]) => v); for (const [v, copy] of vaults) restoreFields(v, copy); }
      if (settings) this.settings = settings;
      this._foldTornRecord();
      throw err;
    }
    if (this.fileSteps) this.fileSteps.finish();
    if (!change || touchesContent(change)) this._contentChanged();
    this._indexChanged(indexed !== undefined ? indexed : change ? { notes: change.notes || [], dropped: change.dropped || [] } : null);
    return result;
  }

  _withFiles<T>(run: (files: FileSteps) => T): T {
    const outer = this.fileSteps;
    const files = new FileSteps();
    this.fileSteps = files;
    try {
      const result = run(files);
      files.finish();
      return result;
    } catch (err) {
      files.undo();
      throw err;
    } finally {
      this.fileSteps = outer;
    }
  }

  _undoFiles() {
    if (!this.fileSteps || this.fileSteps.undo()) return true;
    this.journalReady = false;
    return false;
  }

  _contentChanged() {
    if (this.onContentChange) this.onContentChange();
  }

  _indexChanged(update: IndexUpdate) {
    if (this.onIndexChange) this.onIndexChange(update);
  }

  _keyOf(id: string): Buffer {
    const key = this.keys.get(id);
    if (!key) throw Object.assign(new Error('This note is locked. Unlock it first.'), { code: 'ELOCKED' });
    return key;
  }

  getVault(id: string) {
    return this.vaults.find((v) => v.id === id) || null;
  }

  vaultRootFolder(vaultId: string) {
    if (this.isHome(vaultId)) return null;
    return this.folders.find((f) => f.vaultId === vaultId && f.parentId === null) || null;
  }

  homeVault() {
    return this.vaults.find((v) => v.home) || null;
  }

  isHome(vaultId: string | null | undefined) {
    return !!vaultId && this.vaults.some((v) => v.home && v.id === vaultId);
  }

  isTextOutsideHome(note: Note | null): note is FileNote {
    return isFileNote(note) && note.fileKind === 'text' && !note.lock && !this.isHome(note.vaultId);
  }

  textFilesOutsideHome() {
    return this.notes.flatMap((n) => (this.isTextOutsideHome(n) && !n.keepOutOfHistory ? [{ id: n.id, filePath: n.filePath }] : []));
  }

  keptOutOfHistory() {
    return this.notes.filter((n) => n.keepOutOfHistory).map((n) => ({ id: n.id, filePath: n.filePath }));
  }

  setTexOptions(id: string, patch: unknown) {
    const note = this.get(id);
    if (!note) return null;
    const next = texOptionsFrom(Object.assign({}, note.texOptions || DEFAULT_TEX_OPTIONS, texOptionsPatch(patch)));
    if (!next || JSON.stringify(next) === JSON.stringify(note.texOptions || null)) return note;
    return this._change({ notes: [note] }, () => { note.texOptions = next; return note; });
  }

  setKeepOutOfHistory(id: string, on: boolean) {
    const note = this.get(id);
    if (!note) return null;
    if (note.keepOutOfHistory === on) return note;
    return this._change({ notes: [note] }, () => { note.keepOutOfHistory = on; return note; });
  }

  _isVaultRoot(f: Folder) {
    return !!f.vaultId && !f.parentId && !this.isHome(f.vaultId);
  }

  addHomeVault(dir: string) {
    const existing = this.homeVault();
    if (existing) return existing;
    const vault = sanitizeVault({ path: dir, name: 'Notes', home: true, autoSync: false, id: crypto.randomUUID(), createdAt: this.now() }, this.now());
    if (!vault) throw new Error('The notes folder needs a path.');
    const overlap = this._overlappingVault(vault.path);
    if (overlap) throw Object.assign(new Error('The notes folder overlaps the vault "' + overlap.name + '".'), { code: 'EOVERLAP' });
    fs.mkdirSync(vault.path, { recursive: true });
    return this._change({ vaults: true }, () => { this.vaults.push(vault); return vault; });
  }

  _overlappingVault(dir: string) {
    const key = this._key(dir) + '\\';
    return this.vaults.find((v) => { const other = this._key(v.path) + '\\'; return key.startsWith(other) || other.startsWith(key); });
  }

  folderDir(folderId: string) {
    const f = this.getFolder(folderId);
    return f && f.vaultId ? f.dirPath : null;
  }

  addVault(data: { path: string; name?: string; remote?: string }) {
    const vault = sanitizeVault(Object.assign({}, data, { id: crypto.randomUUID(), createdAt: this.now(), home: false }), this.now());
    if (!vault) throw new Error('A vault needs a folder path.');
    if (!fs.existsSync(vault.path) || !fs.statSync(vault.path).isDirectory()) throw Object.assign(new Error('Folder not found: ' + vault.path), { code: 'ENOENT' });
    const dup = this.vaults.find((v) => this._key(v.path) === this._key(vault.path));
    if (dup) return dup;
    const overlap = this._overlappingVault(vault.path);
    if (overlap) throw Object.assign(new Error('That folder overlaps the vault "' + overlap.name + '"; one vault cannot sit inside another.'), { code: 'EOVERLAP' });
    return this._change({ vaults: true, folders: true }, () => {
      this.vaults.push(vault);
      this.folders.push(folderFrom({ name: vault.name, vaultId: vault.id, dirPath: vault.path }, this.now()));
      return vault;
    });
  }

  updateVault(id: string, patch?: Partial<Vault>) {
    const v = this.getVault(id);
    if (!v) return null;
    return this._change({ vaults: true, folders: true }, () => {
      const next = sanitizeVault(Object.assign({}, v, patch || {}, { id: v.id, path: v.path, createdAt: v.createdAt, home: v.home }), this.now());
      Object.assign(v, next);
      const root = this.vaultRootFolder(id);
      if (root && patch && patch.name) root.name = v.name;
      return v;
    });
  }

  removeVault(id: string) {
    const v = this.getVault(id);
    if (!v || v.home) return false;
    const gone = this.notes.filter((n) => n.vaultId === id).map((n) => n.id);
    return this._commit(() => {
      this.notes = this.notes.filter((n) => n.vaultId !== id);
      this.folders = this.folders.filter((f) => f.vaultId !== id);
      this.vaults = this.vaults.filter((x) => x.id !== id);
      this.settings.expandedFolders = this.settings.expandedFolders.filter((fid) => this.folders.some((f) => f.id === fid));
      this.settings.treeExpanded = this.settings.treeExpanded.filter((fid) => this.folders.some((f) => f.id === fid));
      return true;
    }, undefined, { notes: [], dropped: gone, purge: true });
  }

  async scanVault(id: string, opts?: { allowRemovals?: boolean; paths?: readonly string[] }) {
    opts = opts || {};
    const allowRemovals = opts.allowRemovals !== false;
    const vault = this.getVault(id);
    if (!vault) return null;
    this._repointCaseMoves(this.notes.filter((n) => n.vaultId === id));
    const known = this._notesByPathKey();
    const revision = this.revision;
    let disk: DiskView | null = null;
    if (opts.paths && opts.paths.length <= SCAN_TARGETED_MAX && (this.vaultRootFolder(id) || this.isHome(id))) {
      const root = await fs.promises.stat(vault.path).catch(() => null);
      if (!root || !root.isDirectory()) return { added: 0, updated: 0, removed: 0, unavailable: true };
      disk = await readVaultPaths(vault.path, opts.paths, known, this._vaultDirKeys(id));
    }
    if (!disk) disk = await readVaultTree(vault.path, known);
    if (!disk) return { added: 0, updated: 0, removed: 0, unavailable: true };
    const current = this.getVault(id);
    if (!current) return null;
    const view = disk;
    const change: ScanChange = { notes: [], dropped: [], folders: false };
    return this._guarded({ notes: [], folders: true, vaults: false, settings: false }, (remember) => this._applyScan(current, view, revision, allowRemovals, change, remember), change);
  }

  _vaultFoldersByKey(id: string) {
    const byKey = new Map<string, Folder>();
    for (const f of this.folders) if (f.vaultId === id && f.dirPath) { const key = this._key(f.dirPath); if (!byKey.has(key)) byKey.set(key, f); }
    return byKey;
  }

  _vaultDirKeys(id: string) {
    const keys = new Set(this._vaultFoldersByKey(id).keys());
    const v = this.getVault(id);
    if (v) keys.add(this._key(v.path));
    return keys;
  }

  _applyScan(vault: Vault, disk: DiskView, readAtRevision: number, allowRemovals: boolean, change: ScanChange, remember: (n: Note) => void): VaultScan {
    const id = vault.id;
    const home = this.isHome(id);
    const now = this.now();
    const byKey = this._notesByPathKey();
    const candidates = disk.changed ? Array.from(disk.changed, (k) => byKey.get(k)).filter((n): n is Note => !!n) : this.notes;
    const folderByKey = this._vaultFoldersByKey(id);
    let root = home ? null : this.vaultRootFolder(id);
    if (!home && !root) {
      root = { id: crypto.randomUUID(), name: vault.name, parentId: null, createdAt: now, order: null, vaultId: id, dirPath: vault.path, book: false, pageOrder: [] };
      this.folders.push(root);
      change.folders = true;
    }
    const rootKey = this._key(vault.path);
    if (root) folderByKey.set(rootKey, root);
    const placeOf = (key: string): Folder | null | undefined => (key === rootKey ? root : folderByKey.get(key));
    const titleOf = (fileName: string, body: string, locked: boolean) => (home ? homeTitle(fileName, body, locked) : stem(fileName));
    const seenFolders = new Set<string>(root ? [root.id] : []);
    for (const d of disk.dirs) {
      const parent = placeOf(d.parentKey);
      if (parent === undefined) continue;
      const parentId = parent ? parent.id : null;
      let sub = folderByKey.get(d.key);
      if (!sub) {
        if (this.revision !== readAtRevision && !fs.existsSync(d.full)) continue;
        sub = { id: crypto.randomUUID(), name: d.name, parentId, createdAt: now, order: null, vaultId: id, dirPath: d.full, book: false, pageOrder: [] };
        this.folders.push(sub);
        folderByKey.set(d.key, sub);
        change.folders = true;
      } else if (sub.parentId !== parentId || sub.name !== d.name) {
        if (sub.parentId !== parentId) sub.order = null;
        sub.parentId = parentId;
        sub.name = d.name;
        change.folders = true;
      }
      seenFolders.add(sub.id);
    }
    const onDisk = new Set(disk.files.map((f) => f.key));
    const missing = (n: Note) => n.vaultId === id && !n.trashedAt && !this.recycling.has(n.id) && !onDisk.has(this._pathKeyOf(n) ?? '') && !(n.filePath && fs.existsSync(n.filePath));
    const seenNotes = new Set<string>();
    const touched = new Set<Note>();
    const fresh: Note[] = [];
    let added = 0, updated = 0, removed = 0;
    let orphans: Map<string, Note[]> | null = null;
    const orphanFor = (text: string) => {
      if (!orphans) {
        orphans = new Map();
        for (const n of candidates) {
          if (!n.filePath || n.lock || !missing(n)) continue;
          const same = orphans.get(n.body);
          if (same) same.push(n); else orphans.set(n.body, [n]);
        }
      }
      const same = orphans.get(text);
      return same ? same.shift() : undefined;
    };
    let binned: Map<string, Note[]> | null = null;
    const backFromBin = (key: string, mtime: number | null) => {
      if (!binned) {
        binned = new Map();
        for (const n of this.notes) {
          if (n.vaultId !== id || !n.trashedAt || !n.trashedFrom || !n.filePath || !H.isRecycleBinPath(n.filePath) || fs.existsSync(n.filePath)) continue;
          const k = this._key(n.trashedFrom);
          const same = binned.get(k);
          if (same) same.push(n); else binned.set(k, [n]);
        }
      }
      return (binned.get(key) || []).find((n) => mtime !== null && n.fileMtime === mtime);
    };
    for (const file of disk.files) {
      const folder = placeOf(file.dirKey);
      if (folder === undefined) continue;
      const folderId = folder ? folder.id : null;
      const locked = isLockPath(file.full);
      if (locked && !home) continue;
      const back = byKey.has(file.key) ? undefined : backFromBin(file.key, file.mtime);
      if (back) {
        remember(back);
        back.filePath = file.full;
        delete back.trashedFrom;
        byKey.set(file.key, back);
      }
      const note = byKey.get(file.key);
      if (note) {
        const mtimeNow = note.fileMtime !== file.mtime ? F.mtimeOf(file.full) : note.fileMtime;
        if (mtimeNow !== note.fileMtime) {
          const read = note.fileKind !== 'text' ? { text: note.body, mtime: mtimeNow }
            : file.text !== undefined && mtimeNow === file.mtime ? { text: file.text, mtime: file.mtime }
            : readVaultText(file.full, mtimeNow);
          const sealed = locked ? readLockFile(read.text) : null;
          if (read.text === null || (locked && !sealed)) { seenNotes.add(note.id); continue; }
          remember(note);
          if (sealed) {
            if (JSON.stringify(sealed.lock) !== JSON.stringify(note.lock)) { updated++; this.relock(note.id); }
            note.lock = sealed.lock;
            note.tags = sealed.tags;
            note.body = '';
          } else {
            if (read.text !== note.body || note.fileKind !== 'text') updated++;
            note.body = read.text;
          }
          note.fileMtime = read.mtime;
          syncFileTags(note);
          touched.add(note);
        }
        if (note.folderId !== folderId || note.vaultId !== id || note.trashedAt) {
          remember(note);
          note.folderId = folderId;
          note.vaultId = id;
          note.trashedAt = null;
          touched.add(note);
        }
        seenNotes.add(note.id);
        continue;
      }
      if (this.revision !== readAtRevision && !fs.existsSync(file.full)) continue;
      const read = file.text !== undefined ? { text: file.text, mtime: file.mtime } : readVaultText(file.full, file.mtime);
      if (read.text === null) continue;
      const sealed = locked ? readLockFile(read.text) : null;
      if (locked && !sealed) continue;
      const orphan = sealed ? undefined : orphanFor(read.text);
      if (orphan) {
        remember(orphan);
        orphan.filePath = file.full;
        orphan.title = titleOf(file.name, orphan.body, false);
        orphan.folderId = folderId;
        orphan.fileMtime = read.mtime;
        touched.add(orphan);
        byKey.set(file.key, orphan);
        seenNotes.add(orphan.id);
        updated++;
        continue;
      }
      const body = sealed ? '' : read.text;
      const tags = sealed ? sealed.tags : FM.isMarkdownPath(file.full) ? FM.noteTags(read.text) : [];
      const created = noteFrom({ id: crypto.randomUUID(), title: titleOf(file.name, body, !!sealed), body, lock: sealed ? sealed.lock : null, tags, folderId, filePath: file.full, fileKind: 'text', fileMtime: read.mtime, vaultId: id, createdAt: now, updatedAt: now, trashedAt: null }, now);
      fresh.push(created);
      byKey.set(file.key, created);
      seenNotes.add(created.id);
      added++;
    }
    if (allowRemovals) {
      const gone = new Set(candidates.filter((n) => !seenNotes.has(n.id) && missing(n)).map((n) => n.id));
      if (gone.size) { this.notes = this.notes.filter((n) => !gone.has(n.id)); change.dropped = Array.from(gone); removed = gone.size; }
      if (!disk.changed) {
        const goneFolders = new Set(this.folders.filter((f) => f.vaultId === id && !seenFolders.has(f.id) && !(f.dirPath && fs.existsSync(f.dirPath))).map((f) => f.id));
        if (goneFolders.size) {
          this.folders = this.folders.filter((f) => !goneFolders.has(f.id));
          for (const n of this.notes) if (n.folderId && goneFolders.has(n.folderId)) { remember(n); n.folderId = null; touched.add(n); }
          change.folders = true;
        }
      }
    }
    if (fresh.length) this.notes = fresh.slice().reverse().concat(this.notes);
    change.notes = Array.from(touched).concat(fresh);
    return disk.changed ? { added, updated, removed } : { added, updated, removed, notes: seenNotes.size, folders: seenFolders.size };
  }

  createVaultNote(folderId: string, data?: NoteInput): Note {
    const folder = this.getFolder(folderId);
    if (!folder || !folder.vaultId || !folder.dirPath) throw new Error('Not a vault folder');
    data = data || {};
    if (this.isHome(folder.vaultId)) return this._createHomeNote(data, folder);
    const dir = folder.dirPath;
    const base = H.safeFilename(String(data.title || '').trim() || 'Untitled');
    const body = withTags(String(data.body || ''), H.parseTags(data.tags || []));
    const fields = { tags: FM.noteTags(body), folderId: folder.id, vaultId: folder.vaultId, pinned: !!data.pinned, keepOutOfHistory: data.keepOutOfHistory === true };
    return this._withFiles((files) => {
      files.makeDir(dir);
      const full = files.createFile(dir, base, '.md', body);
      return this.create(Object.assign({ title: stem(path.basename(full)), body, filePath: full, fileKind: 'text' as const, fileMtime: F.mtimeOf(full) }, fields));
    });
  }

  _homeDir(folder: Folder | null) {
    const home = this.homeVault();
    if (!home) throw new Error('There is no notes folder.');
    return folder && folder.dirPath ? folder.dirPath : home.path;
  }

  _homeFile(files: FileSteps, dir: string, title: string, body: string, ext: string, text: string) {
    files.makeDir(dir);
    const fallback = ext === '.' + LOCK_EXT ? LOCKED_NAME : H.deriveTitle({ title: '', body });
    return files.createFile(dir, H.safeFilename(title.trim() || fallback), ext, text);
  }

  _createHomeNote(data: NoteInput, folder: Folder | null): Note {
    const home = this.homeVault();
    if (!home) throw new Error('There is no notes folder.');
    const lock = L.sanitizeLock(data.lock);
    const title = String(data.title || '');
    const body = lock ? '' : String(data.body || '');
    const tags = H.parseTags(data.tags || []);
    const text = lock ? lockFileText(lock, tags) : withTags(body, tags);
    const input = data;
    return this._withFiles((files) => {
      const full = this._homeFile(files, this._homeDir(folder), title, body, lock ? '.' + LOCK_EXT : '.md', text);
      return this.create(Object.assign({}, input, {
        title: title.trim() ? title : '', body: lock ? '' : text, tags: lock ? tags : FM.noteTags(text), lock,
        folderId: folder ? folder.id : null, filePath: full, fileKind: 'text' as const, fileMtime: F.mtimeOf(full), vaultId: home.id,
      }));
    });
  }

  createWebLink(address: string, folderId?: string | null): Note {
    const url = H.loopbackUrl(address);
    if (!url) throw Object.assign(new Error('Notes shows pages from this computer only, such as http://localhost:5173.'), { code: 'EBADURL' });
    const home = this.homeVault();
    const picked = folderId ? this.getFolder(folderId) : null;
    const folder = picked && picked.vaultId && picked.dirPath ? picked : null;
    if (!folder && !home) throw new Error('There is no notes folder.');
    const dir = folder && folder.dirPath ? folder.dirPath : this._homeDir(null);
    const vaultId = folder ? folder.vaultId : home ? home.id : null;
    const text = H.webLinkFileText(url);
    return this._withFiles((files) => {
      files.makeDir(dir);
      const full = files.createFile(dir, H.safeFilename(H.webLinkName(url)), '.' + H.WEB_LINK_EXT, text);
      return this.create({
        title: stem(path.basename(full)), body: text, tags: [], folderId: folder ? folder.id : null,
        filePath: full, fileKind: 'text', fileMtime: F.mtimeOf(full), vaultId,
      });
    });
  }

  _homeRename(files: FileSteps, note: FileNote, title: string, body: string | null) {
    const explicit = title.trim();
    if (!explicit && body === null) return '';
    const wanted = H.safeFilename(explicit || H.deriveTitle({ title: '', body: body ?? '' }));
    const current = stem(path.basename(note.filePath));
    const wantedTaken = fs.existsSync(path.join(path.dirname(note.filePath), wanted + (path.extname(note.filePath) || '.md')));
    if (!numberedName(current, wanted) || (explicit && current !== wanted && !wantedTaken)) {
      try { this._renameVaultFile(files, note, wanted); } catch (err) { if (explicit) throw err; }
    }
    const named = stem(path.basename(note.filePath));
    return !explicit ? '' : numberedName(named, H.safeFilename(explicit)) ? title : named;
  }

  _adopt(files: FileSteps, note: Note, target: Folder | null) {
    const home = target ? this.isHome(target.vaultId) : true;
    const vault = target && target.vaultId ? this.getVault(target.vaultId) : this.homeVault();
    if (!vault) throw new Error('There is no notes folder.');
    if (note.lock && !home) throw Object.assign(new Error('A locked note cannot move into a vault: it would be written to disk in clear. Remove the lock first.'), { code: 'ELOCKED' });
    const dir = target && target.dirPath ? target.dirPath : this._homeDir(null);
    const text = note.lock ? lockFileText(note.lock, note.tags) : withTags(note.body, note.tags);
    if (!home) files.makeDir(dir);
    const full = home
      ? this._homeFile(files, dir, note.title, note.lock ? '' : note.body, note.lock ? '.' + LOCK_EXT : '.md', text)
      : files.createFile(dir, H.safeFilename(H.deriveTitle(note)), '.md', text);
    note.body = note.lock ? '' : text;
    note.filePath = full;
    note.fileKind = 'text';
    note.fileMtime = F.mtimeOf(full);
    note.vaultId = vault.id;
    note.folderId = target ? target.id : null;
    note.title = home ? (note.title.trim() ? note.title : '') : stem(path.basename(full));
    syncFileTags(note);
    return full;
  }

  _renameVaultFile(files: FileSteps, note: FileNote, title: string) {
    const dir = path.dirname(note.filePath);
    const ext = path.extname(note.filePath) || '.md';
    const base = H.safeFilename(String(title || '').trim() || 'Untitled');
    if (base === stem(path.basename(note.filePath))) return note.title;
    const name = renamedName(note.filePath, stem(path.basename(note.filePath)), base, ext);
    const next = path.join(dir, name);
    files.move(note.filePath, next);
    note.filePath = next;
    return stem(name);
  }

  _vaultTrashDir(files: FileSteps, vaultId: string) {
    const v = this.getVault(vaultId);
    if (!v) throw new Error('Vault not found');
    const dir = path.join(v.path, '.trash');
    files.makeDir(dir);
    return dir;
  }

  _moveVaultFile(files: FileSteps, note: FileNote, targetFolderId: string | null) {
    const target = targetFolderId ? this.getFolder(targetFolderId) : null;
    const fromHome = this.isHome(note.vaultId);
    const dir = target ? target.dirPath : fromHome ? this._homeDir(null) : null;
    const crossing = !!target && target.vaultId !== note.vaultId;
    if (!dir || (target && !target.vaultId) || (crossing && !fromHome)) throw Object.assign(new Error('A vault note can only move within its vault.'), { code: 'EVAULT' });
    if (crossing && note.lock) throw Object.assign(new Error('A locked note cannot move into a vault: it would be written to disk in clear. Remove the lock first.'), { code: 'ELOCKED' });
    files.makeDir(dir);
    const name = uniqueName(dir, stem(path.basename(note.filePath)), path.extname(note.filePath) || '.md');
    const next = path.join(dir, name);
    if (this._key(next) === this._key(note.filePath)) return note.filePath;
    files.move(note.filePath, next);
    if (crossing && target) {
      note.vaultId = target.vaultId;
      note.title = stem(name);
    }
    return next;
  }

  trash(id: string, recycled?: Recycled) {
    const note = this.get(id);
    if (!note || note.trashedAt) return note;
    this.relock(id);
    if (recycled && recycled.recycled) {
      if (!recycled.binPath) { this._drop([id]); return null; }
      const from = recycled.from, to = recycled.binPath;
      note.trashedFrom = from; note.filePath = to;
      try {
        return this._change({ notes: [note] }, () => { note.trashedAt = this.now(); note.sticky = null; return note; });
      } catch (err) {
        const live = this.get(id) || note;
        const back = fs.existsSync(from) ? path.join(path.dirname(from), uniqueName(path.dirname(from), stem(path.basename(from)), path.extname(from) || '.md')) : from;
        try { if (H.isRecycleBinPath(to)) restoreFromBin(to, back); else fs.renameSync(to, back); live.filePath = back; delete live.trashedFrom; } catch (_) {  }
        throw err;
      }
    }
    return this._withFiles((files) => {
      let moved: { from: string, to: string } | null = null;
      if (note.vaultId && note.filePath && fs.existsSync(note.filePath)) {
        const dir = this._vaultTrashDir(files, note.vaultId);
        const next = path.join(dir, uniqueName(dir, stem(path.basename(note.filePath)), path.extname(note.filePath) || '.md'));
        files.move(note.filePath, next);
        moved = { from: note.filePath, to: next };
      }
      const into = moved;
      return this._change({ notes: [note] }, () => {
        if (into) { note.trashedFrom = into.from; note.filePath = into.to; }
        note.trashedAt = this.now();
        note.sticky = null;
        return note;
      });
    });
  }

  restore(id: string) {
    const note = this.get(id);
    if (!note || !note.trashedAt) return note;
    const v = note.vaultId ? this.getVault(note.vaultId) : null;
    const inBin = !!note.filePath && H.isRecycleBinPath(note.filePath);
    if (inBin && note.filePath && !fs.existsSync(note.filePath)) {
      if (!binReachable(note.filePath)) throw Object.assign(new Error('Notes cannot open the ' + BIN_NAME + ' right now, so it cannot bring this note back.'), { code: 'EACCES' });
      throw Object.assign(new Error('This note is no longer in the ' + BIN_NAME + '.'), { code: 'EGONE' });
    }
    const origin = note.trashedFrom || (v && note.filePath ? path.join(v.path, path.basename(note.filePath)) : null);
    if (note.vaultId && note.filePath && origin && fs.existsSync(note.filePath) && (inBin || /[\\/]\.trash[\\/]/.test(note.filePath))) {
      const dir = path.dirname(origin);
      const wasAt = note.filePath;
      const restored = this._withFiles((files) => {
        files.makeDir(dir);
        const next = path.join(dir, uniqueName(dir, stem(path.basename(origin)), path.extname(origin) || '.md'));
        files.move(wasAt, next);
        const folder = this.folders.find((f) => f.vaultId === note.vaultId && f.dirPath && this._key(f.dirPath) === this._key(dir));
        return this._change({ notes: [note] }, () => {
          note.filePath = next;
          if (folder) note.folderId = folder.id;
          else if (this.isHome(note.vaultId) && this._key(dir) === this._key(this._homeDir(null))) note.folderId = null;
          delete note.trashedFrom;
          note.trashedAt = null;
          if (note.folderId && !this.getFolder(note.folderId)) note.folderId = null;
          note.updatedAt = this.now();
          return note;
        });
      });
      if (inBin) forgetBinRecord(wasAt);
      return restored;
    }
    return this._change({ notes: [note] }, () => {
      note.trashedAt = null;
      if (note.folderId && !this.getFolder(note.folderId)) note.folderId = null;
      note.updatedAt = this.now();
      return note;
    });
  }

  _hasTrashedFile(note: Note): note is FileNote {
    return !!(note.vaultId && note.trashedAt && note.filePath && (/[\\/]\.trash[\\/]/.test(note.filePath) || H.isRecycleBinPath(note.filePath)) && fs.existsSync(note.filePath));
  }

  _hasLiveVaultFile(note: Note): note is FileNote {
    return !!(note.vaultId && !note.trashedAt && note.filePath && fs.existsSync(note.filePath));
  }

  _removeTrashedFile(files: FileSteps, note: FileNote) {
    if (H.isRecycleBinPath(note.filePath)) removeFromBin(note.filePath);
    else files.removeAfterCommit(note.filePath);
  }

  _drop(ids: string[]) {
    const gone = new Set(ids);
    const before = this.notes.length;
    const dropped = this._commit(() => { this.notes = this.notes.filter((n) => !gone.has(n.id)); return before - this.notes.length; }, undefined, { notes: [], dropped: ids, purge: true });
    this._removeSetAsideCopies(0);
    return dropped;
  }

  _restoredInExplorer(note: Note) {
    return !!note.trashedFrom && note.fileMtime !== null && F.mtimeOf(note.trashedFrom) === note.fileMtime && !this.findByPath(note.trashedFrom);
  }

  forgetEmptiedBin() {
    const reachable = new Map<string, boolean>();
    const binOpens = (file: string) => {
      const dir = path.dirname(file);
      const known = reachable.get(dir);
      if (known !== undefined) return known;
      const now = binReachable(file);
      reachable.set(dir, now);
      return now;
    };
    const gone = this.notes.filter((n) => n.trashedAt && n.filePath && H.isRecycleBinPath(n.filePath) && !fs.existsSync(n.filePath) && binOpens(n.filePath) && !this._restoredInExplorer(n)).map((n) => n.id);
    return gone.length ? this._drop(gone) : 0;
  }

  destroy(id: string) {
    const note = this.get(id);
    if (!note) return false;
    this.relock(id);
    return this._withFiles((files) => {
      if (this._hasTrashedFile(note)) this._removeTrashedFile(files, note);
      else if (this._hasLiveVaultFile(note)) files.removeAfterCommit(note.filePath);
      return this._drop([id]) > 0;
    });
  }

  emptyTrash() {
    if (!this.notes.some((n) => n.trashedAt)) return 0;
    return this._withFiles((files) => {
      for (const n of this.notes) if (this._hasTrashedFile(n)) { try { this._removeTrashedFile(files, n); } catch (_) {  } }
      for (const n of this.notes) if (n.trashedAt) this.relock(n.id);
      return this._drop(this.notes.filter((n) => n.trashedAt).map((n) => n.id));
    });
  }

  tags() {
    const counts = new Map<string, number>();
    for (const n of this.notes) {
      if (n.trashedAt) continue;
      for (const t of n.tags) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  counts() {
    let all = 0, pinned = 0, trash = 0, reminders = 0, overdue = 0;
    const now = this.now();
    for (const n of this.notes) {
      if (n.trashedAt) trash++;
      else { all++; if (n.pinned) pinned++; if (n.remindAt) { reminders++; if (n.remindAt <= now) overdue++; } }
    }
    return { all, pinned, trash, reminders, overdue };
  }

  _foldsAt(p: string) {
    const full = path.resolve(p);
    for (const v of this.vaults) {
      const folds = F.diskFoldsCase(v.path);
      const root = F.pathKey(v.path, folds);
      const key = F.pathKey(full, folds);
      if (key === root || key.startsWith(root.endsWith('\\') ? root : root + '\\')) return folds;
    }
    return F.diskFoldsCase(path.dirname(full));
  }

  _key(p: string) {
    return F.pathKey(p, this._foldsAt(p));
  }

  _repointCaseMoves(notes: readonly Note[]) {
    const moves = notes.flatMap((n) => {
      if (!n.filePath || fs.existsSync(n.filePath) || this._foldsAt(n.filePath)) return [];
      const to = F.caseOnlyMatch(n.filePath);
      const owner = to ? this.findByPath(to) : null;
      return to && (!owner || owner === n) ? [{ note: n, to, key: this._key(to) }] : [];
    });
    const claims = new Map<string, number>();
    for (const m of moves) claims.set(m.key, (claims.get(m.key) || 0) + 1);
    const sure = moves.filter((m) => claims.get(m.key) === 1);
    if (!sure.length) return 0;
    this._change({ notes: sure.map((m) => m.note) }, () => { for (const m of sure) m.note.filePath = m.to; });
    return sure.length;
  }

  findByPath(filePath: string) {
    const key = this._key(filePath);
    return this.notes.find((n) => n.filePath && this._pathKeyOf(n) === key) || null;
  }

  _pathKeyOf(n: Note) {
    if (!n.filePath) return null;
    const cached = this.pathKeys.get(n);
    if (cached && cached.filePath === n.filePath) return cached.key;
    const key = this._key(n.filePath);
    this.pathKeys.set(n, { filePath: n.filePath, key });
    return key;
  }

  _notesByPathKey() {
    const byKey = new Map<string, Note>();
    for (const n of this.notes) {
      const key = this._pathKeyOf(n);
      if (key !== null && !byKey.has(key)) byKey.set(key, n);
    }
    return byKey;
  }

  async linkFile(filePath: string, opts?: LinkOptions) {
    opts = opts || {};
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw Object.assign(new Error('File not found: ' + abs), { code: 'ENOENT' });
    const existing = this.findByPath(abs);
    if (existing) {
      if (existing.trashedAt) this.restore(existing.id);
      await this.refreshFileNote(existing.id);
      return existing;
    }
    let kind = F.kindOf(abs);
    let body = '', mtime = F.mtimeOf(abs);
    const later = kind === 'sheet';
    if (!later) {
      try { const read = await F.readNoteText(kind, abs); body = read.body ?? ''; mtime = read.mtime; }
      catch (err) { if (kind === 'text' && err.code === 'EENCODING') { kind = 'binary'; body = ''; } else throw err; }
    }
    const note = this.create({
      title: opts.title || path.basename(abs),
      body,
      tags: opts.tags || [],
      folderId: opts.folderId || null,
      filePath: abs,
      fileKind: kind,
      fileMtime: mtime,
    });
    if (later) this.fillFileText(note.id);
    return note;
  }

  async fillFileText(id: string) {
    const before = this.get(id);
    if (!before || !before.filePath) return;
    let read;
    try { read = await F.readNoteText(before.fileKind, before.filePath); } catch (_) { return; }
    const note = this.get(id);
    const body = read.body;
    if (!note || note.filePath !== before.filePath || note.fileMtime !== before.fileMtime || typeof body !== 'string' || body === note.body) return;
    this._change({ notes: [note] }, () => { note.body = body; });
    if (this.onFileText) this.onFileText(id);
  }

  markFileWritten(id: string) {
    const note = this.get(id);
    if (!note || !note.filePath) return null;
    const mtime = F.mtimeOf(note.filePath);
    if (mtime !== note.fileMtime) this._change({ notes: [note] }, () => { note.fileMtime = mtime; });
    return mtime;
  }

  async refreshFileNote(id: string) {
    const note = this.get(id);
    if (!note || !note.filePath) return { changed: false, missing: false };
    if (!fs.existsSync(note.filePath) && !this._repointCaseMoves([note])) return { changed: false, missing: true };
    const known = F.kindOf(note.filePath);
    const rekind = ['docx', 'sheet', 'image'].includes(known) && known !== note.fileKind;
    const mtime = F.mtimeOf(note.filePath);
    if (mtime === note.fileMtime && !rekind) return { changed: false, missing: false };
    const kind = rekind ? known : note.fileKind;
    let body = rekind ? '' : note.body;
    if (kind !== null && H.TEXTED_KINDS.has(kind)) {
      const read = await F.readNoteText(kind, note.filePath);
      if (typeof read.body === 'string') body = read.body;
    }
    const changed = rekind || body !== note.body || kind !== 'text';
    this._change({ notes: [note] }, () => { note.body = body; note.fileMtime = mtime; note.fileKind = kind; syncFileTags(note); });
    return { changed, missing: false };
  }

  relinkFileNote(id: string, newPath: string, body?: string) {
    const note = this.get(id);
    if (!note || !note.filePath) return null;
    const oldName = path.basename(note.filePath);
    this._change({ notes: [note] }, () => {
      if (note.title === oldName) note.title = path.basename(newPath);
      note.filePath = newPath;
      note.fileKind = F.kindOf(newPath);
      note.fileMtime = F.mtimeOf(newPath);
      if (typeof body === 'string') note.body = body;
    });
    return note;
  }

  fileNotes() {
    return this.notes.filter((n) => n.filePath && !n.trashedAt);
  }

  getFolder(id: string) {
    return this.folders.find((f) => f.id === id) || null;
  }

  descendantIds(id: string) {
    const out = new Set<string>();
    const walk = (pid: string) => {
      for (const f of this.folders) if (f.parentId === pid && !out.has(f.id)) { out.add(f.id); walk(f.id); }
    };
    walk(id);
    return out;
  }

  folderPath(id: string) {
    const path: { id: string, name: string }[] = [];
    let cur = this.getFolder(id);
    let guard = 0;
    while (cur && guard++ < 10000) { path.unshift({ id: cur.id, name: cur.name }); cur = cur.parentId ? this.getFolder(cur.parentId) : null; }
    return path;
  }

  noteOutline(sort?: SortKey, folders?: readonly string[]): TreeOutline {
    const want = folders ? new Set(folders) : null;
    const by = new Map<string, Note[]>();
    for (const k of want || []) by.set(k, []);
    const pins: Note[] = [];
    for (const n of this.notes) {
      if (n.trashedAt) continue;
      if (n.pinned) pins.push(n);
      const k = n.folderId || '';
      if (want && !want.has(k)) continue;
      let list = by.get(k);
      if (!list) { list = []; by.set(k, list); }
      list.push(n);
    }
    const row = (n: Note) => H.outlineRow(this._rowView(n), this.isHome(n.vaultId));
    const notes: Record<string, OutlineRow[]> = {};
    for (const [k, list] of by) {
      const f = k ? this.getFolder(k) : null;
      const ordered = f && f.book ? this._orderPages(f, list) : H.sortNotes(list, sort || this.settings.sort);
      notes[k] = ordered.map(row);
    }
    return { notes, pinned: H.sortNotes(pins, sort || this.settings.sort).map(row) };
  }

  folderTree() {
    const direct = new Map<string, number>();
    for (const n of this.notes) {
      if (n.trashedAt || !n.folderId) continue;
      direct.set(n.folderId, (direct.get(n.folderId) || 0) + 1);
    }
    const byParent = new Map<string | null, Folder[]>();
    for (const f of this.folders) {
      const key = f.parentId || null;
      let siblings = byParent.get(key);
      if (!siblings) { siblings = []; byParent.set(key, siblings); }
      siblings.push(f);
    }
    const build = (pid: string | null, depth: number): FolderNode[] => (byParent.get(pid) || [])
      .slice()
      .sort(compareFolders)
      .map((f) => {
        const children = build(f.id, depth + 1);
        const count = direct.get(f.id) || 0;
        const total = count + children.reduce((s, c) => s + c.total, 0);
        return { id: f.id, name: f.name, parentId: f.parentId, depth, count, total, children, vaultId: this.isHome(f.vaultId) ? null : f.vaultId || null, isVaultRoot: this._isVaultRoot(f), book: !!f.book };
      });
    return build(null, 0);
  }

  createFolder(data?: { name?: string; parentId?: string | null }) {
    data = data || {};
    const parentId = data.parentId && this.getFolder(data.parentId) ? data.parentId : null;
    const folder = folderFrom({ name: data.name, parentId }, this.now());
    const parent = parentId ? this.getFolder(parentId) : null;
    const home = this.homeVault();
    const parentDir = parent ? (parent.vaultId && parent.dirPath ? parent.dirPath : null) : home ? home.path : null;
    const parentVault = parent ? parent.vaultId : home ? home.id : null;
    if (parentDir && parentVault) {
      assertVaultDirName(folder.name);
      const dirName = uniqueName(parentDir, H.safeFilename(folder.name), '');
      folder.name = dirName;
      folder.vaultId = parentVault;
      folder.dirPath = path.join(parentDir, dirName);
    }
    const dir = folder.dirPath;
    return this._withFiles((files) => {
      if (dir) files.makeDir(dir);
      return this._change({ folders: true }, () => { this.folders.push(folder); return folder; });
    });
  }

  renameFolder(id: string, name: string) {
    const f = this.getFolder(id);
    if (!f) return null;
    const next = cleanFolderName(name);
    if (next === f.name) return f;
    if (f.vaultId && f.dirPath && !this._isVaultRoot(f)) {
      const oldDir = f.dirPath;
      const parentDir = path.dirname(oldDir);
      assertVaultDirName(next);
      const wanted = H.safeFilename(next);
      const named = renamedName(oldDir, path.basename(oldDir), wanted, '');
      const newDir = path.join(parentDir, named);
      this._withFiles((files) => {
        files.move(oldDir, newDir);
        const change: Change = { notes: [], folders: true };
        this._change(change, (remember) => {
          change.notes = this._retargetVaultPaths(oldDir, newDir, remember);
          f.dirPath = newDir;
          f.name = named;
        });
      });
      return f;
    }
    let vaultRenamed = false;
    if (this._isVaultRoot(f) && f.vaultId) {
      const v = this.getVault(f.vaultId);
      if (v) { v.name = next; vaultRenamed = true; }
    }
    this._change({ folders: true, vaults: vaultRenamed }, () => { f.name = next; });
    return f;
  }

  _retargetVaultPaths(oldDir: string, newDir: string, remember: (n: Note) => void) {
    const oldKey = this._key(oldDir);
    const under = (p: string | null | undefined): p is string => !!p && (this._key(p) === oldKey || this._key(p).startsWith(oldKey + '\\'));
    const swap = (p: string) => newDir + path.resolve(p).slice(path.resolve(oldDir).length);
    const moved: Note[] = [];
    for (const n of this.notes) {
      if (!under(n.filePath) && !under(n.trashedFrom)) continue;
      remember(n);
      if (under(n.filePath)) n.filePath = swap(n.filePath);
      if (under(n.trashedFrom)) n.trashedFrom = swap(n.trashedFrom);
      moved.push(n);
    }
    for (const d of this.folders) if (d.dirPath && under(d.dirPath) && this._key(d.dirPath) !== oldKey) d.dirPath = swap(d.dirPath);
    return moved;
  }

  _relocateFolder(files: FileSteps, id: string, parentId: string | null) {
    const f = this.getFolder(id);
    if (!f) return { error: 'Folder not found.' };
    parentId = parentId || null;
    if (parentId) {
      if (parentId === id) return { error: 'A folder cannot be moved into itself.' };
      if (!this.getFolder(parentId)) return { error: 'Target folder not found.' };
      if (this.descendantIds(id).has(parentId)) return { error: 'A folder cannot be moved into one of its own subfolders.' };
    }
    if ((f.parentId || null) === parentId) return { folder: f, apply: (): Note[] => [] };
    let into: { from: string; to: string } | null = null;
    if (f.vaultId) {
      const target = parentId ? this.getFolder(parentId) : null;
      if (this._isVaultRoot(f)) return { error: 'A vault root stays at the top level. Remove the vault in Settings instead.' };
      const targetDir = target ? target.dirPath : this.isHome(f.vaultId) ? this._homeDir(null) : null;
      const from = f.dirPath;
      if (!targetDir || !from || (target && target.vaultId !== f.vaultId)) return { error: 'A vault folder can only move within its vault.' };
      const newDir = path.join(targetDir, uniqueName(targetDir, path.basename(from), ''));
      files.move(from, newDir);
      into = { from, to: newDir };
    } else if (parentId && this.getFolder(parentId)?.vaultId) {
      return { error: 'Plain folders cannot move into a vault. Create the folder inside the vault instead.' };
    }
    const moved = into;
    return {
      folder: f,
      apply: (remember: (n: Note) => void) => {
        f.parentId = parentId; f.order = null;
        if (!moved) return [];
        f.dirPath = moved.to;
        f.name = path.basename(moved.to);
        return this._retargetVaultPaths(moved.from, moved.to, remember);
      },
    };
  }

  moveFolder(id: string, parentId: string | null) {
    return this._withFiles((files) => {
      const r = this._relocateFolder(files, id, parentId);
      if ('error' in r) return r;
      const change: Change = { notes: [], folders: true };
      this._change(change, (remember) => { change.notes = r.apply(remember); });
      return { folder: r.folder };
    });
  }

  siblingFolders(parentId: string | null) {
    return this.folders.filter((f) => (f.parentId || null) === (parentId || null)).sort(compareFolders);
  }

  placeFolder(id: string, parentId: string | null, beforeId: string | null) {
    parentId = parentId || null;
    beforeId = beforeId || null;
    if (beforeId) {
      const before = this.getFolder(beforeId);
      if (!before || beforeId === id) return { error: 'Target folder not found.' };
      if ((before.parentId || null) !== parentId) return { error: 'The folder to place it before is in another folder.' };
    }
    return this._withFiles((files) => {
      const r = this._relocateFolder(files, id, parentId);
      if ('error' in r) return r;
      const siblings = this.siblingFolders(parentId).filter((f) => f.id !== id);
      siblings.splice(beforeId ? siblings.findIndex((f) => f.id === beforeId) : siblings.length, 0, r.folder);
      const change: Change = { notes: [], folders: true };
      this._change(change, (remember) => { change.notes = r.apply(remember); siblings.forEach((f, i) => { f.order = i; }); });
      return { folder: r.folder };
    });
  }

  deleteFolder(id: string) {
    const f = this.getFolder(id);
    if (!f) return null;
    const parent = f.parentId || null;
    if (this._isVaultRoot(f)) return { error: 'Remove a vault in Settings; its files stay on disk.' };
    const dir = f.vaultId ? f.dirPath : null;
    return this._withFiles((files) => {
      const moves: { from: string; to: string; isDir: boolean }[] = [];
      if (dir) {
        const parentDir = path.dirname(dir);
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const from = path.join(dir, e.name);
          const ext = e.isDirectory() ? '' : path.extname(e.name);
          const to = path.join(parentDir, uniqueName(parentDir, e.isDirectory() ? e.name : stem(e.name), ext));
          files.move(from, to);
          moves.push({ from, to, isDir: e.isDirectory() });
        }
        files.removeDir(dir);
      }
      return this._commit((remember) => {
        if (dir) {
          const parentDir = path.dirname(dir);
          const byKey = this._notesByPathKey();
          for (const m of moves) {
            if (m.isDir) this._retargetVaultPaths(m.from, m.to, remember);
            else { const n = byKey.get(this._key(m.from)); if (n) n.filePath = m.to; }
          }
          const dirKey = this._key(dir);
          for (const n of this.notes) if (n.trashedFrom && this._key(path.dirname(n.trashedFrom)) === dirKey) n.trashedFrom = path.join(parentDir, path.basename(n.trashedFrom));
        }
        let movedNotes = 0, movedFolders = 0;
        for (const n of this.notes) if (n.folderId === id) { n.folderId = parent; movedNotes++; }
        for (const c of this.folders) if (c.parentId === id) { c.parentId = parent; c.order = null; movedFolders++; }
        this.folders = this.folders.filter((x) => x.id !== id);
        this.settings.expandedFolders = this.settings.expandedFolders.filter((x) => x !== id);
        this.settings.treeExpanded = this.settings.treeExpanded.filter((x) => x !== id);
        return { movedNotes, movedFolders, parentId: parent };
      }, undefined, { notes: [], dropped: [] });
    });
  }

  getSettings() {
    return Object.assign({}, this.settings);
  }

  setSettings(patch?: SettingsPatch) {
    const previous = this.settings;
    this.settings = sanitizeSettings(Object.assign({}, this.settings, patch || {}));
    try { this.save({ settings: true }); } catch (err) { this.settings = previous; this._foldTornRecord(); throw err; }
    return this.getSettings();
  }

  exportNote(id: string) {
    const note = this.get(id);
    if (!note) return null;
    if (note.lock && !this.plain.has(id)) throw Object.assign(new Error('This note is locked. Unlock it first.'), { code: 'ELOCKED' });
    const view = this.publicNote(note);
    return { filename: H.safeFilename(H.deriveTitle(view)) + '.md', content: H.noteToMarkdown(view) };
  }

  exportAll() {
    const notes = this.notes.filter((n) => !n.trashedAt).map(({ live: _live, ...rest }) => rest);
    return JSON.stringify({ exportedAt: this.now(), folders: this.folders, notes }, null, 2);
  }

  importMarkdown(filename: string, content: string) {
    const parsed = H.markdownToNote(filename, content);
    return this.create(parsed);
  }
}

export type { MoveReport, OutsideEdit };
export { MOVING_MARKER, STICKY_COLORS, sanitizeSticky, Store, readLibrary, isFileNote, DEFAULT_SETTINGS, EDITOR_WIDTH, VAULT_EXT, sanitizeSettings, sanitizeNote, sanitizeFolder, sanitizeVault, cleanFolderName };
