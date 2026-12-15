import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { run } from './git-run.mts';
import { gitBinary } from './git-binary.mts';
import { WORD_EXT, SHEET_EXT, IMAGE_EXT, ZIP_DOC_EXT } from './shared/helpers.mts';

const PLAIN_TEXT_WORD_EXT = new Set(['rtf']);
const LFS_EXTS = Array.from(new Set([
  ...WORD_EXT, ...SHEET_EXT, ...IMAGE_EXT, ...ZIP_DOC_EXT,
  'pdf', 'ppt', 'pptx', 'pptm', 'odp', 'pages', 'numbers',
  'heic', 'heif', 'tif', 'tiff', 'psd',
  'mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aac', 'weba', 'webm', 'mp4', 'm4v', 'mov', 'mkv', 'avi',
  '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'iso',
  'sqlite', 'db', 'woff', 'woff2', 'ttf', 'otf', 'exe', 'dll', 'dmg', 'msi', 'jar', 'bin',
])).filter((ext) => !PLAIN_TEXT_WORD_EXT.has(ext)).sort();
const LFS_EXT_SET = new Set(LFS_EXTS);

const POINTER_HEAD = 'version https://git-lfs.github.com/spec/v1\n';
const POINTER_MAX_BYTES = 200;
const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)\n$/;
const LFS_TIMEOUT_MS = 30 * 60 * 1000;

const anyCase = (ext: string) => Array.from(ext, (c) => (c.toLowerCase() === c.toUpperCase() ? c : '[' + c.toLowerCase() + c.toUpperCase() + ']')).join('');

const LFS_ATTRIBUTES = LFS_EXTS.map((ext) => '*.' + anyCase(ext) + ' filter=lfs diff=lfs merge=lfs -text').join('\n') + '\n';

function isLfsPath(rel: string) {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot >= 0 && LFS_EXT_SET.has(name.slice(dot + 1).toLowerCase());
}

function pointerText(sha256: string, size: number) {
  return POINTER_HEAD + 'oid sha256:' + sha256 + '\nsize ' + size + '\n';
}

function parsePointer(data: Buffer): { sha256: string, size: number } | null {
  if (data.length > POINTER_MAX_BYTES) return null;
  const m = POINTER.exec(data.toString('utf8'));
  return m ? { sha256: m[1], size: Number(m[2]) } : null;
}

function blobId(content: string | Buffer) {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return crypto.createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

async function lfsBlobIdOf(file: string) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    hash.update(bytes);
  }
  return blobId(pointerText(hash.digest('hex'), size));
}

async function findLfs(dir: string): Promise<string | null> {
  const exec = await run(['--exec-path'], dir);
  if (exec.ok) {
    const bundled = path.join(exec.stdout.trim(), process.platform === 'win32' ? 'git-lfs.exe' : 'git-lfs');
    if (fs.existsSync(bundled)) return bundled;
  }
  return (await run(['lfs', 'version'], dir)).ok ? 'git-lfs' : null;
}

const quoted = (program: string) => '"' + program.split(path.sep).join('/') + '"';

async function configureLfs(dir: string, gitDir: string, program: string) {
  const attributes = path.join(gitDir, 'info', 'attributes');
  let have: string | null = null;
  try { have = fs.readFileSync(attributes, 'utf8'); } catch (_) {  }
  if (have !== LFS_ATTRIBUTES) { fs.mkdirSync(path.dirname(attributes), { recursive: true }); fs.writeFileSync(attributes, LFS_ATTRIBUTES); }
  const settings: [string, string][] = [
    ['filter.lfs.clean', quoted(program) + ' clean -- %f'],
    ['filter.lfs.smudge', quoted(program) + ' smudge -- %f'],
    ['filter.lfs.process', quoted(program) + ' filter-process'],
    ['filter.lfs.required', 'true'],
    ['lfs.locksverify', 'false'],
  ];
  for (const [key, value] of settings) {
    const now = await run(['config', '--local', '--get', key], dir);
    if (now.ok && now.stdout.trim() === value) continue;
    const set = await run(['config', '--local', key, value], dir);
    if (!set.ok) return set;
  }
  return { ok: true as const };
}

function fetchLfs(dir: string, ref: string, env?: Record<string, string>) {
  return run(['lfs', 'fetch', 'origin', ref], dir, LFS_TIMEOUT_MS, undefined, env);
}

function pushLfs(dir: string, env?: Record<string, string>) {
  return run(['lfs', 'push', 'origin', 'HEAD'], dir, LFS_TIMEOUT_MS, undefined, env);
}

function smudgeInto(dir: string, program: string, pointer: Buffer, target: string, env?: Record<string, string>): Promise<boolean> {
  const wanted = parsePointer(pointer);
  if (!wanted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(program, ['smudge'], { cwd: dir, env: gitBinary(process.env, env).env, windowsHide: true });
    const out = fs.createWriteStream(target);
    const timer = setTimeout(() => child.kill(), LFS_TIMEOUT_MS);
    let exitCode: number | null = null, flushed = false, settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let size = -1;
      try { size = fs.statSync(target).size; } catch (_) {  }
      resolve(ok && size === wanted.size);
    };
    const maybeDone = () => { if (flushed && exitCode !== null) settle(exitCode === 0); };
    child.stdout.pipe(out);
    out.on('finish', () => { flushed = true; maybeDone(); });
    out.on('error', () => { child.kill(); settle(false); });
    child.on('error', () => { out.destroy(); settle(false); });
    child.on('close', (code) => { exitCode = code === null ? -1 : code; maybeDone(); });
    child.stdin.on('error', () => {});
    child.stdin.end(pointer);
  });
}

export { LFS_EXTS, LFS_ATTRIBUTES, isLfsPath, pointerText, parsePointer, blobId, lfsBlobIdOf, findLfs, configureLfs, fetchLfs, pushLfs, smudgeInto };
