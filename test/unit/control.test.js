'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { COMMAND_NAMES, parseHistoryRemote, noteRowOf, handleLine } = require('../../src/control.mts');
const { TOKEN, fakeHost, row } = require('../helpers/control-host');
const { rng } = require('../helpers/rng');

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
  const rand = rng(424242);
  const alphabet = 'abAB09-_.:/@?#% \\';
  const seeds = ['https://github.com/', 'https://github.com/a/', 'https://', ''];
  for (let round = 0; round < 3000; round++) {
    const tail = Array.from({ length: Math.floor(rand() * 24) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
    const text = seeds[Math.floor(rand() * seeds.length)] + tail;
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
  host.updateResult = { ok: true, error: null, restarting: false };
  assert.deepEqual((await ask(host, 'app.update', {})).result, { restarting: false });
  assert.equal(host.calls.update, 4);
  assert.equal(host.calls.restart, 0);
});

test('app.restart asks the host to restart exactly once per request and answers first', async () => {
  const host = fakeHost([]);
  assert.deepEqual((await ask(host, 'app.restart', {})).result, { restarting: true });
  assert.equal(host.calls.restart, 1);
  assert.equal((await ask(host, 'app.restart', {}, 'b'.repeat(64))).ok, false);
  assert.equal(host.calls.restart, 1);
});

test('app.restart says why when Notes cannot restart, instead of claiming it is restarting', async () => {
  const host = fakeHost([]);
  host.restartResult = { ok: false, error: 'Notes is already quitting.' };
  assert.deepEqual(await ask(host, 'app.restart', {}), { ok: false, error: 'Notes is already quitting.' });
  host.restartResult = { ok: false, error: null };
  assert.equal((await ask(host, 'app.restart', {})).error, 'Notes could not restart.');
});

test('notes.find refuses arguments of the wrong type instead of quietly ignoring them and returning every note', async () => {
  const host = fakeHost([row('1', 'A'), row('2', 'B')]);
  const cases = [
    [{ query: 5 }, 'query must be text.'],
    [{ query: ['a'] }, 'query must be text.'],
    [{ query: null }, 'query must be text.'],
    [{ limit: 'many' }, 'limit must be a whole number.'],
    [{ limit: '2.5' }, 'limit must be a whole number.'],
    [{ limit: 2.5 }, 'limit must be a whole number.'],
    [{ includeTrashed: 'yes' }, 'includeTrashed must be true or false.'],
  ];
  for (const [args, error] of cases) assert.deepEqual(await ask(host, 'notes.find', args), { ok: false, error }, JSON.stringify(args));
  assert.equal((await ask(host, 'notes.find', { query: '', limit: 1, includeTrashed: false })).ok, true);
});

test('noteRowOf never puts note text in a row: an untitled note is called Untitled even when its body would make a title', () => {
  const secret = 'password hunter2 for the bank';
  const row = noteRowOf({ id: 'n1', title: '', filePath: null, fileKind: null, trashedAt: null, keepOutOfHistory: false, body: secret });
  assert.deepEqual(row, { id: 'n1', title: 'Untitled', path: null, kind: null, trashed: false, keepOutOfHistory: false });
  assert.ok(!JSON.stringify(row).includes('hunter2'));
  assert.equal(noteRowOf({ id: 'n2', title: '   ', filePath: null, fileKind: null, trashedAt: null, keepOutOfHistory: false }).title, 'Untitled');
});

test('noteRowOf keeps a real title, a file path and kind, and reads the trash and keep-out flags', () => {
  const row = noteRowOf({ id: 'n3', title: '  Plan ', filePath: 'C:\\Notes\\Plan.md', fileKind: 'markdown', trashedAt: 5, keepOutOfHistory: true });
  assert.deepEqual(row, { id: 'n3', title: 'Plan', path: 'C:\\Notes\\Plan.md', kind: 'markdown', trashed: true, keepOutOfHistory: true });
});

test('typed arguments sent as text, as a command line does, are understood where a command expects a flag or a whole number', async () => {
  const host = fakeHost([row('1', 'Alpha'), row('2', 'Beta', { trashed: true })]);
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: 'true' })).ok, true);
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: 'false' })).ok, true);
  assert.deepEqual(host.calls.keepOut, [['1', true], ['1', false]]);
  assert.equal((await ask(host, 'history.keepOut', { id: '1', on: 'yes' })).error, 'Give on: true or on: false.');
  assert.deepEqual((await ask(host, 'notes.find', { limit: '1', includeTrashed: 'true' })).result.notes.map((n) => n.id), ['1']);
  assert.equal((await ask(host, 'notes.find', { limit: 'many' })).error, 'limit must be a whole number.');
  assert.equal((await ask(host, 'notes.find', { includeTrashed: 'perhaps' })).error, 'includeTrashed must be true or false.');
});

test('a title or query that looks like a number or a flag stays text, so a note called 2024 can be found and kept out', async () => {
  const host = fakeHost([row('1', '2024'), row('2', 'true')]);
  assert.deepEqual((await ask(host, 'notes.find', { query: '2024' })).result.notes.map((n) => n.id), ['1']);
  assert.deepEqual((await ask(host, 'notes.find', { query: 'true' })).result.notes.map((n) => n.id), ['2']);
  assert.equal((await ask(host, 'history.keepOut', { title: '2024', on: 'true' })).result.id, '1');
  assert.deepEqual(host.calls.keepOut, [['1', true]]);
});
