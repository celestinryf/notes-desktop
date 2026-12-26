import fs from 'node:fs';

export function sameEntry(a: string, b: string) {
  try {
    const x = fs.statSync(a, { bigint: true });
    const y = fs.statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch (_) { return false; }
}
