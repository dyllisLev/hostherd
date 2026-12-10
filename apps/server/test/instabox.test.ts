import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { SecretBox } from '../src/instabox.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const KEY = 'ibk_' + 'a'.repeat(52);
const READ_ONLY_KEY = 'ibk_' + 'r'.repeat(52);
const MACHINE = 'm_agqxy7ei24b4inscqd3ecnloh4';

/** A fake instaBox API: one machine, keys, and the lifecycle calls server_wake uses. */
function fakeInstabox() {
  const machine: Record<string, unknown> = { id: MACHINE, name: 'no1', state: 'suspended', autoSuspendedAt: new Date().toISOString(), cooldownUntil: null, operationId: null, runtime: { processesPreserved: true } };
  const calls: { method: string; path: string; key?: string; idempotency?: string; body: string }[] = [];
  let onRunning: () => void = () => {};
  const error = (res: import('node:http').ServerResponse, status: number, code: string, extra: Record<string, unknown> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message: code, requestId: 'r', retryable: false, operationId: null, ...extra } }));
  };
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url!, 'http://x');
    const key = req.headers['x-api-key'] as string | undefined;
    calls.push({ method: req.method!, path: url.pathname, key, idempotency: req.headers['idempotency-key'] as string | undefined, body });
    if (key !== KEY && key !== READ_ONLY_KEY) { error(res, 401, 'invalid_key'); return; }
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url.pathname.startsWith('/v1/operations/')) { json(200, { id: url.pathname.split('/').pop(), state: 'succeeded', error: null }); return; }
    const match = /^\/v1\/machines\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
    if (!match || match[1] !== MACHINE) { error(res, 404, 'not_found'); return; }
    const action = match[2];
    if (req.method === 'GET' && !action) { json(200, machine); return; }
    if (key === READ_ONLY_KEY) { error(res, 403, 'missing_scope'); return; }
    if (body && Object.keys(JSON.parse(body)).length) { error(res, 400, 'unknown_field'); return; }
    if (action === 'wake') {
      if (machine.state !== 'running' && !machine.autoSuspendedAt) { error(res, 409, 'machine_not_running'); return; }
      Object.assign(machine, { state: 'running', autoSuspendedAt: null }); onRunning(); json(200, machine); return;
    }
    if (action === 'resume' || action === 'start') {
      Object.assign(machine, { state: 'running', autoSuspendedAt: null }); onRunning();
      json(202, { id: `op_${action}`, machineId: MACHINE, type: action, state: 'queued', error: null }); return;
    }
    error(res, 400, 'bad_request');
  });
  return { server, machine, calls, set onRunning(fn: () => void) { onRunning = fn; } };
}

test('secret box round-trips, binds to its record and keeps its key file private', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-secret-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const box = new SecretBox(dir);
  const sealed = box.seal(KEY, 'server-a');
  assert.ok(!sealed.includes(KEY));
  assert.equal(new SecretBox(dir).open(sealed, 'server-a'), KEY);
  assert.throws(() => box.open(sealed, 'server-b'), /cannot be read/);
  const { statSync } = await import('node:fs');
  assert.equal(statSync(path.join(dir, 'secret-key')).mode & 0o777, 0o600);
});

test('instaBox link stores a checked key encrypted and server_wake wakes, resumes or starts the machine', async t => {
  const api = fakeInstabox();
  await new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-instabox-'));
  const app = await createApp({ dataDir: dir, publicUrl: 'https://hostherd.example', instaboxApiUrl: `http://127.0.0.1:${(api.server.address() as { port: number }).port}` });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  t.after(async () => { await app.close(); api.server.close(); await rm(dir, { recursive: true, force: true }); });
  const setupToken = (await readFile(path.join(dir, 'setup-token'), 'utf8')).trim();
  const setup = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'test-password-123', setupToken }) });
  const cookie = setup.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const web = async <T = Record<string, unknown>>(method: string, url: string, body?: unknown) => {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as T };
  };
  const pat = (await web<{ token: string }>('POST', '/api/tokens', { name: 'wake-ai' })).body;
  const { code } = app.store.enrollment('instaBox_no1');
  const credentials = await (await fetch(`${base}/api/agent/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, hostname: 'instabox-no1', os: 'linux', arch: 'amd64', version: '0.1.6', executionUser: 'user' }) })).json() as { token: string; serverId: string };
  const { serverId } = credentials;
  // The agent connects once the machine runs, as a real one reconnects after a resume.
  let agent: WebSocket | undefined;
  const connectAgent = async () => {
    if (agent) return;
    agent = new WebSocket(`${base.replace('http:', 'ws:')}/agent`, { headers: { Authorization: `Bearer ${credentials.token}` } });
    agent.on('message', raw => { const m = JSON.parse(raw.toString()); if (m.type === 'request') agent!.send(JSON.stringify({ type: 'response', id: m.id, result: {} })); });
    await once(agent, 'open');
    agent.send(JSON.stringify({ type: 'hello', protocol: 1, hostname: 'instabox-no1', os: 'linux', arch: 'amd64', version: '0.1.6', user: 'user' }));
  };
  const disconnectAgent = async () => { if (!agent) return; const closed = once(agent, 'close'); agent.close(); await closed; agent = undefined; for (let i = 0; i < 100 && app.hub.online(serverId); i++) await sleep(10); };
  api.onRunning = () => { setTimeout(() => void connectAgent(), 200); };
  t.after(() => agent?.close());

  const client = new Client({ name: 'wake-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pat.token}` } } }));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { isError: Boolean(result.isError), body: JSON.parse(result.content[0].text) };
  };

  // No link yet: nothing is sent to instaBox.
  assert.deepEqual(await web('GET', `/api/servers/${serverId}/instabox`), { status: 200, body: { link: null } });
  const unlinked = await call('server_wake', { serverId });
  assert.equal(unlinked.isError, true);
  assert.equal(unlinked.body.code, 'INSTABOX_NOT_CONFIGURED');
  assert.equal(api.calls.length, 0);

  // Format, key and scope checks keep a bad key out.
  assert.equal((await web('PUT', `/api/servers/${serverId}/instabox`, { machineId: MACHINE, apiKey: 'ibk_short' })).body.code, 'INSTABOX_KEY_FORMAT');
  assert.equal((await web('PUT', `/api/servers/${serverId}/instabox`, { machineId: MACHINE, apiKey: 'ibk_' + 'b'.repeat(52) })).body.code, 'INSTABOX_KEY_INVALID');
  assert.equal((await web('PUT', `/api/servers/${serverId}/instabox`, { machineId: MACHINE, apiKey: READ_ONLY_KEY })).body.code, 'INSTABOX_KEY_SCOPE');
  assert.equal((await web('PUT', `/api/servers/${serverId}/instabox`, { machineId: 'm_missing0000', apiKey: KEY })).body.code, 'INSTABOX_MACHINE_NOT_FOUND');
  assert.deepEqual((await web('GET', `/api/servers/${serverId}/instabox`)).body, { link: null });
  // The scope check does not wake the machine.
  assert.equal(api.machine.state, 'suspended');

  const saved = await web<{ link: Record<string, unknown> }>('PUT', `/api/servers/${serverId}/instabox`, { machineId: MACHINE, apiKey: KEY });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.link.keyHint, 'ibk_…aaaa');
  assert.equal(saved.body.link.keyStatus, 'valid');
  assert.ok(!JSON.stringify(saved.body).includes(KEY));
  const stored = app.store.db.prepare('SELECT key_cipher FROM instabox_links WHERE server_id=?').get(serverId) as { key_cipher: string };
  assert.ok(!stored.key_cipher.includes(KEY), 'the key is not stored in plain text');
  assert.equal(api.machine.state, 'suspended');
  const listed = await call('servers_list', {});
  assert.equal(listed.body.find((s: { id: string }) => s.id === serverId).wakeable, true);

  // An idle-paused machine gets wake; concurrent calls share one wake.
  api.calls.length = 0;
  const [first, second] = await Promise.all([call('server_wake', { serverId }), call('server_wake', { serverId })]);
  assert.equal(first.isError, false, JSON.stringify(first.body));
  assert.deepEqual(first.body, second.body);
  assert.equal(first.body.previousState, 'suspended');
  assert.equal(first.body.action, 'wake');
  assert.equal(first.body.ready, true);
  assert.equal(first.body.processesPreserved, true);
  assert.equal(api.calls.filter(c => c.path.endsWith('/wake')).length, 1);

  // Already running: no lifecycle call.
  api.calls.length = 0;
  const running = await call('server_wake', { serverId });
  assert.equal(running.body.alreadyRunning, true);
  assert.equal(running.body.action, 'none');
  assert.deepEqual(api.calls.map(c => c.method), ['GET']);

  // A machine paused by hand is resumed, and a stopped one started, without approval.
  for (const [state, action] of [['suspended', 'resume'], ['stopped', 'start']] as const) {
    await disconnectAgent();
    Object.assign(api.machine, { state, autoSuspendedAt: null });
    api.calls.length = 0;
    const woke = await call('server_wake', { serverId });
    assert.equal(woke.isError, false, JSON.stringify(woke.body));
    assert.equal(woke.body.action, action);
    assert.equal(woke.body.operationId, `op_${action}`);
    assert.equal(woke.body.ready, true);
    const post = api.calls.find(c => c.method === 'POST')!;
    assert.match(post.idempotency ?? '', /^[0-9a-f-]{36}$/);
    assert.equal(post.key, KEY);
  }

  // Cooldown is reported from the machine without a lifecycle call.
  await disconnectAgent();
  const until = new Date(Date.now() + 600_000).toISOString();
  Object.assign(api.machine, { state: 'suspended', autoSuspendedAt: new Date().toISOString(), cooldownUntil: until });
  api.calls.length = 0;
  const cooling = await call('server_wake', { serverId });
  assert.equal(cooling.body.code, 'INSTABOX_COOLDOWN');
  assert.match(cooling.body.error, new RegExp(until.slice(0, 16)));
  assert.deepEqual(api.calls.map(c => c.method), ['GET']);
  api.machine.cooldownUntil = null;

  // Wakes are in the audit log without the key.
  const audit = await web<{ items: { action: string; actor: string; result: string; detail: Record<string, unknown> }[] }>('GET', '/api/audit-events?limit=200');
  const wakes = audit.body.items.filter(item => item.action === 'instabox.wake');
  assert.ok(wakes.some(item => item.result === 'ok' && item.actor.startsWith('mcp:pat:') && item.detail.call === 'wake'));
  assert.ok(wakes.some(item => item.result === 'error' && item.detail.code === 'INSTABOX_COOLDOWN'));
  assert.ok(!JSON.stringify(audit.body).includes(KEY));

  // A rejected key is marked invalid; re-verifying reports it.
  const revoked = (app.instabox as unknown as { box: SecretBox }).box.seal('ibk_' + 'c'.repeat(52), serverId);
  app.store.db.prepare('UPDATE instabox_links SET key_cipher=? WHERE server_id=?').run(revoked, serverId);
  assert.equal((await call('server_wake', { serverId })).body.code, 'INSTABOX_KEY_INVALID');
  assert.equal((await web<{ link: { keyStatus: string } }>('GET', `/api/servers/${serverId}/instabox`)).body.link.keyStatus, 'invalid');
  assert.equal((await web('POST', `/api/servers/${serverId}/instabox/verify`)).body.code, 'INSTABOX_KEY_INVALID');

  // Replacing the key, then removing the link.
  assert.equal((await web<{ link: { keyStatus: string } }>('PUT', `/api/servers/${serverId}/instabox`, { machineId: MACHINE, apiKey: KEY })).body.link.keyStatus, 'valid');
  assert.equal((await web<{ link: { keyStatus: string } }>('POST', `/api/servers/${serverId}/instabox/verify`)).body.link.keyStatus, 'valid');
  assert.deepEqual((await web('DELETE', `/api/servers/${serverId}/instabox`)).body, { ok: true });
  assert.equal((await call('server_wake', { serverId })).body.code, 'INSTABOX_NOT_CONFIGURED');
});
