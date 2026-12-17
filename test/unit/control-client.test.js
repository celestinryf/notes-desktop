'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { startControl } = require('../../src/control.mts');
const { CONTROL_FILE, dataDirFor, readEndpoint, parseCliArgs, runCli, sendRequest } = require('../../src/control-client.mts');
const { tmpDir } = require('../helpers/tmp');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'notes-ctl.js');

function host(rows) {
  const state = { remote: '', keepOut: [] };
  return {
    state,
    status: () => ({ version: '1.0.0', notes: rows.length }),
    notes: () => rows,
    setKeepOut: (id, on) => { state.keepOut.push([id, on]); },
    getRemote: () => state.remote,
    setRemote: async (url) => { state.remote = url; },
  };
}
const row = (id, title) => ({ id, title, path: null, kind: null, trashed: false, keepOutOfHistory: false });

const runScript = (args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: Object.assign({}, process.env, env), windowsHide: true });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => resolve({ code, out, err }));
});

test('dataDirFor follows the data folder Notes uses on each system, and NOTES_APP_DATA_DIR wins', () => {
  assert.equal(dataDirFor('win32', 'C:\\Users\\me', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }), path.join('C:\\Users\\me\\AppData\\Roaming', 'notes-app'));
  assert.equal(dataDirFor('win32', 'C:\\Users\\me', {}), path.join('C:\\Users\\me', 'AppData', 'Roaming', 'notes-app'));
  assert.equal(dataDirFor('darwin', '/Users/me', {}), path.join('/Users/me', 'Library', 'Application Support', 'notes-app'));
  assert.equal(dataDirFor('linux', '/home/me', {}), path.join('/home/me', '.config', 'notes-app'));
  assert.equal(dataDirFor('linux', '/home/me', { XDG_CONFIG_HOME: '/cfg' }), path.join('/cfg', 'notes-app'));
  assert.equal(dataDirFor('darwin', '/Users/me', { NOTES_APP_DATA_DIR: '/tmp/x' }), path.resolve('/tmp/x'));
});

test('parseCliArgs reads --name value pairs as text and bare flags as true, leaving the typing to the command', () => {
  assert.deepEqual(parseCliArgs(['history.keepOut', '--title', 'My note', '--on', 'true']), { command: 'history.keepOut', args: { title: 'My note', on: 'true' } });
  assert.deepEqual(parseCliArgs(['notes.find', '--query', 'media', '--limit', '5', '--includeTrashed']), { command: 'notes.find', args: { query: 'media', limit: '5', includeTrashed: true } });
  assert.deepEqual(parseCliArgs(['history.keepOut', '--title', '2024', '--on', 'false']), { command: 'history.keepOut', args: { title: '2024', on: 'false' } });
  assert.deepEqual(parseCliArgs(['notes.find', '--query', 'true']), { command: 'notes.find', args: { query: 'true' } });
  assert.deepEqual(parseCliArgs(['history.remote.set', '--url', '']), { command: 'history.remote.set', args: { url: '' } });
  assert.deepEqual(parseCliArgs(['status']), { command: 'status', args: {} });
});

test('parseCliArgs takes one JSON object whole, with its types, and keeps an id as written', () => {
  assert.deepEqual(parseCliArgs(['history.keepOut', '{"title":"7","on":false}']), { command: 'history.keepOut', args: { title: '7', on: false } });
  assert.deepEqual(parseCliArgs(['history.keepOut', '--id', 'abc-123']), { command: 'history.keepOut', args: { id: 'abc-123' } });
});

test('parseCliArgs refuses a missing command, a stray word, a bare dash, and broken or non-object JSON', () => {
  for (const argv of [[], ['--on'], ['status', 'extra'], ['status', '--'], ['status', '{bad'], ['status', '{"a":1', '{"b":2}']]) assert.throws(() => parseCliArgs(argv), Error, JSON.stringify(argv));
  assert.throws(() => parseCliArgs(['status', '{"a"']), /not valid JSON/);
  assert.throws(() => parseCliArgs(['status', '[1]']), /Expected --name value/);
});

test('readEndpoint says what is wrong when the control file is missing, broken or incomplete', () => {
  const dir = tmpDir('notes-ctl-');
  assert.throws(() => readEndpoint(dir), /not running with its control channel on/);
  const file = path.join(dir, CONTROL_FILE);
  fs.writeFileSync(file, '{oops');
  assert.throws(() => readEndpoint(dir), /not valid JSON/);
  for (const content of ['[]', '{}', '{"port":"80","token":"x"}', '{"port":80}', '{"port":80,"token":""}']) {
    fs.writeFileSync(file, content);
    assert.throws(() => readEndpoint(dir), /has no port and token/, content);
  }
  fs.writeFileSync(file, '{"port":4242,"token":"t"}');
  assert.deepEqual(readEndpoint(dir), { port: 4242, token: 't' });
});

test('sendRequest rejects with a clear message when nothing listens, and when the server closes without answering', async () => {
  const closed = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  await assert.rejects(sendRequest({ port: closed, token: 't' }, 'ping', {}), /Could not reach Notes on port/);
  const silent = net.createServer((socket) => socket.end());
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  await assert.rejects(sendRequest({ port: silent.address().port, token: 't' }, 'ping', {}), /closed the connection without an answer/);
  silent.close();
});

test('sendRequest rejects when Notes answers with something that is not a reply, or does not answer in time', async () => {
  const garbage = net.createServer((socket) => socket.once('data', () => socket.end('<html>hello</html>\n')));
  await new Promise((resolve) => garbage.listen(0, '127.0.0.1', resolve));
  await assert.rejects(sendRequest({ port: garbage.address().port, token: 't' }, 'ping', {}), /not JSON/);
  garbage.close();
  const wrongShape = net.createServer((socket) => socket.once('data', () => socket.end('{"fine":true}\n')));
  await new Promise((resolve) => wrongShape.listen(0, '127.0.0.1', resolve));
  await assert.rejects(sendRequest({ port: wrongShape.address().port, token: 't' }, 'ping', {}), /unknown shape/);
  wrongShape.close();
  const mute = net.createServer(() => {});
  await new Promise((resolve) => mute.listen(0, '127.0.0.1', resolve));
  await assert.rejects(sendRequest({ port: mute.address().port, token: 't' }, 'ping', {}, 150), /did not answer in time/);
  mute.close();
});

test('runCli maps outcomes to exit codes: 0 answer, 1 refused by Notes, 2 bad arguments, 3 cannot reach Notes', async () => {
  const dataDir = tmpDir('notes-ctl-');
  const server = await startControl({ dataDir, host: host([row('1', 'A'), row('2', 'A')]) });
  try {
    const ok = await runCli(['status'], dataDir);
    assert.deepEqual([ok.code, ok.err], [0, '']);
    assert.deepEqual(JSON.parse(ok.out), { version: '1.0.0', notes: 2 });
    const refused = await runCli(['history.keepOut', '--title', 'A', '--on', 'true'], dataDir);
    assert.equal(refused.code, 1);
    assert.equal(JSON.parse(refused.err).candidates.length, 2);
    assert.equal((await runCli(['status', 'stray'], dataDir)).code, 2);
  } finally {
    await server.close();
  }
  assert.equal((await runCli(['status'], dataDir)).code, 3);
});

test('the real script, run as its own process, finds the running channel through NOTES_APP_DATA_DIR and prints JSON', async () => {
  const dataDir = tmpDir('notes-ctl-');
  const state = host([row('n1', 'Media Server - Reference'), row('n2', 'Groceries')]);
  const server = await startControl({ dataDir, host: state });
  try {
    const env = { NOTES_APP_DATA_DIR: dataDir };
    const found = await runScript(['notes.find', '--query', 'media'], env);
    assert.equal(found.code, 0, found.err);
    assert.deepEqual(JSON.parse(found.out).notes.map((n) => n.id), ['n1']);
    const kept = await runScript(['history.keepOut', '--title', 'Media Server - Reference', '--on', 'true'], env);
    assert.equal(kept.code, 0, kept.err);
    assert.deepEqual(state.state.keepOut, [['n1', true]]);
    const remote = await runScript(['history.remote.set', '--url', 'https://github.com/celestinryf/notes-backup'], env);
    assert.equal(remote.code, 0, remote.err);
    assert.equal(state.state.remote, 'https://github.com/celestinryf/notes-backup.git');
    const refused = await runScript(['history.remote.set', '--url', 'https://evil.example/a/b'], env);
    assert.equal(refused.code, 1);
    assert.equal(state.state.remote, 'https://github.com/celestinryf/notes-backup.git');
    const help = await runScript(['commands'], env);
    assert.ok(JSON.parse(help.out).some((c) => c.name === 'history.remote.set'));
  } finally {
    await server.close();
  }
  const after = await runScript(['status'], { NOTES_APP_DATA_DIR: dataDir });
  assert.equal(after.code, 3);
  assert.match(after.err, /not running with its control channel on/);
});

test('runCli exits 4, not 1, when Notes is still working on a command after its deadline', async () => {
  const dataDir = tmpDir('notes-ctl-');
  const slow = host([]);
  slow.update = () => new Promise(() => {});
  slow.restart = () => ({ ok: true, error: null });
  const server = await startControl({ dataDir, host: slow, commandMs: 150 });
  try {
    const result = await runCli(['app.update'], dataDir);
    assert.equal(result.code, 4);
    assert.equal(JSON.parse(result.err).pending, true);
  } finally {
    await server.close();
  }
});
