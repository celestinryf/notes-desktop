'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { COMMAND_NAMES, parseHistoryRemote, handleLine, startControl } = require('../../src/control.mts');
const { CONTROL_FILE, MAX_LINE_BYTES, readEndpoint, sendRequest } = require('../../src/control-client.mts');
const { Store } = require('../../src/store.mts');
const { deriveTitle } = require('../../src/shared/helpers.mts');
const { tmpDir } = require('../helpers/tmp');

const TOKEN = 'a'.repeat(64);

function fakeHost(rows) {
  const host = {};
  const calls = { keepOut: [], remote: [], update: 0, restart: 0 };
  let remote = 'https://github.com/someone/old.git';
  return Object.assign(host, {
    calls,
    status: () => ({ version: '9.9.9', notes: rows.length }),
    notes: () => rows,
    setKeepOut: (id, on) => { calls.keepOut.push([id, on]); },
    getRemote: () => remote,
    setRemote: async (url) => { calls.remote.push(url); remote = url; },
    update: async () => { calls.update++; return host.updateResult || { ok: true, error: null }; },
    restart: () => { calls.restart++; return host.restartResult || { ok: true, error: null }; },
  });
}

const row = (id, title, extra) => Object.assign({ id, title, path: null, kind: null, trashed: false, keepOutOfHistory: false }, extra);
const ask = (host, command, args, token = TOKEN) => handleLine(JSON.stringify({ token, command, args }), TOKEN, host);

test('parseHistoryRemote accepts a GitHub repository address in every common spelling and returns one canonical form', () => {
  const canonical = 'https://github.com/celestinryf/notes-backup.git';
  for (const text of ['https://github.com/celestinryf/notes-backup', 'https://github.com/celestinryf/notes-backup.git', 'https://github.com/celestinryf/notes-backup/', '  https://github.com/celestinryf/notes-backup.git  ']) {
    assert.equal(parseHistoryRemote(text), canonical, text);
  }
  assert.equal(parseHistoryRemote('https://github.com/Some-Owner/repo.name_1'), 'https://github.com/Some-Owner/repo.name_1.git');
});

test('parseHistoryRemote turns an empty or blank string into the empty remote, which clears it', () => {
  assert.equal(parseHistoryRemote(''), '');
  assert.equal(parseHistoryRemote('   '), '');
});

test('parseHistoryRemote refuses anything that is not a plain https GitHub repository address', () => {
  const refused = [
    'http://github.com/a/b',
    'git@github.com:a/b.git',
    'ssh://git@github.com/a/b.git',
    'https://gitlab.com/a/b',
    'https://github.com.evil.example/a/b',
    'https://evil.example/github.com/a/b',
    'https://user@github.com/a/b',
    'https://user:pass@github.com/a/b',
    'https://github.com:444/a/b',
    'https://github.com/a/b?x=1',
    'https://github.com/a/b#frag',
    'https://github.com/a',
    'https://github.com/a/b/c',
    'https://github.com//b',
    'https://github.com/a/',
    'https://github.com/a/..',
    'https://github.com/a/.',
    'https://github.com/-a/b',
    'https://github.com/a_b/b',
    'https://github.com/' + 'a'.repeat(40) + '/b',
    'https://github.com/a/b.git.git',
    'https://github.com/a/b c',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'github.com/a/b',
  ];
  for (const text of refused) assert.equal(parseHistoryRemote(text), null, text);
});

test('parseHistoryRemote: for any seeded random text it returns null, empty, or an https GitHub .git address that it would accept again unchanged', () => {
  let state = 424242;
  const next = () => (state = (state * 1103515245 + 12345) & 0x7fffffff);
  const alphabet = 'abAB09-_.:/@?#% \\';
  const seeds = ['https://github.com/', 'https://github.com/a/', 'https://', ''];
  for (let round = 0; round < 3000; round++) {
    const tail = Array.from({ length: next() % 24 }, () => alphabet[next() % alphabet.length]).join('');
    const text = seeds[next() % seeds.length] + tail;
    const parsed = parseHistoryRemote(text);
    if (parsed === null || parsed === '') continue;
    assert.match(parsed, /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]+\.git$/, text);
    assert.equal(parseHistoryRemote(parsed), parsed, text);
  }
});

test('handleLine refuses bad JSON, a non-object, a missing or wrong token, and an unknown command, without touching the host', async () => {
  const host = fakeHost([]);
  assert.equal((await handleLine('not json', TOKEN, host)).ok, false);
  assert.equal((await handleLine('[1]', TOKEN, host)).ok, false);
  assert.equal((await handleLine('"text"', TOKEN, host)).ok, false);
  assert.equal((await handleLine(JSON.stringify({ command: 'status' }), TOKEN, host)).error, 'The token is wrong.');
  assert.equal((await ask(host, 'status', {}, 'b'.repeat(64))).error, 'The token is wrong.');
  assert.equal((await ask(host, 'status', {}, 'b'.repeat(8))).error, 'The token is wrong.');
  assert.equal((await handleLine(JSON.stringify({ token: 7, command: 'status' }), TOKEN, host)).error, 'The token is wrong.');
  const unknown = await ask(host, 'nope', {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown command "nope"\. Commands: commands, ping,/);
  assert.deepEqual(host.calls, { keepOut: [], remote: [], update: 0, restart: 0 });
});

test('handleLine does not run inherited object properties as commands', async () => {
  const host = fakeHost([]);
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) assert.equal((await ask(host, name, {})).ok, false, name);
});

test('handleLine refuses args that are not an object, and takes missing args as empty', async () => {
  const host = fakeHost([]);
  assert.equal((await handleLine(JSON.stringify({ token: TOKEN, command: 'status', args: [1] }), TOKEN, host)).error, 'args must be a JSON object.');
  assert.equal((await handleLine(JSON.stringify({ token: TOKEN, command: 'ping' }), TOKEN, host)).ok, true);
});

test('commands lists every command with a description and its arguments', async () => {
  const reply = await ask(fakeHost([]), 'commands', {});
  assert.deepEqual(reply.result.map((c) => c.name), COMMAND_NAMES);
  for (const c of reply.result) assert.ok(c.description.length > 10 && c.args.startsWith('{'), c.name);
});

test('status and history.remote.get answer from the host', async () => {
  const host = fakeHost([row('1', 'A')]);
  assert.deepEqual((await ask(host, 'status', {})).result, { version: '9.9.9', notes: 1 });
  assert.deepEqual((await ask(host, 'history.remote.get', {})).result, { remote: 'https://github.com/someone/old.git' });
});

test('notes.find matches title or path case-insensitively, hides the trash by default, and limits the answer', async () => {
  const host = fakeHost([
    row('1', 'Media Server - Reference', { path: 'C:\\Users\\me\\Documents\\Notes\\Projects\\media-server\\Media Server - Reference.md' }),
    row('2', 'Groceries'),
    row('3', 'Old media notes', { trashed: true }),
    row('4', 'Media plan'),
  ]);
  const titles = async (args) => (await ask(host, 'notes.find', args)).result.notes.map((n) => n.id);
  assert.deepEqual(await titles({ query: 'MEDIA' }), ['1', '4']);
  assert.deepEqual(await titles({ query: 'projects/media-server' }), ['1']);
  assert.deepEqual(await titles({ query: 'media', includeTrashed: true }), ['1', '3', '4']);
  assert.deepEqual(await titles({}), ['1', '2', '4']);
  const limited = (await ask(host, 'notes.find', { query: 'media', limit: 1 })).result;
  assert.equal(limited.total, 2);
  assert.equal(limited.notes.length, 1);
  assert.equal((await ask(host, 'notes.find', { limit: 0 })).result.notes.length, 1);
  assert.equal((await ask(host, 'notes.find', { limit: 100000 })).result.notes.length, 3);
});

test('history.keepOut resolves one note by id, by path in any slash style and case, or by title', async () => {
  const host = fakeHost([row('1', 'Media Server - Reference', { path: 'C:\\Notes\\Projects\\Media Server - Reference.md' }), row('2', 'Groceries')]);
  assert.deepEqual((await ask(host, 'history.keepOut', { id: '2', on: true })).result, { id: '2', title: 'Groceries', keepOutOfHistory: true });
  assert.equal((await ask(host, 'history.keepOut', { path: 'c:/notes/projects/media server - reference.md', on: true })).ok, true);
  assert.equal((await ask(host, 'history.keepOut', { title: 'GROCERIES', on: false })).ok, true);
  assert.deepEqual(host.calls.keepOut, [['2', true], ['1', true], ['2', false]]);
});

test('history.keepOut refuses without a boolean on, with zero or several selectors, and when nothing matches', async () => {
  const host = fakeHost([row('1', 'A')]);
  assert.equal((await ask(host, 'history.keepOut', { id: '1' })).error, 'Give on: true or on: false.');
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: 'yes' })).error, 'Give on: true or on: false.');
  assert.equal((await ask(host, 'history.keepOut', { on: true })).error, 'Give exactly one of id, path or title.');
  assert.equal((await ask(host, 'history.keepOut', { id: '1', title: 'A', on: true })).error, 'Give exactly one of id, path or title.');
  assert.equal((await ask(host, 'history.keepOut', { id: 'missing', on: true })).error, 'No note matches.');
  assert.equal((await ask(host, 'history.keepOut', { title: 'Nothing', on: true })).error, 'No note matches.');
  assert.deepEqual(host.calls.keepOut, []);
});

test('history.keepOut names the candidates, capped at ten, when a title matches several notes, and changes nothing', async () => {
  const host = fakeHost(Array.from({ length: 14 }, (_, i) => row(String(i), 'Untitled')));
  const reply = await ask(host, 'history.keepOut', { title: 'untitled', on: true });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /^14 notes match; use an id\.$/);
  assert.equal(reply.candidates.length, 10);
  assert.deepEqual(reply.candidates[0], { id: '0', title: 'Untitled', path: null });
  assert.deepEqual(host.calls.keepOut, []);
});

test('history.keepOut by title ignores notes in the trash, but an id still reaches them', async () => {
  const host = fakeHost([row('1', 'Draft', { trashed: true }), row('2', 'Draft')]);
  assert.equal((await ask(host, 'history.keepOut', { title: 'Draft', on: true })).result.id, '2');
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: true })).ok, true);
});

test('history.remote.set stores the canonical address, and clears it with an empty string', async () => {
  const host = fakeHost([]);
  assert.deepEqual((await ask(host, 'history.remote.set', { url: 'https://github.com/celestinryf/notes-backup' })).result, { remote: 'https://github.com/celestinryf/notes-backup.git' });
  assert.deepEqual((await ask(host, 'history.remote.set', { url: '' })).result, { remote: '' });
  assert.deepEqual(host.calls.remote, ['https://github.com/celestinryf/notes-backup.git', '']);
});

test('history.remote.set refuses a missing url and any address that is not a GitHub https repository, without calling the host', async () => {
  const host = fakeHost([]);
  assert.equal((await ask(host, 'history.remote.set', {})).ok, false);
  assert.equal((await ask(host, 'history.remote.set', { url: 5 })).ok, false);
  for (const url of ['https://evil.example/a/b', 'http://github.com/a/b', 'git@github.com:a/b.git', 'https://user@github.com/a/b']) {
    const reply = await ask(host, 'history.remote.set', { url });
    assert.equal(reply.ok, false, url);
    assert.match(reply.error, /must be https:\/\/github\.com/);
  }
  assert.deepEqual(host.calls.remote, []);
});

test('a host that throws becomes an error reply, not a crash', async () => {
  const host = fakeHost([row('1', 'A')]);
  host.setRemote = async () => { throw new Error('the settings could not be saved'); };
  host.setKeepOut = () => { throw new Error('the library is read-only'); };
  assert.equal((await ask(host, 'history.remote.set', { url: 'https://github.com/a/b' })).error, 'the settings could not be saved');
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: true })).error, 'the library is read-only');
});

test('app.update reports that Notes is restarting when the update starts, and says why when it cannot', async () => {
  const host = fakeHost([]);
  assert.deepEqual((await ask(host, 'app.update', {})).result, { restarting: true });
  host.updateResult = { ok: false, error: 'Notes is already up to date.' };
  assert.deepEqual(await ask(host, 'app.update', {}), { ok: false, error: 'Notes is already up to date.' });
  host.updateResult = { ok: false, error: null };
  assert.equal((await ask(host, 'app.update', {})).error, 'Notes could not update.');
  assert.equal(host.calls.update, 3);
  assert.equal(host.calls.restart, 0);
});

test('app.restart asks the host to restart exactly once per request and answers first', async () => {
  const host = fakeHost([]);
  assert.deepEqual((await ask(host, 'app.restart', {})).result, { restarting: true });
  assert.equal(host.calls.restart, 1);
  assert.equal((await ask(host, 'app.restart', {}, 'b'.repeat(64))).ok, false);
  assert.equal(host.calls.restart, 1);
});

async function withServer(host, work, options) {
  const dataDir = tmpDir('notes-control-');
  const server = await startControl(Object.assign({ dataDir, host, version: '1.2.3' }, options));
  try {
    return await work({ dataDir, server, endpoint: { port: server.port, token: server.token } });
  } finally {
    await server.close();
  }
}

const rawExchange = (port, payload, { end = true } = {}) => new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  let received = '';
  socket.on('data', (d) => { received += d; });
  socket.on('close', () => resolve(received));
  socket.on('error', () => resolve(received));
  socket.write(payload, () => { if (end) socket.end(); });
});

test('the server writes its port and token to control.json, answers over TCP, and removes the file on close', async () => {
  const host = fakeHost([row('1', 'A')]);
  const dataDir = tmpDir('notes-control-');
  const server = await startControl({ dataDir, host, version: '1.2.3' });
  const file = path.join(dataDir, CONTROL_FILE);
  try {
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(written).sort(), ['pid', 'port', 'token', 'version']);
    assert.equal(written.port, server.port);
    assert.equal(written.pid, process.pid);
    assert.equal(written.version, '1.2.3');
    assert.match(written.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(readEndpoint(dataDir), { port: server.port, token: server.token });
    const reply = await sendRequest(readEndpoint(dataDir), 'status', {});
    assert.deepEqual(reply, { ok: true, result: { version: '9.9.9', notes: 1 } });
  } finally {
    await server.close();
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(dataDir).length, 0);
});

test('the control file is readable only by its owner on systems that have file modes', { skip: process.platform === 'win32' && 'Windows uses the profile folder permissions' }, async () => {
  await withServer(fakeHost([]), ({ dataDir }) => {
    assert.equal(fs.statSync(path.join(dataDir, CONTROL_FILE)).mode & 0o777, 0o600);
  });
});

test('two servers get different tokens, and the first one closing leaves the control file of the second in place', async () => {
  const dataDir = tmpDir('notes-control-');
  const first = await startControl({ dataDir, host: fakeHost([]) });
  const second = await startControl({ dataDir, host: fakeHost([]) });
  try {
    assert.notEqual(first.token, second.token);
    await first.close();
    assert.deepEqual(readEndpoint(dataDir), { port: second.port, token: second.token });
  } finally {
    await first.close();
    await second.close();
  }
  assert.equal(fs.existsSync(path.join(dataDir, CONTROL_FILE)), false);
});

test('a wrong token over TCP is refused, and the host is never called', async () => {
  const host = fakeHost([row('1', 'A')]);
  await withServer(host, async ({ endpoint }) => {
    const reply = await sendRequest({ port: endpoint.port, token: 'c'.repeat(64) }, 'history.remote.set', { url: 'https://github.com/a/b' });
    assert.deepEqual(reply, { ok: false, error: 'The token is wrong.' });
    assert.deepEqual(host.calls.remote, []);
  });
});

test('the server listens on the loopback address only', async () => {
  const outside = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  await withServer(fakeHost([]), async ({ endpoint }) => {
    assert.equal(await rawExchange(endpoint.port, JSON.stringify({ token: endpoint.token, command: 'ping' }) + '\n').then((t) => JSON.parse(t).ok), true);
    if (!outside) return;
    const refused = await new Promise((resolve) => {
      const socket = net.connect({ host: outside.address, port: endpoint.port });
      socket.on('connect', () => { socket.destroy(); resolve(false); });
      socket.on('error', () => resolve(true));
    });
    assert.equal(refused, true);
  });
});

test('a web page cannot use the channel: an HTTP request gets a JSON refusal, never a command run', async () => {
  const host = fakeHost([]);
  await withServer(host, async ({ endpoint }) => {
    const text = await rawExchange(endpoint.port, 'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\n\r\n' + JSON.stringify({ token: 'guess', command: 'history.remote.set', args: { url: 'https://github.com/a/b' } }) + '\n');
    assert.equal(JSON.parse(text).ok, false);
    assert.deepEqual(host.calls.remote, []);
  });
});

test('a request line longer than the limit with no newline is dropped without an answer', async () => {
  await withServer(fakeHost([]), async ({ endpoint }) => {
    const text = await rawExchange(endpoint.port, 'x'.repeat(MAX_LINE_BYTES + 10), { end: false });
    assert.equal(text, '');
  });
});

test('a connection that never finishes its line is closed after the idle time', async () => {
  await withServer(fakeHost([]), async ({ endpoint }) => {
    const started = Date.now();
    const text = await rawExchange(endpoint.port, '{"token":', { end: false });
    assert.equal(text, '');
    assert.ok(Date.now() - started < 3000);
  }, { requestMs: 200 });
});

test('the server answers many requests at once, each on its own connection', async () => {
  await withServer(fakeHost([row('1', 'A')]), async ({ endpoint }) => {
    const replies = await Promise.all(Array.from({ length: 25 }, () => sendRequest(endpoint, 'ping', {})));
    assert.ok(replies.every((r) => r.ok && r.result === 'pong'));
  });
});

test('through a real store: keeping a note out of history, finding it again, and putting it back', async () => {
  let t = 1_000_000;
  const store = new Store(tmpDir('notes-control-store-'), { now: () => (t += 1000) }).load();
  const kept = store.create({ title: 'Media Server - Reference', body: 'adult media tools' });
  const other = store.create({ title: 'Groceries', body: 'milk' });
  const host = {
    status: () => ({ notes: store.notes.length }),
    notes: () => store.notes.map((n) => ({ id: n.id, title: deriveTitle(n), path: n.filePath, kind: n.fileKind, trashed: n.trashedAt !== null, keepOutOfHistory: n.keepOutOfHistory })),
    setKeepOut: (id, on) => { store.setKeepOutOfHistory(id, on); },
    getRemote: () => '',
    setRemote: async () => {},
  };
  await withServer(host, async ({ endpoint }) => {
    const found = await sendRequest(endpoint, 'notes.find', { query: 'media server' });
    assert.deepEqual(found.result.notes.map((n) => n.id), [kept.id]);
    const set = await sendRequest(endpoint, 'history.keepOut', { title: 'Media Server - Reference', on: true });
    assert.equal(set.ok, true);
    assert.equal(store.get(kept.id).keepOutOfHistory, true);
    assert.equal(store.get(other.id).keepOutOfHistory, false);
    assert.equal((await sendRequest(endpoint, 'notes.find', { query: 'media' })).result.notes[0].keepOutOfHistory, true);
    await sendRequest(endpoint, 'history.keepOut', { id: kept.id, on: false });
    assert.equal(store.get(kept.id).keepOutOfHistory, false);
  });
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a request whose multi-byte character is split across two TCP packets is read intact', async () => {
  const host = fakeHost([row('1', 'Café 😀 notes')]);
  await withServer(host, async ({ endpoint }) => {
    const bytes = Buffer.from(JSON.stringify({ token: endpoint.token, command: 'history.keepOut', args: { title: 'Café 😀 notes', on: true } }) + '\n');
    const cut = bytes.indexOf(Buffer.from('😀')) + 2;
    const text = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: endpoint.port });
      let received = '';
      socket.on('data', (d) => { received += d; });
      socket.on('close', () => resolve(received));
      socket.write(bytes.subarray(0, cut), async () => { await pause(60); socket.write(bytes.subarray(cut)); });
    });
    assert.equal(JSON.parse(text).ok, true);
    assert.deepEqual(host.calls.keepOut, [['1', true]]);
  });
});

test('a reply whose multi-byte character is split across two TCP packets is read intact by the client', async () => {
  const reply = Buffer.from(JSON.stringify({ ok: true, result: { title: 'Café 😀 notes' } }) + '\n');
  const cut = reply.indexOf(Buffer.from('😀')) + 1;
  const server = net.createServer((socket) => socket.once('data', () => {
    socket.write(reply.subarray(0, cut), async () => { await pause(60); socket.end(reply.subarray(cut)); });
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await sendRequest({ port: server.address().port, token: 't' }, 'ping', {});
    assert.deepEqual(answer, { ok: true, result: { title: 'Café 😀 notes' } });
  } finally {
    server.close();
  }
});

test('an oversize request is dropped even when it ends with a newline in the same packet', async () => {
  const host = fakeHost([]);
  await withServer(host, async ({ endpoint }) => {
    const text = await rawExchange(endpoint.port, 'x'.repeat(MAX_LINE_BYTES + 10) + '\n');
    assert.equal(text, '');
    const exact = await rawExchange(endpoint.port, JSON.stringify({ token: endpoint.token, command: 'ping', args: { pad: 'y'.repeat(1000) } }) + '\n');
    assert.equal(JSON.parse(exact).ok, true);
  });
});

test('a sender that drips one byte at a time is cut off by the request deadline, not kept alive by each byte', async () => {
  await withServer(fakeHost([]), async ({ endpoint }) => {
    const started = Date.now();
    const closedAt = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: endpoint.port });
      const drip = setInterval(() => { try { socket.write('{'); } catch (_) { return; } }, 40);
      socket.on('close', () => { clearInterval(drip); resolve(Date.now() - started); });
      socket.on('error', () => {});
    });
    assert.ok(closedAt < 1500, 'closed after ' + closedAt + ' ms');
  }, { requestMs: 250 });
});

test('a slow command is not cut off by the request deadline, and gets its answer', async () => {
  const host = fakeHost([]);
  host.update = async () => { await pause(400); return { ok: true, error: null }; };
  await withServer(host, async ({ endpoint }) => {
    const reply = await sendRequest(endpoint, 'app.update', {});
    assert.deepEqual(reply, { ok: true, result: { restarting: true } });
  }, { requestMs: 100, commandMs: 5000 });
});

test('a command that never finishes is answered with a timeout error once the command deadline passes', async () => {
  const host = fakeHost([]);
  host.update = () => new Promise(() => {});
  await withServer(host, async ({ endpoint }) => {
    const reply = await sendRequest(endpoint, 'app.update', {});
    assert.equal(reply.ok, false);
    assert.match(reply.error, /taking too long and may still finish inside Notes/);
    assert.equal((await sendRequest(endpoint, 'ping', {})).ok, true);
  }, { commandMs: 200 });
});

test('a stale temporary control file from an earlier run does not stop the server from starting', async () => {
  const dataDir = tmpDir('notes-control-');
  fs.writeFileSync(path.join(dataDir, CONTROL_FILE + '.' + process.pid + '.tmp'), 'left behind');
  const server = await startControl({ dataDir, host: fakeHost([]) });
  try {
    assert.deepEqual(readEndpoint(dataDir), { port: server.port, token: server.token });
    assert.deepEqual(fs.readdirSync(dataDir), [CONTROL_FILE]);
  } finally {
    await server.close();
  }
});

test('an HTTP request that carries the real token is still refused, because the request line is not JSON', async () => {
  const host = fakeHost([]);
  await withServer(host, async ({ endpoint }) => {
    const body = JSON.stringify({ token: endpoint.token, command: 'history.remote.set', args: { url: 'https://github.com/a/b' } });
    const text = await rawExchange(endpoint.port, 'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ' + body.length + '\r\n\r\n' + body + '\n');
    assert.equal(JSON.parse(text).ok, false);
    assert.deepEqual(host.calls.remote, []);
  });
});

test('app.restart says why when Notes cannot restart, instead of claiming it is restarting', async () => {
  const host = fakeHost([]);
  host.restartResult = { ok: false, error: 'Notes is already quitting.' };
  assert.deepEqual(await ask(host, 'app.restart', {}), { ok: false, error: 'Notes is already quitting.' });
  host.restartResult = { ok: false, error: null };
  assert.equal((await ask(host, 'app.restart', {})).error, 'Notes could not restart.');
});

test('startControl closes the socket it opened when it cannot write control.json, and rejects with the cause', async () => {
  const dataDir = tmpDir('notes-control-');
  const blocker = path.join(dataDir, 'not-a-folder');
  fs.writeFileSync(blocker, 'a file where the data folder should be');
  const created = [];
  const original = net.createServer;
  net.createServer = (...args) => { const server = original.apply(net, args); created.push(server); return server; };
  try {
    await assert.rejects(startControl({ dataDir: path.join(blocker, 'inner'), host: fakeHost([]) }));
  } finally {
    net.createServer = original;
  }
  assert.equal(created.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(created[0].listening, false);
});

test('retire removes control.json and stops accepting connections, while a reply already in flight is still delivered', async () => {
  const host = fakeHost([]);
  host.update = async () => { await pause(300); return { ok: true, error: null }; };
  const dataDir = tmpDir('notes-control-');
  const server = await startControl({ dataDir, host });
  try {
    const inFlight = sendRequest({ port: server.port, token: server.token }, 'app.update', {});
    await pause(80);
    server.retire();
    assert.equal(fs.existsSync(path.join(dataDir, CONTROL_FILE)), false);
    const refused = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: server.port });
      socket.on('connect', () => { socket.destroy(); resolve(false); });
      socket.on('error', () => resolve(true));
    });
    assert.equal(refused, true);
    assert.deepEqual(await inFlight, { ok: true, result: { restarting: true } });
  } finally {
    await server.close();
  }
});

test('close can be called twice and always resolves', async () => {
  const server = await startControl({ dataDir: tmpDir('notes-control-'), host: fakeHost([]) });
  await server.close();
  await server.close();
});

test('a client that closes its sending side right after the request still gets the answer to a slow command', async () => {
  const host = fakeHost([]);
  host.update = async () => { await pause(300); return { ok: true, error: null }; };
  await withServer(host, async ({ endpoint }) => {
    const text = await rawExchange(endpoint.port, JSON.stringify({ token: endpoint.token, command: 'app.update', args: {} }) + '\n');
    assert.deepEqual(JSON.parse(text), { ok: true, result: { restarting: true } });
  });
});
