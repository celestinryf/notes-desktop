import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { execFile, spawn } from 'node:child_process';
import type { ReleaseClient, ReleaseCheckResult } from './release-update.mts';

interface FeedFile { url: string; sha512: string; size?: number }
interface FeedInfo { version: string; files: readonly FeedFile[] }
type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }>;
type Runner = (file: string, args: string[]) => Promise<void>;
type Launcher = (script: string, args: string[]) => void;

interface MacInstallerOptions {
  execPath: string;
  arch: string;
  workDir: string;
  pid: number;
  quit: () => void;
  fetch?: Fetcher;
  run?: Runner;
  launch?: Launcher;
  assetUrl?: (version: string, file: string) => string;
}

const STAGE_DIR = 'staged';
const SWAP_SCRIPT = 'swap.sh';
const QUARANTINE = 'com.apple.quarantine';

const SWAP_SCRIPT_TEXT = [
  '#!/bin/bash',
  'pid="$1"; staged="$2"; app="$3"',
  'for _ in $(seq 1 300); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done',
  'old="$app.replaced"',
  'rm -rf "$old"',
  'if mv "$app" "$old"; then',
  '  if mv "$staged" "$app"; then rm -rf "$old"; else mv "$old" "$app"; fi',
  'fi',
  'open "$app"',
  '',
].join('\n');

function releaseAssetUrl(version: string, file: string) {
  return 'https://github.com/celestinryf/notes-desktop/releases/download/v' + encodeURIComponent(version) + '/' + encodeURIComponent(file);
}

function zipFor(files: readonly FeedFile[], arch: string): FeedFile | null {
  return files.find((f) => f.url.endsWith('-mac-' + arch + '.zip')) || null;
}

function bundleOf(execPath: string): string | null {
  const bundle = path.resolve(execPath, '..', '..', '..');
  return bundle.endsWith('.app') && path.basename(path.dirname(execPath)) === 'MacOS' ? bundle : null;
}

function replaceBlockedBy(bundle: string, access: (p: string, mode: number) => void = fs.accessSync): string | null {
  if (bundle.startsWith('/Volumes/')) return 'Notes is running from the disk image; drag it into Applications first';
  if (bundle.includes('/AppTranslocation/')) return 'macOS is running Notes from a temporary copy; move it into Applications and open it from there';
  try { access(bundle, fs.constants.W_OK); access(path.dirname(bundle), fs.constants.W_OK); } catch (_) { return 'Notes cannot write to ' + path.dirname(bundle); }
  return null;
}

function bundleVersion(appDir: string): string | null {
  let plist: string;
  try { plist = fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8'); } catch (_) { return null; }
  const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
  return m ? m[1] : null;
}

function sha512Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('base64')));
  });
}

async function saveStream(body: ReadableStream<Uint8Array>, file: string) {
  const out = fs.createWriteStream(file);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!out.write(value)) await once(out, 'drain');
    }
  } finally {
    out.end();
    await finished(out);
  }
}

function defaultRun(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5 * 60 * 1000 }, (err, _stdout, stderr) => (err ? reject(new Error(file + ' failed: ' + (String(stderr).trim() || err.message))) : resolve()));
  });
}

function defaultLaunch(script: string, args: string[]) {
  const child = spawn('/bin/bash', [script, ...args], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

class MacZipInstaller {
  readonly bundle: string | null;
  private readonly opts: MacInstallerOptions;
  private readonly fetchFn: Fetcher;
  private readonly run: Runner;
  private readonly launch: Launcher;
  private readonly assetUrl: (version: string, file: string) => string;
  private staged: string | null = null;

  constructor(opts: MacInstallerOptions) {
    this.opts = opts;
    this.bundle = bundleOf(opts.execPath);
    this.fetchFn = opts.fetch || fetch;
    this.run = opts.run || defaultRun;
    this.launch = opts.launch || defaultLaunch;
    this.assetUrl = opts.assetUrl || releaseAssetUrl;
  }

  blockedBy(): string | null {
    return this.bundle ? replaceBlockedBy(this.bundle) : 'Notes is not running from an app bundle';
  }

  async prepare(info: FeedInfo): Promise<string> {
    const file = zipFor(info.files, this.opts.arch);
    if (!file) throw new Error('the release has no Mac zip for ' + this.opts.arch);
    this.staged = null;
    fs.rmSync(this.opts.workDir, { recursive: true, force: true });
    fs.mkdirSync(this.opts.workDir, { recursive: true });
    const zip = path.join(this.opts.workDir, path.basename(file.url));
    const res = await this.fetchFn(this.assetUrl(info.version, file.url));
    if (!res.ok || !res.body) throw new Error('downloading ' + file.url + ' failed (HTTP ' + res.status + ')');
    await saveStream(res.body, zip);
    if (file.size !== undefined && fs.statSync(zip).size !== file.size) throw new Error('the download of ' + file.url + ' is incomplete');
    if (await sha512Of(zip) !== file.sha512) throw new Error('the download of ' + file.url + ' does not match its checksum');
    const stageDir = path.join(this.opts.workDir, STAGE_DIR);
    await this.run('ditto', ['-x', '-k', zip, stageDir]);
    fs.rmSync(zip, { force: true });
    const app = path.join(stageDir, 'Notes.app');
    const version = bundleVersion(app);
    if (version !== info.version) throw new Error('the downloaded Notes is version ' + (version || 'unknown') + ', not ' + info.version);
    await this.run('xattr', ['-dr', QUARANTINE, app]).catch(() => {});
    this.staged = app;
    return app;
  }

  install() {
    if (!this.staged || !this.bundle) throw new Error('no update is ready to install');
    const script = path.join(this.opts.workDir, SWAP_SCRIPT);
    fs.writeFileSync(script, SWAP_SCRIPT_TEXT, { mode: 0o755 });
    this.launch(script, [String(this.opts.pid), this.staged, this.bundle]);
    this.opts.quit();
  }
}

function macReleaseClient(inner: ReleaseClient, installer: MacZipInstaller): ReleaseClient {
  inner.autoDownload = false;
  inner.autoInstallOnAppQuit = false;
  return {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    get currentVersion() { return inner.currentVersion; },
    async checkForUpdates(): Promise<ReleaseCheckResult | null> {
      const result = await inner.checkForUpdates();
      if (!result || !result.isUpdateAvailable) return result;
      return { isUpdateAvailable: true, updateInfo: result.updateInfo, downloadPromise: installer.prepare(result.updateInfo) };
    },
    quitAndInstall() { installer.install(); },
  };
}

export type { FeedFile, FeedInfo, MacInstallerOptions };
export { MacZipInstaller, macReleaseClient, releaseAssetUrl, zipFor, bundleOf, replaceBlockedBy, bundleVersion, sha512Of, SWAP_SCRIPT_TEXT, QUARANTINE };
