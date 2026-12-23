import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { startLocalAdmin } from '../src/local-admin.js';

const source = (name: string) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));
const NEW = '0.3.0', OLD = '0.2.0';

async function until(ready: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 1500; i++) { if (await ready()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail(`timed out: ${label}`);
}
function run(file: string, args: string[], env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ['--import', 'tsx', source(file), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
}
/** Raw HTTP over the socket, for requests the CLI would not send. */
function overSocket(socketPath: string, method: string, url: string, body?: unknown) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ socketPath, method, path: url, agent: false, headers: { 'Content-Type': 'application/json' } }, async res => resolve({ status: res.statusCode!, body: await text(res) }));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function central(t: TestContext, { setup = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-local-'));
  const releaseDir = path.join(dir, 'releases');
  await mkdir(releaseDir);
  await writeFile(path.join(releaseDir, 'manifest.json'), JSON.stringify({ payload: Buffer.from(JSON.stringify({ version: NEW })).toString('base64') }));
  const app = await createApp({ dataDir: path.join(dir, 'data'), publicUrl: 'http://localhost:3000', releaseDir });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const socketPath = path.join(dir, 'private', 'admin.sock');
  const local = await startLocalAdmin({ socketPath, app: app.app, audit: app.audit });
  t.after(async () => { await local.close(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  const setupToken = (await readFile(path.join(dir, 'data', 'setup-token'), 'utf8')).trim();
  if (setup) {
    const response = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'test-password-123', setupToken }) });
    assert.equal(response.status, 201);
  }
  const cli = async (args: string[], input = '') => {
    const child = run('admin-cli.ts', args, { ADMIN_SOCKET: socketPath });
    child.stdin.end(input);
    const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
    return { code: code as number, stdout, stderr };
  };
  const audit = () => app.audit.list(200).items;

  /** A fake agent. On agent.update it reconnects with `updatesTo`, or only accepts the request. */
  const agent = async (name: string, { version = OLD, updatesTo, reject, silent }: { version?: string; updatesTo?: string; reject?: string; silent?: boolean } = {}) => {
    const { code } = app.store.enrollment(name, 'root');
    const { serverId, token } = app.store.enroll(code, { hostname: name, os: 'linux', arch: 'amd64', version, executionUser: 'root' });
    const requests: { method: string; params: unknown }[] = [];
    let socket: WebSocket;
    const connect = async (current: string) => {
      const ws = socket = new WebSocket(`${base.replace('http:', 'ws:')}/agent`, { headers: { Authorization: `Bearer ${token}` } });
      ws.on('message', raw => {
        const message = JSON.parse(raw.toString());
        if (message.type !== 'request') return;
        requests.push({ method: message.method, params: message.params });
        if (silent) return;
        ws.send(JSON.stringify({ type: 'response', id: message.id, ...(reject ? { error: { code: 'UPDATE_FAILED', message: reject } } : { result: { accepted: true } }) }));
        if (updatesTo) setTimeout(() => { ws.close(1001); ws.once('close', () => setTimeout(() => void connect(updatesTo), 300)); }, 100);
      });
      await once(ws, 'open');
      ws.send(JSON.stringify({ type: 'hello', protocol: 1, hostname: name, os: 'linux', arch: 'amd64', version: current, user: 'root' }));
    };
    await connect(version);
    await until(() => app.hub.online(serverId), 'fake agent online');
    t.after(() => socket.terminate());
    return { id: serverId, requests };
  };
  return { dir, app, base, socketPath, local, setupToken, cli, audit, agent };
}

test('only the owner can open the socket, and closing removes it', async t => {
  const { socketPath, local } = await central(t);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  await local.close();
  assert.equal(existsSync(socketPath), false);
});

test('a directory others can open and a foreign file are refused', async t => {
  const { dir, app } = await central(t);
  const open = path.join(dir, 'open');
  await mkdir(open); await chmod(open, 0o755);
  await assert.rejects(startLocalAdmin({ socketPath: path.join(open, 'admin.sock'), app: app.app, audit: app.audit }), /only this user/);
  assert.equal(statSync(open).mode & 0o777, 0o755, 'an existing directory is not changed');
  const file = path.join(dir, 'private', 'file');
  await writeFile(file, 'keep');
  await assert.rejects(startLocalAdmin({ socketPath: file, app: app.app, audit: app.audit }), /not a socket/);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('a socket in use is left alone', async t => {
  const { app, socketPath } = await central(t);
  await assert.rejects(startLocalAdmin({ socketPath, app: app.app, audit: app.audit }), /in use/);
  assert.equal((await overSocket(socketPath, 'GET', '/api/servers')).status, 200);
});

test('TCP requests cannot claim to be the local administrator', async t => {
  const { base, socketPath, audit, agent } = await central(t);
  const { id, requests } = await agent('target');
  assert.equal((await overSocket(socketPath, 'GET', '/api/servers')).status, 200);
  const spoofs: Record<string, string>[] = [
    {}, { Host: 'localhost' }, { Host: socketPath }, { Host: 'unix' },
    { 'X-Forwarded-For': '127.0.0.1' }, { 'X-Forwarded-For': '' }, { 'X-Forwarded-For': 'unix:' }, { 'X-Real-IP': '127.0.0.1' },
    { Forwarded: 'for=127.0.0.1;host=localhost;proto=https' }, { 'X-Forwarded-Host': 'localhost' }, { 'X-Forwarded-Proto': 'unix' },
    { 'X-Local-Admin': '1' }, { 'X-Admin-Socket': socketPath }, { 'X-Hostherd-Local': 'true' }, { 'X-Hostherd-Actor': 'local-cli' },
    { 'X-Remote-User': 'owner' }, { 'X-Forwarded-User': 'owner' }, { 'Remote-User': 'local-cli' }, { 'X-Original-URL': '/api/servers' },
    { Authorization: 'Bearer local-cli' }, { Authorization: `Basic ${Buffer.from('local-cli:').toString('base64')}` },
    { Cookie: 'hostherd_session=local-cli' }, { Cookie: 'hostherd_session=' }, { Origin: 'http://localhost:3000' }, { 'User-Agent': 'local-cli' },
  ];
  const { port } = new URL(base);
  for (const headers of spoofs) for (const [method, url] of [['GET', '/api/servers'], ['POST', `/api/servers/${id}/update`]]) {
    // node:http sends Host and other headers that fetch would replace.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 401, `${method} ${JSON.stringify(headers)}`);
  }
  assert.equal(requests.length, 0);
  assert.equal(audit().some(event => event.actor === 'local-cli'), false);
});

test('the socket serves only administrator endpoints and cannot create the administrator', async t => {
  const { base, socketPath, setupToken, cli } = await central(t, { setup: false });
  const account = { username: 'intruder', password: 'test-password-123', setupToken };
  for (const url of ['/api/setup', '/api/setup/', '/API/setup', '/api/SETUP?x=1', '/api/setup#x', '/api/setup\\', 'http://localhost/api/setup', '//api/setup', '/api/login', '/api/agent/enroll', '/oauth/reg', '/mcp', '/healthz', '/']) {
    assert.equal((await overSocket(socketPath, 'POST', url, account)).status, 403, url);
  }
  // Without an administrator there is nobody to act as.
  assert.equal((await overSocket(socketPath, 'GET', '/api/servers')).status, 401);
  const refused = await cli(['servers']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /web console first/);
  assert.equal((await (await fetch(`${base}/api/me`)).json() as { setupRequired: boolean }).setupRequired, true);
});

test('servers and api commands work and writes are audited as local-cli', async t => {
  const { app, cli, audit, agent } = await central(t);
  const [current, old] = [await agent('current', { version: NEW }), await agent('old')];
  const [json, plain] = await Promise.all([cli(['servers', '--json']), cli(['servers'])]);
  assert.equal(json.code, 0, json.stderr);
  const listed = JSON.parse(json.stdout);
  assert.equal(listed.latestAgentVersion, NEW);
  assert.deepEqual(listed.servers.map((server: Record<string, unknown>) => [server.id, server.name, server.os, server.online, server.agentVersion, server.updateAvailable]),
    [[current.id, 'current', 'linux', true, NEW, false], [old.id, 'old', 'linux', true, OLD, true]]);
  assert.match(plain.stdout, new RegExp(`old +${old.id} +linux/amd64 +yes +${OLD} +${NEW}`));

  const renamed = await cli(['--json', 'api', 'patch', `/api/servers/${old.id}`, '{"name":"renamed"}']);
  assert.equal(renamed.code, 0, renamed.stderr);
  assert.equal(JSON.parse(renamed.stdout).name, 'renamed');
  // A token endpoint exists to return the secret; the audit log never holds it.
  const minted = await cli(['--json', 'api', 'POST', '/api/tokens', '-'], '{"name":"bot"}');
  const { token } = JSON.parse(minted.stdout);
  assert.match(token, /^hostherd_/);
  const [denied, bad, unknown, outside] = await Promise.all([
    cli(['--json', 'api', 'PATCH', `/api/servers/${old.id}`, '{"name":""}']), cli(['api', 'POST', '/api/tokens', '-'], '{"secret-canary'),
    cli(['api', 'GET', '/api/nothing']), cli(['api', 'GET', '/healthz']),
  ]);
  assert.equal(denied.code, 1); assert.equal(denied.stdout, ''); assert.equal(JSON.parse(denied.stderr).code, 'INVALID_INPUT');
  assert.equal(bad.code, 1); assert.equal(bad.stderr.includes('secret-canary'), false);
  assert.equal(unknown.code, 1);
  assert.equal(outside.code, 2);

  const writes = audit().filter(event => /^(POST|PATCH) /.test(event.action));
  assert.deepEqual(writes.map(event => [event.actor, event.action, event.result]).reverse(),
    [['local-cli', 'PATCH /api/servers/:id', 'ok'], ['local-cli', 'POST /api/tokens', 'ok'], ['local-cli', 'PATCH /api/servers/:id', 'error']]);
  assert.equal(JSON.stringify(app.store.db.prepare('SELECT * FROM audit_events').all()).includes(token), false);
});

test('update-agent waits for the new version and fails when it does not arrive', async t => {
  const { cli, audit, agent } = await central(t);
  const good = await agent('good', { updatesTo: NEW }), stuck = await agent('stuck'), broken = await agent('broken', { reject: 'no space left' });
  await agent('twin'); await agent('twin');
  const [updated, unconfirmed, rejected, ambiguous, missing] = await Promise.all([
    cli(['--json', 'update-agent', 'good', '--wait', '20']), cli(['--json', 'update-agent', stuck.id, '--wait', '1']),
    cli(['update-agent', 'broken']), cli(['--json', 'update-agent', 'twin']), cli(['--json', 'update-agent', 'nobody']),
  ]);
  assert.equal(updated.code, 0, updated.stderr);
  assert.deepEqual(JSON.parse(updated.stdout), { id: good.id, name: 'good', from: OLD, to: NEW, status: 'updated' });
  assert.deepEqual(good.requests, [{ method: 'agent.update', params: { manifestUrl: 'http://localhost:3000/downloads/manifest.json' } }]);
  assert.equal(unconfirmed.code, 1);
  assert.equal(JSON.parse(unconfirmed.stderr).code, 'UPDATE_NOT_CONFIRMED');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /no space left/);
  assert.equal(ambiguous.code, 1);
  assert.equal(JSON.parse(ambiguous.stderr).code, 'AMBIGUOUS_SERVER');
  assert.equal(JSON.parse(missing.stderr).code, 'SERVER_NOT_FOUND');
  assert.deepEqual(audit().filter(event => event.action === 'POST /api/servers/:id/update').map(event => [event.actor, event.target, event.result]).sort(),
    [['local-cli', good.id, 'ok'], ['local-cli', stuck.id, 'ok'], ['local-cli', broken.id, 'error']].sort());

  const again = await cli(['--json', 'update-agent', 'good']);
  assert.equal(JSON.parse(again.stdout).status, 'up_to_date');
  assert.equal(good.requests.length, 1, 'an up-to-date agent is not asked again');
});

test('update-all updates online agents and update-status reports them', async t => {
  const { app, cli, agent } = await central(t);
  await agent('one', { updatesTo: NEW }); await agent('two', { updatesTo: NEW }); await agent('new', { version: NEW });
  app.store.enroll(app.store.enrollment('away', 'root').code, { hostname: 'away', os: 'linux', arch: 'amd64', version: OLD, executionUser: 'root' });
  const all = await cli(['--json', 'update-all', '--wait=20']);
  assert.equal(all.code, 0, all.stderr + all.stdout);
  assert.deepEqual(JSON.parse(all.stdout).results.map((result: { name: string; status: string }) => [result.name, result.status]), [['one', 'updated'], ['two', 'updated'], ['away', 'offline']]);
  const status = JSON.parse((await cli(['--json', 'update-status'])).stdout);
  assert.deepEqual(status.servers.map((server: { name: string; updateAvailable: boolean; lastRequest: { actor: string } | null }) => [server.name, server.updateAvailable, server.lastRequest?.actor]),
    [['one', false, 'local-cli'], ['two', false, 'local-cli'], ['new', false, undefined], ['away', true, undefined]]);
  await agent('broken', { reject: 'no space left' });
  const failed = await cli(['--json', 'update-all']);
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).results.find((result: { name: string }) => result.name === 'broken').error, 'no space left');
});

test('a write is audited when the client disconnects before the response', async t => {
  const { socketPath, audit, agent } = await central(t);
  const { id, requests } = await agent('silent', { silent: true });
  const req = request({ socketPath, method: 'POST', path: `/api/servers/${id}/update`, agent: false });
  req.on('error', () => {});
  req.end();
  await until(() => requests.length === 1, 'update request');
  req.destroy();
  await until(() => audit().some(event => event.actor === 'local-cli' && event.target === id && event.result === 'error'), 'audit event');
});

test('the central process replaces a stale socket and removes it on shutdown', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-local-main-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'private', 'admin.sock');
  const port = await new Promise<number>(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });
  const start = async () => {
    const child = run('main.ts', [], { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: `http://localhost:${port}`, DATA_DIR: path.join(dir, 'data'), ADMIN_SOCKET: socketPath });
    child.stdout.resume(); child.stderr.resume();
    t.after(() => { child.kill('SIGKILL'); });
    // Answered by the socket itself, with no administrator set up.
    await until(() => overSocket(socketPath, 'GET', '/api/servers').then(response => response.status === 401, () => false), 'local socket');
    return child;
  };
  const first = await start();
  first.kill('SIGKILL'); await once(first, 'exit');
  assert.equal(existsSync(socketPath), true, 'a killed process leaves its socket');
  const second = await start();
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  second.kill('SIGTERM');
  assert.deepEqual(await once(second, 'exit'), [0, null]);
  assert.equal(existsSync(socketPath), false);
});
