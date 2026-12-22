'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { promisify } = require('util');
const { cleanEnv, SelfUpdater, installersFor } = require('../../src/self-update.mts');
const { git, sh, commitIn, makeRepos, switchToPnpm } = require('../helpers/git-repos');
const { tmpDir, cleanup } = require('../helpers/tmp');

const HELPER = path.join(__dirname, '..', '..', 'scripts', 'finish-update.js');
const { update, waitForExit, waitForIdle, processesUnder, readJob, installEnv } = require(HELPER);

const repos = () => makeRepos('notes-finishupdate-');
function fakeTool(dir, name, { fail, failOn } = {}) {
  const log = path.join(dir, name + '-calls.txt');
  const script = path.join(dir, name + '.js');
  const failing = fail ? 'true' : failOn ? 'process.argv.includes(' + JSON.stringify(failOn) + ')' : 'false';
  fs.writeFileSync(script, 'require("fs").appendFileSync(' + JSON.stringify(log) + ', process.argv.slice(2).join(" ") + "|" + (process.env.NODE_ENV || "") + "\\n"); if (' + failing + ') { console.error("' + name + ' ERR! boom"); process.exitCode = 1; }');
  return { tool: { file: process.execPath, args: [script] }, calls: () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch (_) { return []; } } };
}
function fakeElectron(root, exe, { fail } = {}) {
  const dir = path.join(root, 'node_modules', 'electron');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"electron"}');
  const calls = path.join(root, 'electron-installs.txt');
  const body = 'require("fs").appendFileSync(' + JSON.stringify(calls) + ', "x");';
  fs.writeFileSync(path.join(dir, 'install.js'), body + (fail
    ? 'console.error("electron download failed"); process.exitCode = 1;'
    : 'require("fs").mkdirSync(require("path").dirname(' + JSON.stringify(exe) + '), { recursive: true }); require("fs").writeFileSync(' + JSON.stringify(exe) + ', "MZ");'));
  return { downloads: () => { try { return fs.readFileSync(calls, 'utf8').length; } catch (_) { return 0; } } };
}
const using = (tools) => installersFor(Object.assign({ npm: null, pnpm: null }, tools));
function job(r, extra) {
  return Object.assign({ pid: process.pid, root: r.checkout, dataDir: r.dataDir, from: r.first, target: 'x', git: { file: git.file, env: cleanEnv(git.env) }, installers: using({}), exe: process.execPath, args: [] }, extra || {});
}
const quiet = () => {};
const logOf = (r) => { try { return fs.readFileSync(path.join(r.dataDir, 'self-update.log'), 'utf8'); } catch (_) { return ''; } };
const resultOf = (r) => JSON.parse(fs.readFileSync(path.join(r.dataDir, 'self-update.json'), 'utf8'));
const INSTALL = 'install --no-audit --no-fund --no-progress --loglevel=error|';
const OFFLINE = 'install --no-audit --no-fund --no-progress --loglevel=error --prefer-offline|';
const PNPM_INSTALL = 'install --frozen-lockfile --loglevel=error|';
const fastEnv = () => Object.assign({}, process.env, { NOTES_UPDATE_EXIT_WAIT_MS: '300', NOTES_UPDATE_SETTLE_MS: '50', NOTES_UPDATE_LOCK_RETRY_MS: '50', NOTES_UPDATE_HEALTH_MS: '15000', NOTES_UPDATE_HEALTH_QUIET_MS: '300', NOTES_UPDATE_TEST: '1' });
const waitingEnv = () => Object.assign(fastEnv(), { NOTES_UPDATE_EXIT_WAIT_MS: '20000' });
const runHelper = (jobFile, opts) => promisify(execFile)(process.execPath, [HELPER, jobFile], Object.assign({ encoding: 'utf8', env: fastEnv() }, opts));
const startMarker = (r, name) => ({ marker: path.join(r.base, name), args: ['-e', 'require("fs").writeFileSync(process.argv[1], process.cwd())', path.join(r.base, name)] });
async function waitForFile(file) {
  for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((res) => setTimeout(res, 100));
  return fs.existsSync(file);
}

test.after(cleanup);

test('update fast-forwards the checkout when the packages did not change', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const res = await update(job(r, { target }), quiet);
  assert.deepEqual(res, { at: res.at, from: r.first, target, to: target, ok: true, error: null, transient: false, installed: false });
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), target);
});

test('update runs npm install when the lock file changed, with NODE_ENV and npm_config_* cleared', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const npm = fakeTool(r.base, 'npm');
  process.env.NODE_ENV = 'production';
  try {
    const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
    assert.equal(res.ok, true);
    assert.equal(res.installed, true);
    assert.equal(res.to, target);
    assert.deepEqual(npm.calls(), [INSTALL]);
  } finally { delete process.env.NODE_ENV; }
});

test('update installs when the checkout was already pulled by someone else but Notes ran an older lock file', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  sh(['pull', '-q', '--ff-only', 'origin', 'main'], r.checkout);
  const npm = fakeTool(r.base, 'npm');
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
  assert.equal(res.ok, true);
  assert.equal(res.installed, true);
  assert.deepEqual(npm.calls(), [INSTALL]);
});

test('update installs and does not touch a dirty tree when the checkout already has the target', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  sh(['pull', '-q', '--ff-only', 'origin', 'main'], r.checkout);
  fs.writeFileSync(path.join(r.checkout, 'a.txt'), 'edited');
  sh(['add', 'a.txt'], r.checkout);
  const npm = fakeTool(r.base, 'npm');
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
  assert.equal(res.ok, true);
  assert.equal(res.installed, true);
  assert.equal(res.to, target);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'a.txt'), 'utf8'), 'edited');
});

test('update rolls the checkout back and restores the packages when npm install fails, naming the target it attempted', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const npm = fakeTool(r.base, 'npm', { fail: true });
  const lines = [];
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), (l) => lines.push(l));
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /npm install failed: npm ERR! boom/);
  assert.equal(res.target, target);
  assert.equal(res.to, r.first);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'package-lock.json'), 'utf8'), '{"v":1}');
  assert.deepEqual(npm.calls(), [INSTALL, OFFLINE, INSTALL], 'install for the update, then --prefer-offline and a plain install to restore the old packages');
  assert.ok(lines.some((l) => /rolled the checkout back/.test(l)), lines.join('\n'));
  fs.writeFileSync(path.join(r.dataDir, 'self-update.json'), JSON.stringify(res));
  assert.equal(new SelfUpdater({ root: r.checkout, dataDir: r.dataDir, git: () => {} }).failedFor(target), true, 'the target is not retried on its own');
});

test('update does not roll back a pull someone else made when the install fails', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  sh(['pull', '-q', '--ff-only', 'origin', 'main'], r.checkout);
  const npm = fakeTool(r.base, 'npm', { fail: true });
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
  assert.equal(res.ok, false);
  assert.equal(res.to, target);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), target);
  assert.equal(npm.calls().length, 1, 'no restore install for a checkout this helper did not move');
});

test('update refuses a package change without npm and rolls back', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const res = await update(job(r, { target }), quiet);
  assert.equal(res.ok, false);
  assert.match(res.error, /npm is not available/);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
});

test('update runs pnpm install with a frozen lock file once the pulled tree has pnpm-lock.yaml, and leaves npm alone', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const npm = fakeTool(r.base, 'npm');
  const pnpm = fakeTool(r.base, 'pnpm');
  const lines = [];
  process.env.NODE_ENV = 'production';
  try {
    const res = await update(job(r, { target, installers: using({ npm: npm.tool, pnpm: pnpm.tool }) }), (l) => lines.push(l));
    assert.equal(res.ok, true);
    assert.equal(res.installed, true);
    assert.equal(res.to, target);
    assert.deepEqual(pnpm.calls(), [PNPM_INSTALL], 'NODE_ENV is cleared, so pnpm keeps the dev dependencies Electron lives in');
    assert.deepEqual(npm.calls(), []);
    assert.ok(lines.some((l) => /running pnpm install/.test(l)), lines.join('\n'));
  } finally { delete process.env.NODE_ENV; }
});

test('update runs pnpm, not npm, for a later change to pnpm-lock.yaml', async () => {
  const r = repos();
  const switched = switchToPnpm(r.upstream);
  sh(['pull', '-q', '--ff-only', 'origin', 'main'], r.checkout);
  const target = commitIn(r.upstream, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nv: 2\n", 'deps');
  const npm = fakeTool(r.base, 'npm');
  const pnpm = fakeTool(r.base, 'pnpm');
  const res = await update(job(r, { from: switched, target, installers: using({ npm: npm.tool, pnpm: pnpm.tool }) }), quiet);
  assert.equal(res.ok, true);
  assert.deepEqual(pnpm.calls(), [PNPM_INSTALL]);
  assert.deepEqual(npm.calls(), []);
});

test('a failed pnpm install on the switch rolls back to the npm tree and restores its packages with npm', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const npm = fakeTool(r.base, 'npm');
  const pnpm = fakeTool(r.base, 'pnpm', { fail: true });
  const res = await update(job(r, { target, installers: using({ npm: npm.tool, pnpm: pnpm.tool }) }), quiet);
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /pnpm install failed: pnpm ERR! boom/);
  assert.equal(res.to, r.first);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'package-lock.json'), 'utf8'), '{"v":1}');
  assert.equal(fs.existsSync(path.join(r.checkout, 'pnpm-lock.yaml')), false);
  assert.equal(pnpm.calls().length, 1);
  assert.deepEqual(npm.calls(), [OFFLINE]);
});

test('the switch without pnpm rolls back, installs nothing and names pnpm', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const npm = fakeTool(r.base, 'npm');
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /the packages changed and pnpm is not available/);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.deepEqual(npm.calls(), [], 'nothing was installed, so nothing is restored');
});

test('update downloads Electron again when the install leaves its binary missing, as the first pnpm install does', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const pnpm = fakeTool(r.base, 'pnpm');
  const exe = path.join(r.checkout, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electron = fakeElectron(r.checkout, exe);
  const lines = [];
  const res = await update(job(r, { target, exe, installers: using({ pnpm: pnpm.tool }) }), (l) => lines.push(l));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.installed, true);
  assert.equal(fs.existsSync(exe), true);
  assert.equal(electron.downloads(), 1);
  assert.ok(lines.some((l) => /electron\.exe is missing after pnpm install, downloading Electron/.test(l)), lines.join('\n'));
});

test('update leaves Electron alone when its binary survived the install', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const pnpm = fakeTool(r.base, 'pnpm');
  const exe = path.join(r.checkout, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electron = fakeElectron(r.checkout, exe);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'MZ');
  const res = await update(job(r, { target, exe, installers: using({ pnpm: pnpm.tool }) }), quiet);
  assert.equal(res.ok, true);
  assert.equal(electron.downloads(), 0);
});

test('a failed Electron download counts as a failed install: one retry, then the roll back', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const pnpm = fakeTool(r.base, 'pnpm');
  const exe = path.join(r.checkout, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electron = fakeElectron(r.checkout, exe, { fail: true });
  process.env.NOTES_UPDATE_SETTLE_MS = '50';
  try {
    const res = await update(job(r, { target, exe, installers: using({ pnpm: pnpm.tool }) }), quiet);
    assert.equal(res.ok, false);
    assert.match(res.error, /pnpm install failed: electron download failed/);
    assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
    assert.equal(pnpm.calls().length, 2);
    assert.equal(electron.downloads(), 2);
  } finally { delete process.env.NOTES_UPDATE_SETTLE_MS; }
});

test('update fails plainly when Electron is missing and not installed at all', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const pnpm = fakeTool(r.base, 'pnpm');
  const exe = path.join(r.checkout, 'node_modules', 'electron', 'dist', 'electron.exe');
  process.env.NOTES_UPDATE_SETTLE_MS = '50';
  try {
    const res = await update(job(r, { target, exe, installers: using({ pnpm: pnpm.tool }) }), quiet);
    assert.equal(res.ok, false);
    assert.match(res.error, /Electron is not installed in /);
    assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  } finally { delete process.env.NOTES_UPDATE_SETTLE_MS; }
});

test('update rolls back a package change that leaves the tree without a lock file', async () => {
  const r = repos();
  sh(['rm', '-q', 'package-lock.json'], r.upstream);
  sh(['commit', '-q', '-m', 'no lock'], r.upstream);
  const target = sh(['rev-parse', 'HEAD'], r.upstream);
  const npm = fakeTool(r.base, 'npm');
  const res = await update(job(r, { target, installers: using({ npm: npm.tool }) }), quiet);
  assert.equal(res.ok, false);
  assert.match(res.error, /the checkout has no lock file/);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.deepEqual(npm.calls(), []);
});

test('update refuses a checkout that became dirty since the check, and leaves the edit alone', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  fs.writeFileSync(path.join(r.checkout, 'package-lock.json'), '{"v":"mine"}');
  const res = await update(job(r, { target }), quiet);
  assert.equal(res.ok, false);
  assert.match(res.error, /unsaved changes: .*package-lock\.json/);
  assert.equal(res.transient, true, 'an edit in the checkout is temporary');
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'package-lock.json'), 'utf8'), '{"v":"mine"}');
});

test('update reports local commits as a permanent failure, before any pull, and leaves the checkout alone', async () => {
  const r = repos();
  commitIn(r.upstream, 'a.txt', 'a');
  const mine = commitIn(r.checkout, 'mine.txt', 'mine');
  const res = await update(job(r, { from: mine }), quiet);
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /commits that are not on origin\/main/);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), mine);
});

test('update waits out another git process holding index.lock, and reports a lock that never clears as transient', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const lock = path.join(r.checkout, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  process.env.NOTES_UPDATE_LOCK_RETRY_MS = '50';
  try {
    const stuck = await update(job(r, { target }), quiet);
    assert.equal(stuck.ok, false);
    assert.equal(stuck.transient, true, stuck.error);
    assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  } finally { delete process.env.NOTES_UPDATE_LOCK_RETRY_MS; fs.unlinkSync(lock); }
});

test('update reports an unreachable origin as transient', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  sh(['fetch', '-q', 'origin'], r.checkout);
  fs.rmSync(r.upstream, { recursive: true, force: true });
  const res = await update(job(r, { target }), quiet);
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /pull failed/);
});

test('waitForExit resolves when the process is gone and times out while it lives', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'], { stdio: 'ignore' });
  assert.equal(await waitForExit(child.pid, 100), false);
  assert.equal(await waitForExit(child.pid, 5000), true);
  assert.equal(await waitForExit(child.pid, 100), true, 'a pid that is gone resolves at once');
});

test('installEnv drops NODE_ENV, npm_config_*, pnpm_config_* and ELECTRON_RUN_AS_NODE', () => {
  const saved = { ...process.env };
  Object.assign(process.env, { NODE_ENV: 'production', npm_config_omit: 'dev', PNPM_CONFIG_PROD: 'true', pnpm_config_frozen_lockfile: 'false', ELECTRON_RUN_AS_NODE: '1', KEEP_ME: 'yes' });
  try {
    const env = installEnv();
    assert.equal(env.NODE_ENV, undefined);
    assert.equal(env.npm_config_omit, undefined);
    assert.equal(env.PNPM_CONFIG_PROD, undefined);
    assert.equal(env.pnpm_config_frozen_lockfile, undefined);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.KEEP_ME, 'yes');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; }
});

test('readJob rejects a malformed job file', () => {
  const dir = tmpDir('notes-job-');
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, root: 'r' }));
  assert.throws(() => readJob(file), /missing dataDir/);
  fs.writeFileSync(file, JSON.stringify({ pid: '1', root: 'r', dataDir: 'd', from: 'a', target: 'b', exe: 'e', args: [], installers: [], git: { file: 'g' } }));
  assert.throws(() => readJob(file), /malformed/);
  fs.writeFileSync(file, JSON.stringify({ pid: 1, root: 'r', dataDir: 'd', from: 'a', target: 'b', exe: 'e', args: [], git: { file: 'g' } }));
  assert.throws(() => readJob(file), /malformed/, 'a job without installers');
});

function fakeApp(r, modes) {
  const script = path.join(r.base, 'fake-notes.js');
  const starts = path.join(r.base, 'starts.txt');
  fs.writeFileSync(script, [
    'const fs = require("fs");',
    'const path = require("path");',
    'const { execFileSync } = require("child_process");',
    'const modes = ' + JSON.stringify(modes || {}) + ';',
    'const head = execFileSync(' + JSON.stringify(git.file) + ', ["rev-parse", "HEAD"], { cwd: process.cwd(), env: Object.assign({}, process.env, ' + JSON.stringify(git.env || {}) + '), encoding: "utf8" }).trim();',
    'const mode = modes[head] || modes.default || "healthy";',
    'fs.appendFileSync(' + JSON.stringify(starts) + ', JSON.stringify({ pid: process.pid, head, mode, cwd: process.cwd() }) + "\\n");',
    'const health = (h) => fs.writeFileSync(path.join(' + JSON.stringify(r.dataDir) + ', "self-update-health.json"), JSON.stringify({ pid: process.pid, head: h, at: Date.now() }));',
    'if (mode === "healthy") { health(head); setTimeout(() => {}, 4000); }',
    'if (mode === "flash") health(head);',
    'if (mode === "wrong") { health("0".repeat(40)); setTimeout(() => {}, 4000); }',
    'if (mode === "hang") setTimeout(() => {}, 60000);',
    'if (mode === "dirty") fs.writeFileSync(path.join(process.cwd(), "a.txt"), "edited by the failed start");',
  ].join('\n'));
  return { args: [script], starts: () => { try { return fs.readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; } } };
}
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

async function runUpdate(r, target, modes, opts) {
  const app = fakeApp(r, modes);
  const waiter = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: 'ignore' });
  const jobFile = path.join(r.dataDir, 'self-update-job.json');
  fs.writeFileSync(jobFile, JSON.stringify(job(r, Object.assign({ pid: waiter.pid, target, args: app.args }, (opts && opts.job) || {}))));
  assert.equal((await runHelper(jobFile, { cwd: r.base, env: Object.assign(waitingEnv(), (opts && opts.env) || {}) })).stdout, '');
  return Object.assign(app, { jobFile });
}

test('the helper run as a script waits for the pid, updates, writes the result, starts the app in the checkout, keeps a clean start and removes the job', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, {});
  assert.equal(resultOf(r).ok, true, resultOf(r).error);
  assert.equal(resultOf(r).to, target);
  assert.equal(resultOf(r).rolledBack, undefined);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), target);
  const starts = app.starts();
  assert.equal(starts.length, 1, 'started once');
  assert.equal(starts[0].head, target);
  assert.equal(fs.realpathSync(starts[0].cwd), fs.realpathSync(r.checkout), 'the app starts in the checkout; macOS reports /var temp folders as /private/var');
  assert.equal(fs.existsSync(app.jobFile), false);
  assert.match(logOf(r), /waiting for pid \d+[\s\S]*checkout at [0-9a-f]{7}[\s\S]*started [\s\S]*Notes started cleanly on [0-9a-f]{7}/);
});

const rolledBackTo = (r, target, reason) => {
  const res = resultOf(r);
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.target, target);
  assert.equal(res.to, r.first);
  assert.match(res.error, reason);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
};

test('a new version that quits at once is rolled back, its packages restored, and the old version started', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const npm = fakeTool(r.base, 'npm');
  const app = await runUpdate(r, target, { [target]: 'exit' }, { job: { installers: using({ npm: npm.tool }) } });
  rolledBackTo(r, target, /^the new version did not start: Notes quit before it finished starting$/);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'package-lock.json'), 'utf8'), '{"v":1}');
  assert.deepEqual(npm.calls(), [INSTALL, OFFLINE], 'install for the update, then the restore, offline first');
  assert.deepEqual(app.starts().map((s) => [s.head, s.mode]), [[target, 'exit'], [r.first, 'healthy']]);
});

test('a new version that hangs without starting is ended and rolled back', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, { [target]: 'hang' }, { env: { NOTES_UPDATE_HEALTH_MS: '2000' } });
  rolledBackTo(r, target, /did not start: Notes did not finish starting within 2 seconds/);
  const [hung, old] = app.starts();
  assert.equal(hung.mode, 'hang');
  assert.equal(isAlive(hung.pid), false, 'the hung process was ended');
  assert.equal(old.head, r.first);
});

test('a new version that quits right after it reports a clean start is rolled back', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, { [target]: 'flash' }, { env: { NOTES_UPDATE_HEALTH_QUIET_MS: '1500' } });
  rolledBackTo(r, target, /did not start: Notes quit right after it started/);
  assert.deepEqual(app.starts().map((s) => s.head), [target, r.first]);
});

test('a clean-start file that names another commit counts as a failed start', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, { [target]: 'wrong' });
  rolledBackTo(r, target, new RegExp('did not start: Notes started 0000000 instead of ' + target.slice(0, 7)));
  assert.equal(isAlive(app.starts()[0].pid), false, 'the wrong start was ended');
});

test('when the old version fails its check too, there is no second roll back and the result names both failures', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, { default: 'exit' });
  rolledBackTo(r, target, /^the new version did not start: Notes quit before it finished starting; the old version did not start either: Notes quit before it finished starting$/);
  assert.deepEqual(app.starts().map((s) => s.head), [target, r.first], 'one start of each version');
  assert.equal(logOf(r).match(/rolled the checkout back/g).length, 1);
});

test('a roll back that git refuses leaves both errors in the result and still starts the app', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const app = await runUpdate(r, target, { [target]: 'dirty' });
  const res = resultOf(r);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, false);
  assert.equal(res.to, target);
  assert.match(res.error, /^the new version did not start: Notes quit before it finished starting; roll back failed: .+; Notes did not start either: /);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), target);
  assert.equal(fs.readFileSync(path.join(r.checkout, 'a.txt'), 'utf8'), 'edited by the failed start', 'the edit is left alone');
  assert.deepEqual(app.starts().map((s) => s.head), [target, target], 'the app is started again');
});

test('the restore after a failed start runs a plain install when the --prefer-offline install fails', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const npm = fakeTool(r.base, 'npm', { failOn: '--prefer-offline' });
  await runUpdate(r, target, { [target]: 'exit' }, { job: { installers: using({ npm: npm.tool }) } });
  rolledBackTo(r, target, /^the new version did not start: Notes quit before it finished starting$/);
  assert.deepEqual(npm.calls(), [INSTALL, OFFLINE, INSTALL]);
  assert.match(logOf(r), /npm install --prefer-offline failed, installing again[\s\S]*restored the packages of/);
});

test('in test mode the helper refuses a checkout outside the temp folder and touches nothing', async () => {
  const r = repos();
  const outside = path.resolve(__dirname, '..', '..');
  const jobFile = path.join(r.dataDir, 'self-update-job.json');
  fs.writeFileSync(jobFile, JSON.stringify(job(r, { root: outside, target: 'x' })));
  await assert.rejects(runHelper(jobFile, { cwd: r.base }), (err) => err.code === 2);
  assert.match(logOf(r), /refusing a test job whose checkout is outside the temp folder/);
  assert.equal(fs.existsSync(path.join(r.dataDir, 'self-update.json')), false);
  assert.equal(fs.existsSync(jobFile), true);
});

test('the helper starts the app again even when the update itself throws', async () => {
  const r = repos();
  const { marker, args } = startMarker(r, 'started.txt');
  const jobFile = path.join(r.dataDir, 'job.json');
  const waiter = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: 'ignore' });
  fs.writeFileSync(jobFile, JSON.stringify(job(r, { pid: waiter.pid, target: 'x', root: tmpDir('notes-not-a-repo-'), args })));
  await runHelper(jobFile, { env: waitingEnv() });
  assert.equal(resultOf(r).ok, false);
  assert.match(resultOf(r).error, /rev-parse failed/);
  assert.ok(await waitForFile(marker), 'Notes came back');
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
});

test('the helper gives up without touching the checkout when Notes does not exit, records that as transient, and starts the app anyway', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'a.txt', 'a');
  const { marker, args } = startMarker(r, 'started.txt');
  const jobFile = path.join(r.dataDir, 'job.json');
  fs.writeFileSync(jobFile, JSON.stringify(job(r, { pid: process.pid, target, args })));
  await runHelper(jobFile);
  assert.equal(resultOf(r).ok, false);
  assert.equal(resultOf(r).transient, true);
  assert.match(resultOf(r).error, /did not exit/);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.equal(fs.existsSync(jobFile), true, 'the job file stays for the log');
  assert.ok(await waitForFile(marker), 'a second copy exits on the single-instance lock');
});

test('the helper logs a bad job file next to it and exits non-zero', () => {
  const dir = tmpDir('notes-badjob-');
  const jobFile = path.join(dir, 'job.json');
  fs.writeFileSync(jobFile, '{"pid":1}');
  assert.throws(() => execFileSync(process.execPath, [HELPER, jobFile], { encoding: 'utf8', stdio: 'pipe' }));
  assert.match(fs.readFileSync(path.join(dir, 'self-update.log'), 'utf8'), /bad job file: job is missing root/);
});

function lockedOnce(dir, name) {
  const count = path.join(dir, name + '-count.txt');
  const script = path.join(dir, name + '-locked-once.js');
  fs.writeFileSync(script, [
    'const fs = require("fs");',
    'const n = fs.existsSync(' + JSON.stringify(count) + ') ? Number(fs.readFileSync(' + JSON.stringify(count) + ', "utf8")) : 0;',
    'fs.writeFileSync(' + JSON.stringify(count) + ', String(n + 1));',
    'if (n === 0) { console.error("failed to remove existing directory node_modules/electron prior to swap: Access is denied. (os error 5)"); process.exitCode = 1; }',
  ].join('\n'));
  return { tool: { file: process.execPath, args: [script] }, calls: () => { try { return Number(fs.readFileSync(count, 'utf8')); } catch (_) { return 0; } } };
}

test('an install that fails on a file in use is tried once more and the update goes through', async () => {
  const r = repos();
  const target = switchToPnpm(r.upstream);
  const pnpm = lockedOnce(r.base, 'pnpm');
  const lines = [];
  process.env.NOTES_UPDATE_SETTLE_MS = '50';
  try {
    const res = await update(job(r, { target, installers: using({ pnpm: pnpm.tool }) }), (l) => lines.push(l));
    assert.equal(res.ok, true, lines.join('\n'));
    assert.equal(res.installed, true);
    assert.equal(pnpm.calls(), 2);
    assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), target);
    assert.ok(lines.some((l) => /on a file in use, trying once more/.test(l)), lines.join('\n'));
  } finally { delete process.env.NOTES_UPDATE_SETTLE_MS; }
});

test('the roll back uses the git on PATH when the bundled git is gone', async () => {
  const r = repos();
  const target = commitIn(r.upstream, 'package-lock.json', '{"v":2}', 'deps');
  const npm = fakeTool(r.base, 'npm', { fail: true });
  const gone = path.join(r.base, 'no-such-git', 'git.exe');
  const lines = [];
  const res = await update(job(r, { target, git: { file: gone, env: {} }, installers: using({ npm: npm.tool }) }), (l) => lines.push(l));
  assert.equal(res.ok, false);
  assert.equal(res.to, r.first);
  assert.equal(sh(['rev-parse', 'HEAD'], r.checkout), r.first);
  assert.ok(lines.some((l) => /rolled the checkout back/.test(l)), lines.join('\n'));
});

test('waitForIdle waits while processes run from the checkout and logs them once', async () => {
  const seen = [[{ pid: 1, exe: 'a' }], [{ pid: 1, exe: 'a' }], []];
  const lines = [];
  assert.equal(await waitForIdle(async () => seen.shift(), 5000, (l) => lines.push(l)), true);
  assert.equal(seen.length, 0);
  assert.deepEqual(lines, ['waiting for 1 process(es) running from the checkout to exit']);
});

test('waitForIdle gives up after its limit and names what is still running', async () => {
  const lines = [];
  assert.equal(await waitForIdle(async () => [{ pid: 7, exe: 'D:/apps/electron.exe' }], 100, (l) => lines.push(l)), false);
  assert.equal(lines.at(-1), 'still running from the checkout: 7 D:/apps/electron.exe');
});

test('waitForIdle treats a failed process query as idle', async () => {
  assert.equal(await waitForIdle(async () => null, 100, quiet), true);
});

test('processesUnder finds this test process under its own folder and nothing under an empty one', { skip: process.platform !== 'win32' }, async () => {
  const mine = await processesUnder(path.dirname(process.execPath));
  assert.ok(mine.some((p) => p.pid === process.pid), JSON.stringify(mine));
  assert.deepEqual(await processesUnder(tmpDir('notes-idle-')), []);
  assert.deepEqual(await processesUnder(path.join(tmpDir('notes-idle-'), 'missing')), []);
});
