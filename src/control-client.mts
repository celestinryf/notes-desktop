import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from './shared/helpers.mts';

const CONTROL_FILE = 'control.json';
const MAX_LINE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 60000;

type ControlEndpoint = { port: number, token: string };
type ControlReply = { ok: true, result: unknown } | { ok: false, error: string, candidates?: unknown[], pending?: boolean };
type PathEnv = { NOTES_APP_DATA_DIR?: string, APPDATA?: string, XDG_CONFIG_HOME?: string };

function dataDirFor(platform: NodeJS.Platform, home: string, env: PathEnv) {
  if (env.NOTES_APP_DATA_DIR) return path.resolve(env.NOTES_APP_DATA_DIR);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'notes-app');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'notes-app');
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'notes-app');
}

function defaultDataDir() {
  return dataDirFor(process.platform, os.homedir(), process.env);
}

function readEndpoint(dataDir: string): ControlEndpoint {
  let raw: string;
  try { raw = fs.readFileSync(path.join(dataDir, CONTROL_FILE), 'utf8'); } catch (_) { throw new Error('Notes is not running with its control channel on (no ' + CONTROL_FILE + ' in ' + dataDir + '). Start Notes and try again.'); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (_) { throw new Error(CONTROL_FILE + ' in ' + dataDir + ' is not valid JSON.'); }
  if (!isRecord(parsed) || !Number.isInteger(parsed.port) || typeof parsed.token !== 'string' || !parsed.token) throw new Error(CONTROL_FILE + ' in ' + dataDir + ' has no port and token.');
  return { port: Number(parsed.port), token: parsed.token };
}

function parseReply(line: string): ControlReply {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch (_) { throw new Error('Notes sent a reply that is not JSON.'); }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') throw new Error('Notes sent a reply in an unknown shape.');
  if (parsed.ok) return { ok: true, result: parsed.result };
  const error = typeof parsed.error === 'string' ? parsed.error : 'The command failed.';
  const failure: { ok: false, error: string, candidates?: unknown[], pending?: boolean } = { ok: false, error };
  if (Array.isArray(parsed.candidates)) failure.candidates = parsed.candidates;
  if (parsed.pending === true) failure.pending = true;
  return failure;
}

function sendRequest(endpoint: ControlEndpoint, command: string, args: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: endpoint.port });
    let received = '';
    let settled = false;
    const finish = (fn: () => void) => { if (settled) return; settled = true; socket.destroy(); fn(); };
    socket.setTimeout(timeoutMs, () => finish(() => reject(new Error('Notes did not answer in time.'))));
    socket.on('connect', () => socket.write(JSON.stringify({ token: endpoint.token, command, args }) + '\n'));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      received += String(chunk);
      if (received.length > MAX_LINE_BYTES * 16) finish(() => reject(new Error('Notes sent too much data.')));
      const end = received.indexOf('\n');
      if (end !== -1) finish(() => { try { resolve(parseReply(received.slice(0, end))); } catch (err) { reject(err); } });
    });
    socket.on('error', (err) => finish(() => reject(new Error('Could not reach Notes on port ' + endpoint.port + ': ' + err.message))));
    socket.on('close', () => finish(() => reject(new Error('Notes closed the connection without an answer.'))));
  });
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function parseValue(text: string): unknown {
  try { return JSON.parse(text); } catch (_) { return text; }
}

function parseCliArgs(argv: string[]): { command: string, args: Record<string, unknown> } {
  const [command, ...rest] = argv;
  if (!command || command.startsWith('-')) throw new Error('Give a command first, for example: status');
  if (rest.length === 1 && rest[0].trim().startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(rest[0]); } catch (_) { throw new Error('The JSON argument is not valid JSON.'); }
    if (!isRecord(parsed)) throw new Error('The JSON argument must be an object.');
    return { command, args: parsed };
  }
  const args: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!flag.startsWith('--') || flag.length < 3) throw new Error('Expected --name value, got "' + flag + '".');
    const name = flag.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) { args[name] = true; continue; }
    args[name] = parseValue(next);
    i++;
  }
  return { command, args };
}

async function runCli(argv: string[], dataDir = defaultDataDir()) {
  let parsed;
  try { parsed = parseCliArgs(argv); } catch (err) { return { code: 2, out: '', err: errorMessage(err) }; }
  try {
    const reply = await sendRequest(readEndpoint(dataDir), parsed.command, parsed.args);
    if (reply.ok) return { code: 0, out: JSON.stringify(reply.result, null, 2), err: '' };
    return { code: reply.pending ? 4 : 1, out: '', err: JSON.stringify({ error: reply.error, candidates: reply.candidates, pending: reply.pending }, null, 2) };
  } catch (err) {
    return { code: 3, out: '', err: errorMessage(err) };
  }
}

export { CONTROL_FILE, MAX_LINE_BYTES, errorMessage, dataDirFor, defaultDataDir, readEndpoint, sendRequest, parseCliArgs, parseValue, runCli };
export type { ControlEndpoint, ControlReply };
