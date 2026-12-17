'use strict';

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
    update: async () => { calls.update++; return host.updateResult || { ok: true, error: null, restarting: true }; },
    restart: () => { calls.restart++; return host.restartResult || { ok: true, error: null }; },
  });
}

const row = (id, title, extra) => Object.assign({ id, title, path: null, kind: null, trashed: false, keepOutOfHistory: false }, extra);

module.exports = { TOKEN, fakeHost, row };
