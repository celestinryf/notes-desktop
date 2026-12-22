import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as F from './files.mts';
import { isWindowsBinPath } from './shared/helpers.mts';

type Recycled = { recycled: false } | { recycled: true, from: string, binPath: string | null };
type BinRecord = { original: string, deletedAt: number };
type BinHost = { platform: NodeJS.Platform, home: string, uid: number };

const thisHost = (): BinHost => ({ platform: process.platform, home: os.homedir(), uid: typeof process.getuid === 'function' ? process.getuid() : -1 });

const FILETIME_EPOCH_MS = 11644473600000;
const CLOCK_SLACK_MS = 5000;
const V1_PATH_BYTES = 520;

function readDir(dir: string) {
  try { return fs.readdirSync(dir); } catch (_) { return []; }
}

function readBinRecord(file: string): BinRecord | null {
  let buf: Buffer;
  try { buf = fs.readFileSync(file); } catch (_) { return null; }
  if (buf.length < 28) return null;
  const version = buf.readBigInt64LE(0);
  const deletedAt = Number(buf.readBigUInt64LE(16) / 10000n) - FILETIME_EPOCH_MS;
  let original: string;
  if (version === 2n) {
    const chars = buf.readInt32LE(24);
    if (chars <= 0 || 28 + chars * 2 > buf.length) return null;
    original = buf.toString('utf16le', 28, 28 + chars * 2);
  } else if (version === 1n) {
    original = buf.toString('utf16le', 24, Math.min(buf.length, 24 + V1_PATH_BYTES));
  } else return null;
  const end = original.indexOf('\0');
  return { original: end === -1 ? original : original.slice(0, end), deletedAt };
}

function binRecordOf(binPath: string) {
  const name = path.basename(binPath);
  return isWindowsBinPath(binPath) && /^\$R/i.test(name) ? path.join(path.dirname(binPath), '$I' + name.slice(2)) : null;
}

function macTrashDir(filePath: string, host: BinHost) {
  const volume = /^\/Volumes\/[^/]+/.exec(filePath);
  return volume ? path.posix.join(volume[0], '.Trashes', String(host.uid)) : path.posix.join(host.home, '.Trash');
}

function findInMacTrash(dir: string, filePath: string, before: fs.Stats) {
  const ext = path.extname(filePath);
  const stem = path.basename(filePath, ext).normalize('NFC');
  let best: { file: string, changedAt: number } | null = null;
  for (const name of readDir(dir)) {
    if (path.extname(name) !== ext) continue;
    const nameStem = path.basename(name, ext).normalize('NFC');
    if (nameStem !== stem && !nameStem.startsWith(stem + ' ')) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch (_) { continue; }
    if (!st.isFile() || st.size !== before.size || st.mtimeMs !== before.mtimeMs) continue;
    if (!best || st.ctimeMs > best.changedAt) best = { file, changedAt: st.ctimeMs };
  }
  return best ? best.file : null;
}

async function recycleOnMac(filePath: string, trashItem: (p: string) => Promise<void>, host: BinHost): Promise<Recycled> {
  let before: fs.Stats;
  try { before = fs.statSync(filePath); } catch (_) { return { recycled: false }; }
  try { await trashItem(filePath); } catch (_) { return { recycled: false }; }
  if (fs.existsSync(filePath)) return { recycled: false };
  return { recycled: true, from: filePath, binPath: findInMacTrash(macTrashDir(filePath, host), filePath, before) };
}

function findInBin(filePath: string, since: number) {
  const root = path.parse(filePath).root;
  const bin = path.join(root, '$Recycle.Bin');
  const key = F.ownFolderKey(filePath);
  const ext = path.extname(filePath).toLowerCase();
  let best: { binPath: string, deletedAt: number } | null = null;
  for (const owner of readDir(bin)) {
    const dir = path.join(bin, owner);
    for (const name of readDir(dir)) {
      if (!name.startsWith('$I') || path.extname(name).toLowerCase() !== ext) continue;
      const record = readBinRecord(path.join(dir, name));
      if (!record || record.deletedAt < since - CLOCK_SLACK_MS || F.ownFolderKey(record.original) !== key) continue;
      if (!best || record.deletedAt > best.deletedAt) best = { binPath: path.join(dir, '$R' + name.slice(2)), deletedAt: record.deletedAt };
    }
  }
  return best && fs.existsSync(best.binPath) ? best.binPath : null;
}

async function recycle(filePath: string, trashItem: (p: string) => Promise<void>, host: BinHost = thisHost()): Promise<Recycled> {
  if (host.platform === 'darwin') return recycleOnMac(filePath, trashItem, host);
  const root = path.parse(filePath).root;
  if (host.platform !== 'win32' || !/^[a-z]:\\$/i.test(root) || !fs.existsSync(path.join(root, '$Recycle.Bin'))) return { recycled: false };
  const since = Date.now();
  try { await trashItem(filePath); } catch (_) { return { recycled: false }; }
  if (fs.existsSync(filePath)) return { recycled: false };
  return { recycled: true, from: filePath, binPath: findInBin(filePath, since) };
}

function forgetBinRecord(binPath: string) {
  const record = binRecordOf(binPath);
  if (record) fs.rmSync(record, { force: true });
}

function restoreFromBin(binPath: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(binPath, to);
  forgetBinRecord(binPath);
}

function binReachable(binPath: string) {
  try { fs.opendirSync(path.dirname(binPath)).closeSync(); return true; } catch (_) { return false; }
}

function removeFromBin(binPath: string) {
  fs.rmSync(binPath, { force: true, recursive: true });
  forgetBinRecord(binPath);
}

export { recycle, restoreFromBin, removeFromBin, forgetBinRecord, readBinRecord, binRecordOf, binReachable, macTrashDir, findInMacTrash };
export type { Recycled, BinHost };
