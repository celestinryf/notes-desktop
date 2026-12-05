import fs from 'node:fs';
import path from 'node:path';

interface ReleaseCheckResult {
  isUpdateAvailable: boolean;
  updateInfo: { version: string; files: readonly { url: string; sha512: string; size?: number }[] };
  downloadPromise?: Promise<unknown> | null;
}

interface ReleaseClient {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  currentVersion: { version: string };
  checkForUpdates(): Promise<ReleaseCheckResult | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

type ReleaseCheck =
  | { state: 'unknown' }
  | { state: 'current'; version: string }
  | { state: 'downloading'; running: string; target: string }
  | { state: 'ready'; running: string; target: string }
  | { state: 'available'; running: string; target: string }
  | { state: 'error'; error: string };

type ApplyKind = 'restart' | 'download';

interface ReleaseStatus { state: 'unknown' | 'current' | 'behind' | 'error'; message: string; failed: boolean; apply: ApplyKind }

const RELEASES_URL = 'https://github.com/celestinryf/notes-desktop/releases/latest';
const START_HIDDEN_FILE = 'start-hidden-once';

function markStartHidden(dataDir: string) {
  fs.writeFileSync(path.join(dataDir, START_HIDDEN_FILE), '');
}

function takeStartHidden(dataDir: string): boolean {
  try { fs.unlinkSync(path.join(dataDir, START_HIDDEN_FILE)); return true; } catch (_) { return false; }
}

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

class ReleaseUpdater {
  private readonly client: ReleaseClient;
  private readonly openUrl: (url: string) => unknown;
  private last: ReleaseCheck = { state: 'unknown' };
  readonly installsInPlace: boolean;

  constructor(opts: { client: ReleaseClient; installsInPlace: boolean; openUrl: (url: string) => unknown }) {
    this.client = opts.client;
    this.openUrl = opts.openUrl;
    this.installsInPlace = opts.installsInPlace;
    this.client.autoDownload = this.installsInPlace;
    this.client.autoInstallOnAppQuit = this.installsInPlace;
  }

  get running() { return this.client.currentVersion.version; }

  current(): ReleaseCheck { return this.last; }

  async check(): Promise<ReleaseCheck> {
    if (this.last.state === 'ready' || this.last.state === 'downloading') return this.last;
    const running = this.running;
    let result: ReleaseCheckResult | null;
    try { result = await this.client.checkForUpdates(); } catch (err) { return this.remember({ state: 'error', error: errorText(err) }); }
    if (!result || !result.isUpdateAvailable) return this.remember({ state: 'current', version: running });
    const target = result.updateInfo.version;
    if (!this.installsInPlace) return this.remember({ state: 'available', running, target });
    if (!result.downloadPromise) return this.remember({ state: 'error', error: 'the download of ' + target + ' did not start' });
    this.remember({ state: 'downloading', running, target });
    try { await result.downloadPromise; } catch (err) { return this.remember({ state: 'error', error: 'the download of ' + target + ' failed: ' + errorText(err) }); }
    return this.remember({ state: 'ready', running, target });
  }

  pending(): string | null {
    return this.last.state === 'ready' || this.last.state === 'available' ? this.last.target : null;
  }

  apply(): { ok: boolean; error: string | null } {
    const last = this.last;
    if (last.state === 'available') { this.openUrl(RELEASES_URL); return { ok: true, error: null }; }
    if (last.state !== 'ready') return { ok: false, error: describeRelease(last, false) };
    this.client.quitAndInstall(true, true);
    return { ok: true, error: null };
  }

  status(auto: boolean): ReleaseStatus {
    const last = this.last;
    const apply: ApplyKind = this.installsInPlace ? 'restart' : 'download';
    const message = describeRelease(last, auto);
    switch (last.state) {
      case 'ready': case 'available': return { state: 'behind', message, failed: false, apply };
      case 'downloading': case 'current': return { state: 'current', message, failed: false, apply };
      case 'error': return { state: 'error', message, failed: false, apply };
      case 'unknown': return { state: 'unknown', message, failed: false, apply };
    }
  }

  private remember(check: ReleaseCheck) {
    this.last = check;
    return check;
  }
}

function describeRelease(check: ReleaseCheck, auto: boolean): string {
  switch (check.state) {
    case 'unknown': return 'Notes has not checked for updates yet.';
    case 'current': return 'Notes ' + check.version + ' is the latest version.';
    case 'downloading': return 'Notes ' + check.target + ' is downloading.';
    case 'ready': return 'Notes ' + check.target + ' is ready to install.' + (auto ? ' It restarts on its own while hidden.' : ' Restart when you are ready.');
    case 'available': return 'Notes ' + check.target + ' is out (you have ' + check.running + '). Download it from GitHub and drag it into Applications.';
    case 'error': return 'Could not check for updates: ' + check.error;
  }
}

export type { ReleaseClient, ReleaseCheckResult, ReleaseCheck, ReleaseStatus, ApplyKind };
export { ReleaseUpdater, describeRelease, markStartHidden, takeStartHidden, RELEASES_URL, START_HIDDEN_FILE };
