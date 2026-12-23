import { request as httpRequest, type IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { text } from 'node:stream/consumers';
import { DEFAULT_ADMIN_SOCKET } from './local-admin.js';

const USAGE = `Usage: node admin-cli.js [--json] <command>

  servers                              List servers and available agent updates
  update-agent <name|id> [--wait [s]]  Update one agent
  update-all [--wait [s]]              Update every outdated agent that is online
  update-status                        Agent versions and recent update requests
  api <METHOD> </api/path> [body|-]    Call any administrator endpoint; - reads the JSON body from stdin

  --wait [seconds]  Succeed only once the agent has reconnected with the new version (default 300)
  --json            Print JSON; errors are JSON on stderr
  --                End of options, for a server name that starts with --

Runs as the central server's user, inside its container:
  docker exec <container> node apps/server/dist/admin-cli.js servers`;
const DEFAULT_WAIT_SECONDS = 300;
const POLL_MS = 1000;
/** Longer than the central server waits for an agent to answer. */
const REQUEST_TIMEOUT_MS = 60_000;

interface Server { id: string; name: string; os: string; arch: string; version: string; online: boolean; fault: string | null }
interface AuditEvent { at: string; actor: string; action: string; target: string | null; result: string }
interface UpdateResult { id: string; name: string; status: 'requested' | 'updated' | 'up_to_date' | 'offline' | 'failed'; from: string; to: string; code?: string; error?: string }

class CliError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const usage = (problem: string) => new CliError('USAGE', `${problem}\n\n${USAGE}`);

const socketPath = process.env.ADMIN_SOCKET || DEFAULT_ADMIN_SOCKET;

function send(method: string, path: string, body?: string, timeoutMs?: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath, method, path, agent: false,
      headers: { Host: 'localhost', ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) },
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    }, resolve);
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(error.code ?? '')) {
        reject(new CliError('CENTRAL_UNREACHABLE', `Cannot open the admin socket ${socketPath} (${error.code}). Run this inside the central container, as its user, while the server is running.`));
      } else if (error.name === 'AbortError' || error.name === 'TimeoutError') reject(new CliError('TIMEOUT', 'The central server did not answer in time.'));
      else reject(new CliError('CONNECTION_FAILED', `The connection to the central server failed: ${error.message}`));
    });
    req.end(body);
  });
}

async function failure(res: IncomingMessage): Promise<CliError> {
  const raw = await text(res);
  let body: { code?: unknown; error?: unknown } | undefined;
  try { body = JSON.parse(raw); } catch { /* not a JSON answer */ }
  const code = typeof body?.code === 'string' ? body.code : `HTTP_${res.statusCode}`;
  // The socket itself signs in, so this only happens before the first setup.
  if (code === 'LOGIN_REQUIRED') return new CliError('SETUP_REQUIRED', 'No administrator exists yet. Create it in the web console first.');
  return new CliError(code, typeof body?.error === 'string' ? body.error : `The request failed with HTTP ${res.statusCode}.`);
}
const succeeded = (res: IncomingMessage) => res.statusCode! >= 200 && res.statusCode! < 300;

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body === undefined ? undefined : JSON.stringify(body), REQUEST_TIMEOUT_MS);
  if (!succeeded(res)) throw await failure(res);
  return JSON.parse(await text(res)) as T;
}

/** True when `current` is an older dotted version than `latest`; the same comparison as the web console. */
function isOlder(current: string, latest: string | null): boolean {
  if (!current || !latest) return false;
  const a = current.split(/[.+-]/).map(Number), b = latest.split(/[.+-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return false;
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

async function overview() {
  const [servers, settings] = await Promise.all([
    call<Server[]>('GET', '/api/servers'), call<{ agentVersion: string | null }>('GET', '/api/settings'),
  ]);
  return { servers, latest: settings.agentVersion };
}
function requireRelease(latest: string | null): string {
  if (!latest) throw new CliError('NO_AGENT_RELEASE', 'The central server has no agent release to offer.');
  return latest;
}

function findServer(servers: Server[], wanted: string): Server {
  const matches = servers.filter(server => server.id === wanted || server.name === wanted);
  if (!matches.length) throw new CliError('SERVER_NOT_FOUND', `No server has the name or ID "${wanted}".`);
  if (matches.length > 1) throw new CliError('AMBIGUOUS_SERVER', `${matches.length} servers match "${wanted}". Use an ID: ${matches.map(server => server.id).join(', ')}`);
  return matches[0];
}

async function waitForVersion(id: string, version: string, deadline: number) {
  let last: Server | undefined;
  for (;;) {
    last = await call<Server>('GET', `/api/servers/${id}`);
    if (last.online && last.version === version) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, Math.max(0, deadline - Date.now()))));
  }
  throw new CliError('UPDATE_NOT_CONFIRMED', `The agent did not reconnect with ${version} in time (now ${last.online ? 'online' : 'offline'}, version ${last.version || 'unknown'}${last.fault ? `, fault: ${last.fault}` : ''}).`);
}

async function update(server: Server, to: string, waitSeconds?: number): Promise<UpdateResult> {
  const base = { id: server.id, name: server.name, from: server.version, to };
  try {
    // The wait covers the whole update, including the request itself.
    const deadline = Date.now() + (waitSeconds ?? 0) * 1000;
    await call('POST', `/api/servers/${server.id}/update`);
    if (waitSeconds === undefined) return { ...base, status: 'requested' };
    await waitForVersion(server.id, to, deadline);
    return { ...base, status: 'updated' };
  } catch (error) {
    return { ...base, status: 'failed', code: error instanceof CliError ? error.code : 'FAILED', error: message(error) };
  }
}

/** Names and versions come from other machines; keep control characters out of the terminal. */
const clean = (value: unknown) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
function table(header: string[], rows: unknown[][]): string {
  const cells = [header, ...rows.map(row => row.map(value => clean(value) || '-'))];
  const widths = header.map((_, column) => Math.max(...cells.map(row => row[column].length)));
  return cells.map(row => row.map((value, column) => value.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}
const print = (value: string) => { process.stdout.write(value.endsWith('\n') ? value : value + '\n'); };
const describe = (result: UpdateResult) => clean(({
  requested: `${result.name}: update requested (${result.from} -> ${result.to})`,
  updated: `${result.name}: updated (${result.from} -> ${result.to})`,
  up_to_date: `${result.name}: already up to date (${result.to})`,
  offline: `${result.name}: offline, not updated (${result.from})`,
  failed: `${result.name}: failed: ${result.error}`,
})[result.status]);

interface Options { json: boolean; wait?: number; args: string[] }
function parse(argv: string[]): Options {
  const options: Options = { json: false, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { options.args.push(...argv.slice(i + 1)); break; }
    if (arg === '--json') options.json = true;
    else if (arg === '--wait') options.wait = /^\d+$/.test(argv[i + 1] ?? '') ? Number(argv[++i]) : DEFAULT_WAIT_SECONDS;
    else if (/^--wait=\d+$/.test(arg)) options.wait = Number(arg.slice('--wait='.length));
    else if (arg.startsWith('--')) throw usage(`Unknown option ${arg}`);
    else options.args.push(arg);
  }
  return options;
}

async function api(args: string[], json: boolean) {
  const [method, path, input] = args;
  if (!method || !/^[a-z]+$/i.test(method) || !path || args.length > 3) throw usage('api needs a method, a path and at most one body.');
  if (!path.startsWith('/api/')) throw usage('The path must start with /api/.');
  if (/[^\x21-\x7e]/.test(path)) throw usage('Percent-encode spaces and non-ASCII characters in the path.');
  const body = input === '-' ? await text(process.stdin) : input;
  if (body !== undefined) {
    // The parser message can quote the input, which may hold a secret.
    try { JSON.parse(body); } catch { throw new CliError('INVALID_JSON', 'The body is not valid JSON.'); }
  }
  const res = await send(method.toUpperCase(), path, body);
  if (!succeeded(res)) throw await failure(res);
  // Downloads and event streams are passed through as they arrive.
  if (!res.headers['content-type']?.startsWith('application/json')) { await pipeline(res, process.stdout, { end: false }); return; }
  const value: unknown = JSON.parse(await text(res));
  print(JSON.stringify(value, null, json ? undefined : 2));
}

async function run({ json, wait, args: [command, ...args] }: Options): Promise<boolean> {
  const noArguments = () => { if (args.length) throw usage(`${command} takes no arguments.`); };
  if (wait !== undefined && command !== 'update-agent' && command !== 'update-all') throw usage('--wait is only for update-agent and update-all.');
  switch (command) {
    case 'servers': {
      noArguments();
      const { servers, latest } = await overview();
      const items = servers.map(({ id, name, os, arch, online, version }) => ({ id, name, os, arch, online, agentVersion: version, updateAvailable: isOlder(version, latest) }));
      print(json ? JSON.stringify({ latestAgentVersion: latest, servers: items })
        : table(['NAME', 'ID', 'OS', 'ONLINE', 'AGENT', 'UPDATE'], items.map(item => [item.name, item.id, `${item.os}/${item.arch}`, item.online ? 'yes' : 'no', item.agentVersion, item.updateAvailable ? latest : '-'])));
      return true;
    }
    case 'update-agent': {
      if (args.length !== 1) throw usage('update-agent needs one server name or ID.');
      const { servers, latest } = await overview();
      const server = findServer(servers, args[0]), to = requireRelease(latest);
      let result: UpdateResult;
      if (server.version === to) result = { id: server.id, name: server.name, from: server.version, to, status: 'up_to_date' };
      else if (!isOlder(server.version, to)) throw new CliError('NOT_OLDER', `The agent version ${server.version || 'unknown'} is not older than the offered ${to}; agents refuse downgrades.`);
      else result = await update(server, to, wait);
      if (result.status === 'failed') throw new CliError(result.code!, `${result.name}: ${result.error}`);
      print(json ? JSON.stringify(result) : describe(result));
      return true;
    }
    case 'update-all': {
      noArguments();
      const { servers, latest } = await overview();
      const to = requireRelease(latest);
      const results = await Promise.all(servers.filter(server => isOlder(server.version, to)).map(server =>
        server.online ? update(server, to, wait) : { id: server.id, name: server.name, from: server.version, to, status: 'offline' as const }));
      print(json ? JSON.stringify({ latestAgentVersion: to, results }) : results.map(describe).join('\n') || `No agent is older than ${to}.`);
      return results.every(result => result.status !== 'failed');
    }
    case 'update-status': {
      noArguments();
      const [{ servers, latest }, audit] = await Promise.all([overview(), call<{ items: AuditEvent[] }>('GET', '/api/audit-events?limit=200')]);
      const items = servers.map(({ id, name, online, version, fault }) => {
        // Newest first; a request older than the last 200 audit events is not shown.
        const event = audit.items.find(item => item.target === id && item.action === 'POST /api/servers/:id/update');
        return {
          id, name, online, agentVersion: version, updateAvailable: isOlder(version, latest), fault,
          lastRequest: event ? { at: event.at, actor: event.actor, result: event.result } : null,
        };
      });
      print(json ? JSON.stringify({ latestAgentVersion: latest, servers: items })
        : `Offered agent version: ${clean(latest) || 'none'}\n` + table(['NAME', 'ONLINE', 'AGENT', 'STATE', 'LAST UPDATE REQUEST', 'FAULT'], items.map(item => [
          item.name, item.online ? 'yes' : 'no', item.agentVersion, item.updateAvailable ? 'outdated' : 'current',
          item.lastRequest && `${item.lastRequest.at} ${item.lastRequest.actor} ${item.lastRequest.result}`, item.fault])));
      return true;
    }
    case 'api': await api(args, json); return true;
    case undefined: throw usage('A command is required.');
    default: throw usage(`Unknown command ${command}.`);
  }
}

const argv = process.argv.slice(2);
if (argv.length === 1 && ['help', '--help', '-h'].includes(argv[0])) print(USAGE);
else {
  try { if (!await run(parse(argv))) process.exitCode = 1; }
  catch (error) {
    const code = error instanceof CliError ? error.code : 'FAILED';
    process.stderr.write((argv.includes('--json') ? JSON.stringify({ code, error: message(error) }) : `Error: ${message(error)}`) + '\n');
    process.exitCode = code === 'USAGE' ? 2 : 1;
  }
}
