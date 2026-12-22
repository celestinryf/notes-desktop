'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const envMs = (name, fallback) => Number(process.env[name]) || fallback;
const LOCK_RETRIES = 5;
const PULL_TIMEOUT_MS = 120000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const HEALTH_FILE = 'self-update-health.json';
const END_WAIT_MS = 10000;

function readJob(file) {
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of ['root', 'dataDir', 'from', 'target', 'exe']) if (typeof job[k] !== 'string' || !job[k]) throw new Error('job is missing ' + k);
  if (typeof job.pid !== 'number' || !Array.isArray(job.args) || !Array.isArray(job.installers) || !job.git || typeof job.git.file !== 'string') throw new Error('job is malformed');
  return job;
}

function makeLog(dir) {
  const file = path.join(dir, 'self-update.log');
  return (line) => { try { fs.appendFileSync(file, new Date().toISOString() + ' ' + line + '\n'); } catch (_) {  } };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForExit(pid, maxMs) {
  const started = Date.now();
  while (alive(pid)) {
    if (Date.now() - started > maxMs) return false;
    await sleep(200);
  }
  return true;
}

const LOCKED_FILE = /Access is denied|EPERM|EBUSY|resource busy or locked/i;

function processesUnder(dir) {
  if (process.platform !== 'win32' || !fs.existsSync(dir)) return Promise.resolve([]);
  const prefix = path.resolve(dir).toLowerCase() + path.sep;
  const query = 'Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.ExecutablePath }';
  return runTool('powershell', ['-NoProfile', '-NonInteractive', '-Command', query], dir, process.env, 30000).then((res) => {
    if (!res.ok) return null;
    return res.stdout.split(/\r?\n/).map((line) => line.split('\t')).filter(([pid, exe]) => pid && exe && exe.toLowerCase().startsWith(prefix)).map(([pid, exe]) => ({ pid: Number(pid), exe }));
  });
}

async function waitForIdle(list, maxMs, log) {
  const started = Date.now();
  let told = false;
  for (;;) {
    const busy = await list();
    if (!busy || !busy.length) return true;
    if (Date.now() - started > maxMs) { log('still running from the checkout: ' + busy.map((p) => p.pid + ' ' + p.exe).join(', ')); return false; }
    if (!told) { log('waiting for ' + busy.length + ' process(es) running from the checkout to exit'); told = true; }
    await sleep(500);
  }
}

function runTool(file, args, cwd, env, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stderr || '').trim() || String(stdout || '').trim();
      resolve(err ? { ok: false, error: (text || err.message).split(/\r?\n/).slice(-3).join(' '), stdout: String(stdout || '') } : { ok: true, error: null, stdout: String(stdout || '') });
    });
  });
}

function installEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const key = k.toUpperCase();
    if (key === 'NODE_ENV' || key === 'ELECTRON_RUN_AS_NODE' || key.startsWith('NPM_CONFIG_') || key.startsWith('PNPM_CONFIG_')) continue;
    env[k] = v;
  }
  return env;
}

function result(job, fields) {
  return Object.assign({ at: Date.now(), from: job.from, target: job.target, to: job.from, ok: false, error: null, transient: false, installed: false }, fields);
}

function writeResult(job, res, log) {
  try { fs.writeFileSync(path.join(job.dataDir, 'self-update.json'), JSON.stringify(res)); }
  catch (err) { log('could not write self-update.json: ' + err.message); }
}

function startApp(job, log) {
  try {
    const child = spawn(job.exe, job.args, { cwd: job.root, detached: true, stdio: 'ignore', windowsHide: true, env: Object.assign({}, process.env) });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.on('error', (err) => { exited = true; log('start failed: ' + err.message); });
    child.unref();
    log('started ' + job.exe + ' ' + job.args.join(' '));
    return { pid: child.pid, exited: () => exited };
  } catch (err) {
    log('start failed: ' + err.message);
    return null;
  }
}

function healthFile(job) { return path.join(job.dataDir, HEALTH_FILE); }

function readHealth(job) {
  let data;
  try { data = JSON.parse(fs.readFileSync(healthFile(job), 'utf8')); } catch (_) { return null; }
  return data && typeof data === 'object' && typeof data.head === 'string' ? data : null;
}

async function watchStart(job, started, head) {
  if (!started || !started.pid) return { ok: false, reason: 'Notes could not be started' };
  const healthMs = envMs('NOTES_UPDATE_HEALTH_MS', 120000);
  const deadline = Date.now() + healthMs;
  for (;;) {
    const health = readHealth(job);
    if (health) {
      if (health.head !== head) return { ok: false, reason: 'Notes started ' + health.head.slice(0, 7) + ' instead of ' + head.slice(0, 7) };
      await sleep(envMs('NOTES_UPDATE_HEALTH_QUIET_MS', 15000));
      return started.exited() ? { ok: false, reason: 'Notes quit right after it started' } : { ok: true, reason: null };
    }
    if (started.exited()) return { ok: false, reason: 'Notes quit before it finished starting' };
    if (Date.now() > deadline) return { ok: false, reason: 'Notes did not finish starting within ' + Math.round(healthMs / 1000) + ' seconds' };
    await sleep(200);
  }
}

async function endTree(started, log) {
  if (!started || !started.pid || started.exited()) return;
  if (process.platform === 'win32') {
    const killed = await runTool('taskkill', ['/pid', String(started.pid), '/T', '/F'], os.tmpdir(), process.env, 30000);
    if (!killed.ok) log('could not end pid ' + started.pid + ': ' + killed.error);
  } else {
    try { process.kill(-started.pid, 'SIGKILL'); } catch (err) { log('could not end pid ' + started.pid + ': ' + err.message); }
  }
  const until = Date.now() + END_WAIT_MS;
  while (!started.exited() && Date.now() < until) await sleep(100);
  log(started.exited() ? 'ended the failed start (pid ' + started.pid + ')' : 'pid ' + started.pid + ' is still running');
}

function startWatched(job, log) {
  try { fs.rmSync(healthFile(job), { force: true }); } catch (err) { log('could not clear ' + HEALTH_FILE + ': ' + err.message); }
  return startApp(job, log);
}

async function startAndCheck(job, res, headBefore, log) {
  if (!res || !res.ok || !headBefore || res.to === headBefore) { startApp(job, log); return; }
  const started = startWatched(job, log);
  const first = await watchStart(job, started, res.to);
  if (first.ok) { log('Notes started cleanly on ' + res.to.slice(0, 7)); return; }
  log('the new version did not start: ' + first.reason);
  await endTree(started, log);
  const { git, install } = tools(job, log);
  const errors = ['the new version did not start: ' + first.reason];
  const back = await rollBack(job, git, install, headBefore, res, log);
  if (back.error) errors.push(back.error);
  Object.assign(res, { ok: false, transient: false, rolledBack: res.to === headBefore, error: errors.join('; ') });
  writeResult(job, res, log);
  const second = await watchStart(job, startWatched(job, log), res.to);
  if (second.ok) { log('Notes started cleanly on ' + res.to.slice(0, 7)); return; }
  errors.push((res.rolledBack ? 'the old version' : 'Notes') + ' did not start either: ' + second.reason);
  log(errors[errors.length - 1]);
  res.error = errors.join('; ');
  writeResult(job, res, log);
}

function insideTemp(dir) {
  const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
  const rel = path.relative(real(os.tmpdir()), real(dir));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function electronInstaller(root) {
  try { return require.resolve('electron/install.js', { paths: [root] }); } catch (_) { return null; }
}

function tools(job, log) {
  const gitEnv = Object.assign({}, process.env, job.git.env || {});
  const runInstall = (file, args) => runTool(file, args, job.root, installEnv(), INSTALL_TIMEOUT_MS);
  return {
    git: (args, timeoutMs) => (fs.existsSync(job.git.file)
      ? runTool(job.git.file, args, job.root, gitEnv, timeoutMs || 20000)
      : runTool('git', args, job.root, process.env, timeoutMs || 20000)),
    install: async (installer) => {
      const installed = await runInstall(installer.file, installer.args);
      if (!installed.ok || fs.existsSync(job.exe)) return installed;
      log(path.basename(job.exe) + ' is missing after ' + installer.name + ' install, downloading Electron');
      const script = electronInstaller(job.root);
      if (!script) return { ok: false, error: 'Electron is not installed in ' + job.root };
      const downloaded = await runInstall(process.execPath, [script]);
      if (downloaded.ok && !fs.existsSync(job.exe)) return { ok: false, error: path.basename(job.exe) + ' is still missing after downloading Electron' };
      return downloaded;
    },
  };
}

function installerIn(job) {
  return job.installers.find((i) => fs.existsSync(path.join(job.root, i.lock))) || null;
}

async function indexLocked(git) {
  const dir = await git(['rev-parse', '--git-dir']);
  return dir.ok && fs.existsSync(path.join(dir.stdout.trim(), 'index.lock'));
}

async function pullFastForward(git, log) {
  const canFastForward = (await git(['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])).ok;
  if (!canFastForward) return { ok: false, error: 'the checkout has commits that are not on origin/main', transient: false };
  let pulled = null;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    pulled = await git(['pull', '--ff-only', '--quiet', 'origin', 'main'], PULL_TIMEOUT_MS);
    if (pulled.ok || !(await indexLocked(git))) break;
    log('pull is waiting for another git process: ' + pulled.error);
    await sleep(envMs('NOTES_UPDATE_LOCK_RETRY_MS', 2000));
  }
  return pulled.ok ? { ok: true } : { ok: false, error: 'pull failed: ' + pulled.error, transient: true };
}

async function rollBack(job, git, install, headBefore, res, log) {
  if (res.to === headBefore) return { error: null };
  const back = await git(['reset', '--keep', '--quiet', headBefore]);
  log(back.ok ? 'rolled the checkout back to ' + headBefore.slice(0, 7) : 'roll back failed: ' + back.error);
  if (!back.ok) return { error: 'roll back failed: ' + back.error };
  res.to = headBefore;
  const installer = install && installerIn(job);
  if (!installer || !installer.file) return { error: null };
  let restore = await install(Object.assign({}, installer, { args: installer.args.concat('--prefer-offline') }));
  if (!restore.ok) {
    log(installer.name + ' install --prefer-offline failed, installing again: ' + restore.error);
    restore = await install(installer);
  }
  log(restore.ok ? 'restored the packages of ' + headBefore.slice(0, 7) : 'restoring the packages failed: ' + restore.error);
  return { error: restore.ok ? null : 'restoring the packages failed: ' + restore.error };
}

async function update(job, log) {
  return (await updateCheckout(job, log)).res;
}

async function updateCheckout(job, log) {
  const { git, install } = tools(job, log);
  const res = result(job, {});
  let headBefore = null;
  const fail = (error, transient) => { res.error = error; res.transient = !!transient; log(error); return { res, headBefore }; };

  const before = await git(['rev-parse', 'HEAD']);
  if (!before.ok) return fail('rev-parse failed: ' + before.error, true);
  headBefore = before.stdout.trim();
  res.to = headBefore;
  if ((await git(['merge-base', '--is-ancestor', job.target, headBefore])).ok) {
    log('the checkout already has ' + job.target.slice(0, 7));
  } else {
    const status = await git(['status', '--porcelain', '--untracked-files=no']);
    if (!status.ok) return fail('status failed: ' + status.error, true);
    if (status.stdout.trim()) return fail('the checkout has unsaved changes: ' + status.stdout.trim().split(/\r?\n/).slice(0, 3).join(', '), true);
    const pulled = await pullFastForward(git, log);
    if (!pulled.ok) return fail(pulled.error, pulled.transient);
    const head = await git(['rev-parse', 'HEAD']);
    if (head.ok) res.to = head.stdout.trim();
  }
  log('checkout at ' + res.to.slice(0, 7) + ' (Notes ran ' + job.from.slice(0, 7) + ')');

  const lock = await git(['diff', '--name-only', job.from, res.to, '--', ...job.installers.map((i) => i.lock)]);
  if (lock.ok && !lock.stdout.trim()) { res.ok = true; return { res, headBefore }; }
  const installer = installerIn(job);
  if (!installer || !installer.file) {
    await rollBack(job, git, null, headBefore, res, log);
    return fail('the packages changed and ' + (installer ? installer.name + ' is not available' : 'the checkout has no lock file'));
  }
  log('packages changed since ' + job.from.slice(0, 7) + ', running ' + installer.name + ' install');
  const modules = path.join(job.root, 'node_modules');
  const idle = () => waitForIdle(() => processesUnder(modules), envMs('NOTES_UPDATE_EXIT_WAIT_MS', 60000), log);
  await idle();
  let installed = await install(installer);
  const exeMissing = !installed.ok && !fs.existsSync(job.exe);
  const locked = !installed.ok && LOCKED_FILE.test(installed.error || '');
  if (exeMissing || locked) {
    log(installer.name + ' install failed' + (exeMissing ? ' and ' + path.basename(job.exe) + ' is missing' : ' on a file in use') + ', trying once more: ' + installed.error);
    await idle();
    await sleep(envMs('NOTES_UPDATE_SETTLE_MS', 3000));
    installed = await install(installer);
  }
  if (installed.ok) { res.ok = true; res.installed = true; log(installer.name + ' install done'); return { res, headBefore }; }
  await rollBack(job, git, install, headBefore, res, log);
  return fail(installer.name + ' install failed: ' + installed.error);
}

async function main() {
  const jobFile = process.argv[2];
  if (!jobFile) { console.error('usage: finish-update.js <job.json>'); process.exitCode = 2; return; }
  const log = makeLog(path.dirname(jobFile));
  let job;
  try { job = readJob(jobFile); } catch (err) { log('bad job file: ' + err.message); throw err; }
  if (process.env.NOTES_UPDATE_TEST === '1' && !insideTemp(job.root)) {
    log('refusing a test job whose checkout is outside the temp folder: ' + job.root);
    process.exitCode = 2;
    return;
  }
  log('update job: Notes ran ' + job.from.slice(0, 7) + ', target ' + job.target.slice(0, 7) + ', waiting for pid ' + job.pid);
  const settleMs = envMs('NOTES_UPDATE_SETTLE_MS', 3000);
  if (!(await waitForExit(job.pid, envMs('NOTES_UPDATE_EXIT_WAIT_MS', 60000) + settleMs))) {
    log('Notes (pid ' + job.pid + ') did not exit; nothing changed');
    writeResult(job, result(job, { error: 'Notes did not exit for the update', transient: true }), log);
    startApp(job, log);
    return;
  }
  await sleep(settleMs);
  let res = null;
  let headBefore = null;
  try {
    ({ res, headBefore } = await updateCheckout(job, log));
  } catch (err) {
    log('update failed unexpectedly: ' + (err && err.stack || err));
    res = result(job, { error: String(err && err.message || err) });
  } finally {
    writeResult(job, res, log);
    try { fs.unlinkSync(jobFile); } catch (_) {  }
  }
  try {
    await startAndCheck(job, res, headBefore, log);
  } catch (err) {
    log('checking the start failed unexpectedly: ' + (err && err.stack || err));
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err); process.exitCode = 1; });
}

module.exports = { update, waitForExit, waitForIdle, processesUnder, readJob, installEnv };
