import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CONTROL_FILE, MAX_LINE_BYTES, errorMessage } from './control-client.mts';
import { isRecord, validRepoName } from './shared/helpers.mts';

const REQUEST_TIMEOUT_MS = 5000;
const COMMAND_TIMEOUT_MS = 50000;
const DEFAULT_FIND_LIMIT = 50;
const MAX_FIND_LIMIT = 200;
const MAX_CANDIDATES = 10;
const REPLY_LINGER_MS = 1000;
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

type NoteRow = { id: string, title: string, path: string | null, kind: string | null, trashed: boolean, keepOutOfHistory: boolean };
type NoteSource = { id: string, title: string, filePath: string | null, fileKind: string | null, trashedAt: number | null, keepOutOfHistory: boolean };
type ArgKind = 'boolean' | 'integer';
type CommandSpec = { description: string, args: string, kinds?: Record<string, ArgKind>, run: Command };
type ControlHost = {
  status: () => Record<string, unknown>,
  notes: () => NoteRow[],
  setKeepOut: (id: string, on: boolean) => void,
  getRemote: () => string,
  setRemote: (url: string) => Promise<void>,
  update: () => Promise<{ ok: boolean, error: string | null, restarting: boolean }>,
  restart: () => { ok: boolean, error: string | null },
};
type Candidate = { id: string, title: string, path: string | null };
type Failure = { ok: false, error: string, candidates?: Candidate[], pending?: boolean };
type Reply = { ok: true, result: unknown } | Failure;
type Command = (args: Record<string, unknown>, host: ControlHost) => Reply | Promise<Reply>;

const UNTITLED = 'Untitled';

function noteRowOf(note: NoteSource): NoteRow {
  return { id: note.id, title: note.title.trim() || UNTITLED, path: note.filePath, kind: note.fileKind, trashed: note.trashedAt !== null, keepOutOfHistory: note.keepOutOfHistory };
}

function coerceArgs(kinds: Record<string, ArgKind> | undefined, args: Record<string, unknown>): Record<string, unknown> {
  if (!kinds) return args;
  const coerced = { ...args };
  for (const [name, kind] of Object.entries(kinds)) {
    const value = coerced[name];
    if (typeof value !== 'string') continue;
    if (kind === 'boolean' && (value === 'true' || value === 'false')) coerced[name] = value === 'true';
    if (kind === 'integer' && /^-?\d+$/.test(value)) coerced[name] = Number(value);
  }
  return coerced;
}

const fail = (error: string, candidates?: Candidate[]): Failure => (candidates ? { ok: false, error, candidates } : { ok: false, error });
const done = (result: unknown): Reply => ({ ok: true, result });

function parseHistoryRemote(input: string): string | null {
  const text = input.trim();
  if (text === '') return '';
  const match = /^https:\/\/github\.com\/([^/?#@:\s]+)\/([^/?#@:\s]+?)(?:\.git)?\/?$/.exec(text);
  if (!match) return null;
  const [, owner, repo] = match;
  if (!GITHUB_OWNER.test(owner) || !validRepoName(repo)) return null;
  return 'https://github.com/' + owner + '/' + repo + '.git';
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const comparablePath = (p: string) => p.replace(/\\/g, '/').toLowerCase();
const candidateOf = (n: NoteRow): Candidate => ({ id: n.id, title: n.title, path: n.path });

function findNotes(args: Record<string, unknown>, host: ControlHost): Reply {
  if (args.query !== undefined && typeof args.query !== 'string') return fail('query must be text.');
  if (args.limit !== undefined && !Number.isInteger(args.limit)) return fail('limit must be a whole number.');
  if (args.includeTrashed !== undefined && typeof args.includeTrashed !== 'boolean') return fail('includeTrashed must be true or false.');
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const limit = Number.isInteger(args.limit) ? Math.min(MAX_FIND_LIMIT, Math.max(1, Number(args.limit))) : DEFAULT_FIND_LIMIT;
  const includeTrashed = args.includeTrashed === true;
  const matches = host.notes().filter((n) => (includeTrashed || !n.trashed) && (query === '' || n.title.toLowerCase().includes(query) || (n.path !== null && comparablePath(n.path).includes(comparablePath(query)))));
  return done({ total: matches.length, notes: matches.slice(0, limit) });
}

function resolveOne(args: Record<string, unknown>, host: ControlHost): { note: NoteRow } | Failure {
  const rows = host.notes();
  const givenId = typeof args.id === 'string' ? args.id : '';
  const givenPath = typeof args.path === 'string' ? args.path : '';
  const givenTitle = typeof args.title === 'string' ? args.title : '';
  const given = [givenId, givenPath, givenTitle].filter((v) => v !== '').length;
  if (given !== 1) return fail('Give exactly one of id, path or title.');
  const matches = givenId ? rows.filter((n) => n.id === givenId) : givenPath ? rows.filter((n) => n.path !== null && comparablePath(n.path) === comparablePath(givenPath)) : rows.filter((n) => !n.trashed && sameText(n.title, givenTitle));
  if (matches.length === 0) return fail('No note matches.');
  if (matches.length > 1) return fail(matches.length + ' notes match; use an id.', matches.slice(0, MAX_CANDIDATES).map(candidateOf));
  return { note: matches[0] };
}

const COMMANDS: Record<string, CommandSpec> = {
  commands: {
    description: 'List every command with what it does and the arguments it takes.',
    args: '{}',
    run: () => done(Object.entries(COMMANDS).map(([name, { description, args }]) => ({ name, description, args }))),
  },
  ping: { description: 'Check that Notes is listening.', args: '{}', run: () => done('pong') },
  status: { description: 'Version, number of notes, and the history settings.', args: '{}', run: (_args, host) => done(host.status()) },
  'notes.find': {
    description: 'Find notes by title or file path. Returns ids, titles and paths, never note text.',
    args: '{ query?: string, limit?: number (1-200, default 50), includeTrashed?: boolean }',
    kinds: { limit: 'integer', includeTrashed: 'boolean' },
    run: (args, host) => findNotes(args, host),
  },
  'history.keepOut': {
    description: 'Keep one note out of the version history (on: true) or put it back in (on: false). Past versions are not rewritten.',
    args: '{ on: boolean, id?: string, path?: string, title?: string } (exactly one of id, path, title)',
    kinds: { on: 'boolean' },
    run: (args, host) => {
      if (typeof args.on !== 'boolean') return fail('Give on: true or on: false.');
      const found = resolveOne(args, host);
      if ('ok' in found) return found;
      host.setKeepOut(found.note.id, args.on);
      return done({ id: found.note.id, title: found.note.title, keepOutOfHistory: args.on });
    },
  },
  'app.update': {
    description: 'Update Notes to the newest version when it is behind (the same update as in Settings). restarting is true when Notes has begun quitting to install it; false means the update was started another way, for example a download page was opened. Answers before Notes quits; says why when there is nothing to update.',
    args: '{}',
    run: async (_args, host) => {
      const update = await host.update();
      return update.ok ? done({ restarting: update.restarting }) : fail(update.error || 'Notes could not update.');
    },
  },
  'app.restart': {
    description: 'Quit Notes the normal way, saving everything first, and start it again with the code on disk. Answers before Notes quits.',
    args: '{}',
    run: (_args, host) => {
      const restart = host.restart();
      return restart.ok ? done({ restarting: true }) : fail(restart.error || 'Notes could not restart.');
    },
  },
  'history.remote.get': { description: 'The git remote the version history is pushed to.', args: '{}', run: (_args, host) => done({ remote: host.getRemote() }) },
  'history.remote.set': {
    description: 'Set the git remote the version history is pushed to. Only https://github.com/<owner>/<repo> is accepted; an empty string clears it. Notes shows a notice in the window.',
    args: '{ url: string }',
    run: async (args, host) => {
      if (typeof args.url !== 'string') return fail('Give url: an https://github.com/<owner>/<repo> address, or an empty string to clear it.');
      const remote = parseHistoryRemote(args.url);
      if (remote === null) return fail('The history remote must be https://github.com/<owner>/<repo>, or an empty string to clear it.');
      await host.setRemote(remote);
      return done({ remote });
    },
  },
};

const COMMAND_NAMES = Object.keys(COMMANDS);

function sameToken(given: unknown, expected: string) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleLine(line: string, token: string, host: ControlHost): Promise<Reply> {
  let request: unknown;
  try { request = JSON.parse(line); } catch (_) { return fail('The request is not JSON.'); }
  if (!isRecord(request)) return fail('The request must be a JSON object.');
  if (!sameToken(request.token, token)) return fail('The token is wrong.');
  const name = typeof request.command === 'string' ? request.command : '';
  if (!Object.hasOwn(COMMANDS, name)) return fail('Unknown command "' + name + '". Commands: ' + COMMAND_NAMES.join(', ') + '.');
  const args = request.args === undefined ? {} : request.args;
  if (!isRecord(args)) return fail('args must be a JSON object.');
  try { return await COMMANDS[name].run(coerceArgs(COMMANDS[name].kinds, args), host); } catch (err) { return fail(errorMessage(err)); }
}

type Limits = { requestMs: number, commandMs: number };

function answerWithin(work: Promise<Reply>, ms: number): Promise<Reply> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Reply>((resolve) => { timer = setTimeout(() => resolve({ ok: false, pending: true, error: 'The command is taking too long and may still finish inside Notes; check status before trying again.' }), ms); timer.unref(); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function replyAndLinger(socket: net.Socket, reply: Reply) {
  if (socket.destroyed) return;
  socket.end(JSON.stringify(reply) + '\n', () => {
    if (socket.destroyed) return;
    const lingerTimer = setTimeout(() => socket.destroy(), REPLY_LINGER_MS);
    lingerTimer.unref();
    socket.once('close', () => clearTimeout(lingerTimer));
  });
}

function serveConnection(socket: net.Socket, token: string, host: ControlHost, limits: Limits) {
  let received = '';
  let handled = false;
  const requestDeadline = setTimeout(() => socket.destroy(), limits.requestMs);
  socket.setEncoding('utf8');
  socket.on('close', () => clearTimeout(requestDeadline));
  socket.on('end', () => { if (!handled) socket.destroy(); });
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk) => {
    if (handled) return;
    received += String(chunk);
    const end = received.indexOf('\n');
    const line = end === -1 ? received : received.slice(0, end);
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) { socket.destroy(); return; }
    if (end === -1) return;
    handled = true;
    clearTimeout(requestDeadline);
    answerWithin(handleLine(line, token, host), limits.commandMs).then((reply) => { replyAndLinger(socket, reply); }, () => socket.destroy());
  });
}

function ownsControlFile(file: string, token: string) {
  try {
    const current: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isRecord(current) && current.token === token;
  } catch (_) {
    return false;
  }
}

type ControlServer = { port: number, token: string, retire: () => void, close: () => Promise<void> };

function publishEndpoint(file: string, port: number, token: string, version: string) {
  const pending = file + '.' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(pending, { force: true });
  fs.writeFileSync(pending, JSON.stringify({ port, token, pid: process.pid, version }), { mode: 0o600, flag: 'wx' });
  fs.renameSync(pending, file);
}

async function startControl(options: { dataDir: string, host: ControlHost, token?: string, version?: string, requestMs?: number, commandMs?: number }): Promise<ControlServer> {
  const token = options.token || crypto.randomBytes(32).toString('hex');
  const limits = { requestMs: options.requestMs || REQUEST_TIMEOUT_MS, commandMs: options.commandMs || COMMAND_TIMEOUT_MS };
  const open = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    serveConnection(socket, token, options.host, limits);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const closed = new Promise<void>((resolve) => { server.once('close', () => resolve()); });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('The control channel could not read its port.'); }
  const file = path.join(options.dataDir, CONTROL_FILE);
  try {
    publishEndpoint(file, address.port, token, options.version || '');
  } catch (err) {
    server.close();
    throw err;
  }
  const retire = () => {
    if (ownsControlFile(file, token)) fs.rmSync(file, { force: true });
    server.close();
  };
  const close = () => {
    retire();
    for (const socket of open) socket.destroy();
    return closed;
  };
  return { port: address.port, token, retire, close };
}

export { COMMAND_NAMES, parseHistoryRemote, noteRowOf, handleLine, startControl };
export type { ControlHost, ControlServer, NoteRow, Reply };
