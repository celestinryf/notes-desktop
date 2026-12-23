import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from './shared/helpers.mts';

const NATIVE_LOCK_FILE = 'notes-native.lock';
const NATIVE_HOLDS_MESSAGE = 'The new Notes app is open on these notes. Quit it first, then start Notes again.';

type Checks = { ownPid?: number; probe?: (pid: number) => unknown; read?: (file: string) => string };

const codeOf = (err: unknown) => (isRecord(err) && typeof err.code === 'string' ? err.code : null);

function alive(pid: number, probe: (pid: number) => unknown) {
  try { probe(pid); return true; } catch (err) { return codeOf(err) === 'EPERM'; }
}

function nativeHoldsLibrary(dataDir: string, checks?: Checks) {
  const read = checks?.read ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  let text: string;
  try { text = read(path.join(dataDir, NATIVE_LOCK_FILE)); } catch (err) { return codeOf(err) === 'EBUSY'; }
  let data: unknown;
  try { data = JSON.parse(text); } catch (_) { return false; }
  if (!isRecord(data) || typeof data.pid !== 'number' || !Number.isInteger(data.pid) || data.pid <= 0) return false;
  if (data.pid === (checks?.ownPid ?? process.pid)) return false;
  return alive(data.pid, checks?.probe ?? ((pid) => process.kill(pid, 0)));
}

function startUnlessNativeHolds(dataDir: string, how: { start: () => void; refuse: (message: string) => void }) {
  if (nativeHoldsLibrary(dataDir)) how.refuse(NATIVE_HOLDS_MESSAGE);
  else how.start();
}

export { nativeHoldsLibrary, startUnlessNativeHolds, NATIVE_LOCK_FILE, NATIVE_HOLDS_MESSAGE };
