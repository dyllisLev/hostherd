import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { createApp, type AppOptions } from '../src/app.js';
import { RateLimitedLog } from '../src/log.js';
import { STALE_OPEN_JOB_MS, Store } from '../src/store.js';
import { MetricsStore } from '../src/metrics.js';
import { inputChunks } from '../../web/src/lib/terminal-input.js';

const DAY = 86400_000, MIB = 1024 * 1024;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(predicate: () => boolean, label = 'condition became true') {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await sleep(20); }
  assert.ok(predicate(), label);
}
const iso = (ms: number) => new Date(ms).toISOString();
const job = (status: string, startedAt: string, extra: object = {}) => ({ id: randomUUID(), kind: 'job' as const, path: '/', cmd: 'build', status, startedAt, ...extra });
const disk = (free: () => number) => ({ reserveBytes: 100 * MIB, statfs: () => ({ bavail: free(), blocks: 10_000 * MIB, bsize: 1 }) });

async function storeFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-reliability-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const enroll = (name: string) => store.enroll(store.enrollment(name).code, { hostname: name, executionUser: 'root' }).serverId;
  return { dir, store, enroll };
}
type Message = { type: string; id?: string; jobId?: string; offset?: number; method?: string; params?: any; cursors?: Record<string, number> };
async function appFixture(t: TestContext, options: Partial<AppOptions> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-reliability-'));
  const app = await createApp({ dataDir: dir, publicUrl: 'http://localhost:3000', ...options });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });
  const setupToken = (await readFile(path.join(dir, 'setup-token'), 'utf8')).trim();
  const setup = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'test-password-123', setupToken }) });
  const cookie = setup.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const web = async <T = any>(method: string, url: string, body?: unknown) =>
    (await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) })).json() as Promise<T>;
  const { serverId, token } = app.store.enroll(app.store.enrollment('target').code, { hostname: 'target', os: 'linux', executionUser: 'root' });
  const connect = async (reply?: (message: Message, send: (value: unknown) => void) => void) => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/agent`, { headers: { Authorization: `Bearer ${token}` } });
    t.after(() => ws.terminate());
    const messages: Message[] = [];
    const send = (value: unknown) => ws.send(JSON.stringify(value));
    ws.on('message', raw => { const message = JSON.parse(raw.toString()) as Message; messages.push(message); if (message.type === 'request') reply?.(message, send); });
    await once(ws, 'open');
    send({ type: 'hello', protocol: 1, version: '1.0.0', hostname: 'target', os: 'linux', arch: 'amd64', user: 'root', capabilities: ['metrics'] });
    await eventually(() => messages.some(message => message.type === 'welcome'));
    return { ws, send, messages, acks: () => messages.filter(message => message.type === 'ack').map(message => message.offset) };
  };
  return { app, base, cookie, dir, web, serverId, connect, close };
}
async function receiver(t: TestContext) {
  const received: any[] = [];
  const server = createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { received.push(JSON.parse(body)); res.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { received, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/` };
}
function captureLog(t: TestContext) {
  const lines: string[] = [];
  const original = { log: console.log, error: console.error };
  console.log = console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  t.after(() => Object.assign(console, original));
  return lines;
}

test('a long-running job is closed as lost only after its server was away for a day', async t => {
  const { store, enroll } = await storeFixture(t);
  const serverId = enroll('target'), now = Date.now();
  const running = job('running', iso(now - 3 * DAY));
  store.saveJob(serverId, running);
  store.seen(serverId);
  await store.cleanup(now);
  assert.equal(store.job(running.id).status, 'running', 'a short disconnect does not end the job');
  await store.cleanup(now + STALE_OPEN_JOB_MS + 60_000);
  assert.equal(store.job(running.id).errorCode, 'RESULT_LOST');

  store.saveJob(serverId, running);
  const reopened = store.job(running.id);
  assert.equal(reopened.status, 'running');
  assert.equal(reopened.endedAt, undefined); assert.equal(reopened.error, undefined);
  assert.equal((store.db.prepare('SELECT ended_at FROM jobs WHERE id=?').get(running.id) as { ended_at: string | null }).ended_at, null);

  await store.cleanup(now + 2 * DAY);
  assert.equal(store.job(running.id).status, 'lost');
  store.saveJob(serverId, { ...running, status: 'completed', endedAt: iso(now), exitCode: 0 });
  assert.equal(store.job(running.id).status, 'completed', 'the real result replaces a lost one');
  store.saveJob(serverId, running);
  assert.equal(store.job(running.id).status, 'completed', 'a real result is final');
});

test('a job that expired as lost is stored again when its server returns with it', async t => {
  const { store, enroll } = await storeFixture(t);
  const serverId = enroll('target'), now = Date.now();
  const running = job('running', iso(now - 40 * DAY)), old = job('completed', iso(now - 40 * DAY), { endedAt: iso(now - 39 * DAY) });
  store.saveJob(serverId, running); store.saveJob(serverId, old);
  await store.appendOutput(serverId, old.id, 0, Buffer.from('old'));
  store.db.prepare("UPDATE jobs SET state='{}',expired=1").run();
  store.saveJob(serverId, running); store.saveJob(serverId, old);
  assert.equal(store.job(running.id).status, 'running');
  assert.throws(() => store.job(old.id), { code: 'JOB_NOT_FOUND' }, 'a job past retention stays expired');
  await rm(store.outputPath(old.id));
  assert.equal(await store.appendOutput(serverId, old.id, 3, Buffer.from('late')), 7, 'late output is confirmed');
  assert.equal(existsSync(store.outputPath(old.id)), false, 'and not stored');
});

test('expired job rows are removed once the agent has pruned the job, and not while the server is away', async t => {
  const { store, enroll } = await storeFixture(t);
  const now = Date.now();
  const online = enroll('online'), away = enroll('away'), deleted = enroll('deleted');
  const at = (days: number) => job('completed', iso(now - days * DAY), { endedAt: iso(now - days * DAY) });
  const jobs = { old: at(61), recent: at(40), away: at(61), deleted: at(40) };
  store.saveJob(online, jobs.old); store.saveJob(online, jobs.recent); store.saveJob(away, jobs.away); store.saveJob(deleted, jobs.deleted);
  const ids = () => (store.db.prepare('SELECT id FROM jobs').pluck().all() as string[]).sort();
  await store.cleanup(now, id => id === online ? now - 60_000 : undefined);
  assert.equal(ids().length, 4, 'a server that just connected may still report old jobs');
  store.deleteServer(deleted);
  await store.cleanup(now, id => id === online ? now - 2 * 3600_000 : undefined);
  assert.deepEqual(ids(), [jobs.recent.id, jobs.away.id].sort());
});

test('the index migration runs from the previous schema and keeps data usable by the previous version', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-migrate-'));
  try {
    let store = new Store(dir);
    const serverId = store.enroll(store.enrollment('target').code, { hostname: 't', executionUser: 'root' }).serverId;
    store.saveJob(serverId, job('completed', iso(Date.now()), { endedAt: iso(Date.now()) }));
    // The schema as the previous version left it.
    store.db.exec('DROP INDEX jobs_recent; DROP INDEX jobs_status; DROP INDEX jobs_server_recent; CREATE INDEX jobs_started ON jobs(kind, started_at); PRAGMA user_version=3;');
    store.close();
    store = new Store(dir);
    assert.equal(store.db.pragma('user_version', { simple: true }), 5);
    assert.equal(store.jobPage({ kind: 'job', limit: 10, offset: 0 }).total, 1);
    const columns = (store.db.pragma('table_info(jobs)') as { name: string }[]).map(column => column.name);
    assert.deepEqual(columns, ['id', 'server_id', 'kind', 'state', 'output_bytes', 'ended_at', 'expired', 'status', 'started_at', 'label'], 'no column changed');
    const plan = (sql: string) => (store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all() as { detail: string }[]).map(row => row.detail).join('\n');
    assert.match(plan("SELECT sum(status='failed'), count(*) FROM jobs WHERE expired=0 AND kind='job' AND started_at>='x'"), /SEARCH jobs USING COVERING INDEX jobs_recent/);
    assert.doesNotMatch(plan("SELECT j.* FROM jobs j WHERE j.expired=0 AND j.kind='job' ORDER BY j.started_at DESC LIMIT 8"), /TEMP B-TREE/);
    store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a resent sync writes and announces only the jobs that changed', async t => {
  const { app, serverId, connect } = await appFixture(t);
  const now = Date.now();
  const jobs = Array.from({ length: 1200 }, (_, i) => job('completed', iso(now - i * 1000), { endedAt: iso(now) }));
  let agent = await connect();
  let events = 0;
  app.store.on('job', () => { events++; });
  agent.send({ type: 'state', jobs });
  await eventually(() => events === 1200);
  agent.ws.close(); await once(agent.ws, 'close');
  events = 0;
  agent = await connect();
  const last = job('running', iso(now));
  agent.send({ type: 'state', jobs: [...jobs, last] });
  await eventually(() => app.store.jobs('job', serverId).some(item => item.id === last.id));
  assert.equal(events, 1);
  assert.deepEqual(app.store.saveJobStates(serverId, jobs).saved, []);
});

test('low storage pauses output without dropping the agent, is reported once, and resumes', async t => {
  let free = 1000 * MIB;
  const lines = captureLog(t);
  const { app, base, web, cookie, serverId, connect } = await appFixture(t, { storage: disk(() => free) });
  const hook = await receiver(t);
  await web('POST', '/api/webhooks', { name: 'ops', kind: 'generic', url: hook.url, events: ['fault'], enabled: true });
  const agent = await connect((message, send) => send({ type: 'response', id: message.id, result: message.method === 'file.transfer.open'
    ? { id: message.params.id, generation: 'g', direction: 'download', status: 'running', bytes: 0, size: 950 * MIB } : {} }));
  const running = { ...job('running', iso(Date.now())), kind: 'terminal' as const, cmd: '' };
  agent.send({ type: 'state', job: running });
  const output = (offset: number, text: string) => agent.send({ type: 'output', jobId: running.id, offset, data: Buffer.from(text).toString('base64') });
  output(0, 'first');
  await eventually(() => agent.acks().includes(5));
  assert.equal((await web('GET', '/healthz')).storage, 'ok');

  const refused = await app.transfers.download({ serverId, path: '/big', waitMs: 2000 });
  assert.deepEqual([refused.status, refused.errorCode], ['failed', 'STORAGE_LOW'], 'a download that would use the reserve is refused');

  const terminal = new WebSocket(`${base.replace('http:', 'ws:')}/terminal/${running.id}?cursor=5`, { headers: { Cookie: cookie, Origin: 'http://localhost:3000' } });
  t.after(() => terminal.terminate());
  const shown: any[] = []; terminal.on('message', raw => shown.push(JSON.parse(raw.toString())));
  await once(terminal, 'open');
  free = 10 * MIB; await sleep(1100);
  output(5, ' second'); output(5, ' second');
  await eventually(() => shown.some(message => message.code === 'OUTPUT_PAUSED'));
  await eventually(() => hook.received.length > 0);
  // Other work on the same connection goes on.
  const other = job('completed', iso(Date.now()), { endedAt: iso(Date.now()) });
  agent.send({ type: 'state', job: other });
  await eventually(() => app.store.jobs().some(item => item.id === other.id));
  assert.equal(agent.ws.readyState, WebSocket.OPEN);
  assert.deepEqual(agent.acks(), [5], 'refused output is not confirmed');
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { storage: string }).storage, 'low');
  assert.equal((await web('GET', '/api/dashboard')).storage.status, 'low');

  free = 1000 * MIB; await sleep(1100);
  output(5, ' second');
  await eventually(() => agent.acks().includes(12));
  await eventually(() => shown.some(message => message.type === 'output'));
  assert.equal(await readFile(app.store.outputPath(running.id), 'utf8'), 'first second');
  assert.equal((await web('GET', '/healthz')).storage, 'ok');
  assert.equal(shown.filter(message => message.code === 'OUTPUT_PAUSED').length, 1);
  assert.deepEqual(hook.received.map(item => item.event), ['fault']);
  assert.equal(lines.filter(line => line.startsWith('Storage low')).length, 1);
});

test('failed writes keep the agent connected and unsaved job states are stored later', async t => {
  const lines = captureLog(t);
  const { app, dir, web, serverId, connect } = await appFixture(t);
  const agent = await connect();
  const running = job('running', iso(Date.now()));
  agent.send({ type: 'state', job: running });
  // Any file system error, here a data directory that is no longer a directory.
  const outputs = path.join(dir, 'outputs');
  await rename(outputs, outputs + '-away'); await writeFile(outputs, '');
  const output = () => agent.send({ type: 'output', jobId: running.id, offset: 0, data: Buffer.from('kept').toString('base64') });
  output();
  await eventually(() => app.store.storage.state().status === 'failing');
  await rm(outputs); await rename(outputs + '-away', outputs);
  output();
  await eventually(() => agent.acks().includes(4));

  const pages = app.store.db.pragma('page_count', { simple: true }) as number;
  app.store.db.pragma(`max_page_count=${pages}`);
  const finished = { ...running, status: 'completed', endedAt: iso(Date.now()) };
  const more = Array.from({ length: 300 }, () => job('completed', iso(Date.now()), { endedAt: iso(Date.now()), cmd: 'secret-command '.repeat(100) }));
  agent.send({ type: 'state', jobs: [finished, ...more] });
  await eventually(() => app.hub.connections.get(serverId)!.unsaved.size === 301);
  assert.equal(agent.ws.readyState, WebSocket.OPEN);
  assert.equal((await web('GET', '/healthz')).status, 'ok');
  // One heartbeat with the database full, one after space returned.
  const heartbeat = () => (app.hub as unknown as { heartbeat: { _onTimeout(): void } }).heartbeat._onTimeout();
  heartbeat();
  app.store.db.pragma('max_page_count=1073741823');
  await sleep(50);
  heartbeat();
  assert.equal(app.store.job(running.id).status, 'completed');
  assert.equal(app.store.jobs().length, 301);
  assert.equal(app.hub.connections.get(serverId)!.unsaved.size, 0);
  assert.ok(lines.some(line => line.startsWith('Saving job output failed: ')));
  assert.ok(lines.some(line => line === 'Saving job states failed: SQLITE_FULL'));
  assert.ok(!lines.join('\n').includes('secret-command'));
});

test('a failing timer step is logged and does not stop the other servers or the process', async t => {
  const lines = captureLog(t);
  const { app, serverId, connect } = await appFixture(t);
  await connect();
  const seen = app.store.seen.bind(app.store);
  app.store.seen = () => { throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }); };
  (app.hub as unknown as { heartbeat: { _onTimeout(): void } }).heartbeat._onTimeout();
  app.store.seen = seen;
  assert.equal(app.hub.online(serverId), true);
  assert.ok(lines.includes('Saving server status failed: SQLITE_IOERR'));
  app.store.db.exec('ALTER TABLE enrollments RENAME TO enrollments_away');
  const done = job('completed', iso(Date.now() - 31 * DAY), { endedAt: iso(Date.now() - 31 * DAY) });
  app.store.saveJob(serverId, done);
  await app.store.cleanup();
  assert.throws(() => app.store.job(done.id), { code: 'JOB_NOT_FOUND' });
  assert.ok(lines.some(line => line.startsWith('Removing expired enrollments failed: ')));
  app.store.db.exec('ALTER TABLE enrollments_away RENAME TO enrollments');
});

test('agent connections are logged on one rate-limited line without message content', async t => {
  const lines = captureLog(t);
  const { serverId, connect } = await appFixture(t);
  let agent = await connect();
  agent.ws.send('{"cmd":"secret-command');
  await once(agent.ws, 'close');
  await eventually(() => lines.some(line => line.startsWith('Agent disconnected')));
  assert.ok(lines.includes(`Agent connected: ${serverId} version 1.0.0`));
  assert.ok(lines.includes(`Agent disconnected: ${serverId} code 1011 reason SyntaxError`), lines.join('\n'));
  agent = await connect(); agent.ws.close(1000, 'bye'); await once(agent.ws, 'close'); await sleep(50);
  assert.equal(lines.filter(line => line.startsWith('Agent ')).length, 2);
  assert.ok(!lines.join('\n').includes('secret-command'));

  lines.length = 0;
  const limited = new RateLimitedLog(30);
  for (let i = 0; i < 3; i++) limited.info('key', 'line\nbreak');
  await sleep(40); limited.info('key', 'again');
  assert.deepEqual(lines, ['line break', 'again (2 similar lines skipped)']);
});

test('late failures of jobs that were open are notified; history of a first sync is not', async t => {
  const { app, web, serverId } = await appFixture(t);
  const hook = await receiver(t);
  await web('POST', '/api/webhooks', { name: 'ops', kind: 'generic', url: hook.url, events: ['fault', 'job_failed'], enabled: true });
  const hourAgo = iso(Date.now() - 3600_000);
  const open = job('running', hourAgo), lost = job('lost', hourAgo, { errorCode: 'RESULT_LOST', endedAt: hourAgo });
  app.store.saveJob(serverId, open); app.store.saveJob(serverId, lost);
  const failed = (item: { id: string }) => ({ ...job('failed', hourAgo, { endedAt: hourAgo, exitCode: 1 }), id: item.id });
  app.store.saveJobStates(serverId, [failed(open), failed(lost), failed(job('', '')), failed(job('', ''))]);
  app.store.fault(serverId, 'broken'); app.store.fault(serverId, 'broken');
  await eventually(() => hook.received.length === 3);
  app.store.fault(serverId, null);
  app.store.fault(serverId, 'broken');
  await eventually(() => hook.received.length === 4);
  await sleep(100);
  assert.deepEqual(hook.received.filter(item => item.event === 'job_failed').map(item => item.data.jobId).sort(), [open.id, lost.id].sort());
  assert.equal(hook.received.filter(item => item.event === 'fault').length, 2);
});

test('shutdown ends in time while a transfer waits for an agent that does not answer', async t => {
  const { app, base, serverId, connect, close } = await appFixture(t);
  await connect();
  const transfer = await app.transfers.download({ serverId, path: '/file', waitMs: 0 });
  assert.equal(transfer.status, 'running');
  const started = Date.now();
  const closing = close();
  await assert.rejects(fetch(`${base}/healthz`, { headers: { Connection: 'close' } }), 'new connections are refused at once');
  await closing;
  assert.ok(Date.now() - started < 12_000, `closed in ${Date.now() - started} ms`);
});

test('a server that went away while central was down is recorded offline from its last contact', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hostherd-missed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const store = new Store(dir);
  const serverId = store.enroll(store.enrollment('gone').code, { hostname: 'gone', executionUser: 'root' }).serverId;
  store.db.prepare('UPDATE servers SET last_seen=?').run(iso(now - 1800_000));
  store.close();
  const metrics = new MetricsStore(dir);
  metrics.event(serverId, 'online', now - 7200_000);
  metrics.close();
  const app = await createApp({ dataDir: dir, publicUrl: 'http://localhost:3000', startupGraceMs: 20 });
  t.after(() => app.close());
  await eventually(() => app.metrics.availability(serverId, '1h', false).events.length === 2);
  assert.ok(Math.abs(app.metrics.availability(serverId, '1h', false).percent! - 50) < 1);
  app.hub.recordMissedDisconnects();
  assert.equal(app.metrics.availability(serverId, '1h', false).events.length, 2, 'recorded once');
});

test('a large terminal paste arrives complete and in order', async t => {
  const pasted = '가😀\u001b"\n'.repeat(60_000) + '😀';
  const chunks = inputChunks(pasted);
  assert.equal(chunks.join(''), pasted);
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(JSON.stringify({ type: 'input', data: chunk })) < 128 * 1024);
    assert.equal(Buffer.from(chunk).toString(), chunk, 'no surrogate pair is split');
  }
  assert.deepEqual(inputChunks('a😀b', 2), ['a', '😀', 'b']);
  assert.deepEqual(inputChunks('😀', 1).join(''), '😀');

  const { app, base, cookie, connect } = await appFixture(t);
  let typed = '';
  const agent = await connect((message, send) => { setTimeout(() => { typed += message.params.data; send({ type: 'response', id: message.id, result: {} }); }, 1); });
  const terminalJob = { ...job('running', iso(Date.now())), kind: 'terminal' as const, cmd: '' };
  agent.send({ type: 'state', job: terminalJob });
  await eventually(() => app.store.jobs().length === 1);
  const terminal = new WebSocket(`${base.replace('http:', 'ws:')}/terminal/${terminalJob.id}`, { headers: { Cookie: cookie, Origin: 'http://localhost:3000' } });
  t.after(() => terminal.terminate());
  await once(terminal, 'open');
  for (const chunk of chunks) terminal.send(JSON.stringify({ type: 'input', data: chunk }));
  await eventually(() => typed.length === pasted.length);
  assert.ok(typed === pasted);
  assert.equal(terminal.readyState, WebSocket.OPEN);
});

test('folder listings say when they are incomplete', async t => {
  const { web, serverId, connect } = await appFixture(t);
  await connect((message, send) => send({ type: 'response', id: message.id, result: { entries: [{ name: 'a', type: 'directory' }], ...(message.params.path === '/big' ? { truncated: true } : {}) } }));
  assert.equal((await web('GET', `/api/servers/${serverId}/directories?path=/big`)).truncated, true);
  assert.equal((await web('GET', `/api/servers/${serverId}/directories?path=/small`)).truncated, undefined);
});
