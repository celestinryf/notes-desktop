'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { startControl } = require('../../src/control.mts');
const { CONTROL_FILE, MAX_LINE_BYTES, readEndpoint, sendRequest } = require('../../src/control-client.mts');
const { Store } = require('../../src/store.mts');
const { deriveTitle } = require('../../src/shared/helpers.mts');
const { tmpDir } = require('../helpers/tmp');
const { fakeHost, row } = require('../helpers/control-host');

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
  host.update = async () => { await pause(400); return { ok: true, error: null, restarting: true }; };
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
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  host.update = async () => { requestStarted(); await pause(300); return { ok: true, error: null, restarting: true }; };
  const dataDir = tmpDir('notes-control-');
  const server = await startControl({ dataDir, host });
  try {
    const inFlight = sendRequest({ port: server.port, token: server.token }, 'app.update', {});
    await started;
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
  host.update = async () => { await pause(300); return { ok: true, error: null, restarting: true }; };
  await withServer(host, async ({ endpoint }) => {
    const text = await rawExchange(endpoint.port, JSON.stringify({ token: endpoint.token, command: 'app.update', args: {} }) + '\n');
    assert.deepEqual(JSON.parse(text), { ok: true, result: { restarting: true } });
  });
});

test('a command that outlasts its deadline is answered as pending, so a caller can tell it from a refusal', async () => {
  const host = fakeHost([]);
  host.update = () => new Promise(() => {});
  await withServer(host, async ({ endpoint }) => {
    const reply = await sendRequest(endpoint, 'app.update', {});
    assert.equal(reply.ok, false);
    assert.equal(reply.pending, true);
    const refused = await sendRequest(endpoint, 'history.keepOut', { on: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.pending, undefined);
  }, { commandMs: 150 });
});

test('a client that gets its answer but keeps its own side open is disconnected by the server about a second later', async () => {
  const serverSockets = [];
  const original = net.createServer;
  net.createServer = (...args) => {
    const server = original.apply(net, args);
    server.on('connection', (socket) => serverSockets.push(socket));
    return server;
  };
  try {
    await withServer(fakeHost([]), async ({ endpoint }) => {
      const client = net.connect({ host: '127.0.0.1', port: endpoint.port, allowHalfOpen: true });
      const answered = new Promise((resolve) => client.once('data', resolve));
      client.write(JSON.stringify({ token: endpoint.token, command: 'ping', args: {} }) + '\n');
      await answered;
      const answeredAt = Date.now();
      const closedAfter = await Promise.race([
        new Promise((resolve) => serverSockets[0].once('close', () => resolve(Date.now() - answeredAt))),
        pause(4000).then(() => -1),
      ]);
      client.destroy();
      assert.ok(closedAfter >= 800 && closedAfter < 3000, 'the server socket closed after ' + closedAfter + ' ms');
    });
  } finally {
    net.createServer = original;
  }
});
test('a client that closes its sending side before finishing its line is dropped at once, not held until the request deadline', async () => {
  await withServer(fakeHost([]), async ({ endpoint }) => {
    const started = Date.now();
    const text = await rawExchange(endpoint.port, '{"token":"half a request"');
    assert.equal(text, '');
    assert.ok(Date.now() - started < 1500, 'held for ' + (Date.now() - started) + ' ms');
  });
});
