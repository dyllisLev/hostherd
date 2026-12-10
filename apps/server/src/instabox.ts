import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentHub } from './hub.js';
import type { AuditLog } from './audit.js';
import { AppError, type Store } from './store.js';

/** instaBox API key: `ibk_` and 52 characters of a-z2-7. */
export const INSTABOX_KEY = /^ibk_[a-z2-7]{52}$/;
export const INSTABOX_MACHINE = /^m_[A-Za-z0-9]{4,100}$/;
const DEFAULT_API = 'https://api.instabox.sh';
/** One server_wake call waits about this long; instaBox wake itself waits up to 45 seconds. */
export const WAKE_BUDGET_MS = 50_000;
const REQUEST_TIMEOUT_MS = 55_000;
const TRANSITIONAL = new Set(['creating', 'starting', 'resuming', 'suspending', 'stopping']);

export type KeyStatus = 'valid' | 'invalid' | 'unverified';
export interface InstaboxLink {
  serverId: string; machineId: string; keyHint: string; keyStatus: KeyStatus; keyError: string | null;
  verifiedAt: string | null; createdAt: string; updatedAt: string;
}
interface LinkRow { server_id: string; machine_id: string; key_cipher: string; key_hint: string; key_status: KeyStatus; key_error: string | null; verified_at: string | null; created_at: string; updated_at: string }
interface Machine {
  id: string; name?: string; state: string; operationId?: string | null; autoSuspendedAt?: string | null; cooldownUntil?: string | null;
  runtime?: { processesPreserved?: boolean | null } | null;
}
interface Operation { id: string; state: 'queued' | 'running' | 'succeeded' | 'failed'; error?: { code?: string; message?: string } | null }
interface ApiError { code: string; message: string; retryable?: boolean; operationId?: string | null; retryAfterSeconds?: number }
type ApiResult<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: ApiError; retryAfter?: number };

export interface WakeResult {
  serverId: string; machineId: string; machineName?: string;
  previousState: string; machineState: string; action: 'none' | 'wake' | 'resume' | 'start';
  alreadyRunning: boolean; agentOnline: boolean; ready: boolean; processesPreserved: boolean | null;
  operationId?: string; durationMs: number; next?: string;
}

const view = (row: LinkRow): InstaboxLink => ({
  serverId: row.server_id, machineId: row.machine_id, keyHint: row.key_hint, keyStatus: row.key_status, keyError: row.key_error,
  verifiedAt: row.verified_at, createdAt: row.created_at, updatedAt: row.updated_at,
});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hint = (key: string) => `ibk_…${key.slice(-4)}`;

/**
 * AES-256-GCM for stored credentials. The key is a file in the data directory,
 * apart from the database, so a copy of the database alone does not reveal them.
 */
export class SecretBox {
  private readonly key: Buffer;
  constructor(dataDir: string) {
    const file = path.join(dataDir, 'secret-key');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    let encoded: string | undefined;
    try { encoded = readFileSync(file, 'utf8').trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!encoded) {
      encoded = randomBytes(32).toString('base64');
      writeFileSync(file, `${encoded}\n`, { mode: 0o600, flag: 'wx' });
    }
    chmodSync(file, 0o600);
    this.key = Buffer.from(encoded, 'base64');
    if (this.key.length !== 32) throw new Error(`${file} must hold a base64-encoded 32-byte key`);
  }
  /** `context` binds the value to its record, so a ciphertext copied to another record does not decrypt. */
  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join(':');
  }
  open(sealed: string, context: string): string {
    const [version, iv, tag, data] = sealed.split(':');
    if (version !== 'v1' || !iv || !tag || data === undefined) throw new AppError('SECRET_UNREADABLE', 'The stored credential cannot be read.', 500);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
    } catch { throw new AppError('SECRET_UNREADABLE', 'The stored credential cannot be read. Enter the API key again.', 500); }
  }
}

/** Maps an instaBox error to a Hostherd error. Key problems also mark the stored key invalid. */
function failure(result: { status: number; error: ApiError; retryAfter?: number }): AppError {
  const { status, error } = result;
  if (status === 401) {
    const expired = error.code === 'expired_key' || error.code === 'revoked_key';
    return new AppError(expired ? 'INSTABOX_KEY_EXPIRED' : 'INSTABOX_KEY_INVALID',
      expired ? 'The instaBox API key expired or was revoked. Issue a new key and enter it in Hostherd.' : 'The instaBox API key is not valid. Enter the whole key again.', 400, { reason: error.code });
  }
  if (status === 403 && error.code === 'missing_scope') return new AppError('INSTABOX_KEY_SCOPE', 'The instaBox API key lacks a required scope. Create a key with machines:read and machines:write.', 400);
  if (status === 404) return new AppError('INSTABOX_MACHINE_NOT_FOUND', 'The instaBox machine was not found. Check the machine ID.', 404);
  if (status === 402) return new AppError('INSTABOX_CREDIT_EXHAUSTED', 'The instaBox workspace has used up its included time for this month.', 409, { reason: error.code });
  if (status === 409 && error.code === 'machine_cooldown') return new AppError('INSTABOX_COOLDOWN', 'The instaBox machine is in its cooldown after reaching its maximum runtime. Try again later.', 409);
  if (status === 429) return new AppError('INSTABOX_RATE_LIMITED', `instaBox limited machine starts. Try again in ${result.retryAfter ?? 60} seconds.`, 429, { seconds: result.retryAfter ?? 60 });
  if (status >= 500 || status === 0) return new AppError('INSTABOX_UNAVAILABLE', 'instaBox could not be reached. Check the machine state and try again.', 502);
  return new AppError('INSTABOX_REQUEST_FAILED', `instaBox refused the request (${error.code}).`, 502, { reason: error.code });
}
const KEY_ERRORS = new Set(['INSTABOX_KEY_INVALID', 'INSTABOX_KEY_EXPIRED', 'INSTABOX_KEY_SCOPE']);

export class Instabox {
  private readonly box: SecretBox;
  private readonly inflight = new Map<string, Promise<WakeResult>>();
  readonly apiUrl: string;
  constructor(readonly store: Store, readonly hub: AgentHub, dataDir: string, readonly audit?: AuditLog, apiUrl = process.env.INSTABOX_API_URL) {
    this.box = new SecretBox(dataDir);
    this.apiUrl = (apiUrl || DEFAULT_API).replace(/\/$/, '');
    store.db.exec(`CREATE TABLE IF NOT EXISTS instabox_links (
      server_id TEXT PRIMARY KEY REFERENCES servers(id), machine_id TEXT NOT NULL, key_cipher TEXT NOT NULL, key_hint TEXT NOT NULL,
      key_status TEXT NOT NULL, key_error TEXT, verified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
  }

  private row(serverId: string) { return this.store.db.prepare('SELECT * FROM instabox_links WHERE server_id=?').get(serverId) as LinkRow | undefined; }
  get(serverId: string): InstaboxLink | null { this.store.server(serverId); const row = this.row(serverId); return row ? view(row) : null; }
  /** Server IDs with an instaBox link, for servers_list. */
  linked(): Set<string> { return new Set((this.store.db.prepare('SELECT server_id FROM instabox_links').all() as { server_id: string }[]).map(row => row.server_id)); }
  remove(serverId: string) { this.store.db.prepare('DELETE FROM instabox_links WHERE server_id=?').run(serverId); }

  /** Checks the key against the machine, then stores both. Nothing is stored when the check fails. */
  async save(serverId: string, machineId: string, apiKey?: string): Promise<InstaboxLink> {
    this.store.server(serverId);
    if (!INSTABOX_MACHINE.test(machineId)) throw new AppError('INSTABOX_MACHINE_FORMAT', 'The instaBox machine ID looks like m_ followed by letters and digits.');
    const current = this.row(serverId);
    if (apiKey !== undefined && !INSTABOX_KEY.test(apiKey)) throw new AppError('INSTABOX_KEY_FORMAT', 'The key format is not right. An instaBox API key starts with ibk_ and has 56 characters.');
    const key = apiKey ?? (current ? this.box.open(current.key_cipher, serverId) : undefined);
    if (!key) throw new AppError('INSTABOX_KEY_REQUIRED', 'Enter an instaBox API key.');
    await this.check(machineId, key);
    const now = new Date().toISOString();
    // One statement replaces the link, so the old key works until the new one is stored.
    this.store.db.prepare(`INSERT INTO instabox_links (server_id,machine_id,key_cipher,key_hint,key_status,key_error,verified_at,created_at,updated_at)
      VALUES (?,?,?,?,'valid',NULL,?,?,?) ON CONFLICT(server_id) DO UPDATE SET machine_id=excluded.machine_id,key_cipher=excluded.key_cipher,
      key_hint=excluded.key_hint,key_status='valid',key_error=NULL,verified_at=excluded.verified_at,updated_at=excluded.updated_at`)
      .run(serverId, machineId, this.box.seal(key, serverId), hint(key), now, current?.created_at ?? now, now);
    return view(this.row(serverId)!);
  }

  /** Checks the stored key again and records the result. */
  async verify(serverId: string): Promise<InstaboxLink> {
    const { row, key } = this.credentials(serverId);
    try { await this.check(row.machine_id, key); this.mark(serverId, 'valid', null, true); }
    catch (error) {
      if (error instanceof AppError && KEY_ERRORS.has(error.code)) this.mark(serverId, 'invalid', error.code, true);
      throw error;
    }
    return view(this.row(serverId)!);
  }

  /**
   * Reads the machine (machines:read), then sends wake with a field it does not
   * take: instaBox answers 400 unknown_field and changes nothing when the key may
   * write, and 403 missing_scope when it may not.
   */
  private async check(machineId: string, key: string) {
    const machine = await this.call<Machine>('GET', `/v1/machines/${encodeURIComponent(machineId)}`, key);
    if (!machine.ok) throw failure(machine);
    const probe = await this.call<Machine>('POST', `/v1/machines/${encodeURIComponent(machineId)}/wake`, key, { body: { hostherdScopeCheck: true } });
    if (!probe.ok && probe.status === 403) throw failure(probe);
  }

  private credentials(serverId: string) {
    this.store.server(serverId);
    const row = this.row(serverId);
    if (!row) throw new AppError('INSTABOX_NOT_CONFIGURED', 'This server has no instaBox link. Set the machine ID and API key on its page in Hostherd.', 404);
    return { row, key: this.box.open(row.key_cipher, serverId) };
  }
  private mark(serverId: string, status: KeyStatus, error: string | null, verified = false) {
    this.store.db.prepare(`UPDATE instabox_links SET key_status=?,key_error=?${verified ? ',verified_at=?' : ''} WHERE server_id=?`)
      .run(...(verified ? [status, error, new Date().toISOString(), serverId] : [status, error, serverId]));
  }

  private async call<T>(method: string, route: string, key: string, options: { body?: unknown; idempotencyKey?: string; timeoutMs?: number } = {}): Promise<ApiResult<T>> {
    const headers: Record<string, string> = { 'X-API-Key': key, Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    let response: Response;
    try {
      response = await fetch(this.apiUrl + route, {
        method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch { return { ok: false, status: 0, error: { code: 'network', message: 'instaBox could not be reached.' } }; }
    const text = await response.text().catch(() => '');
    let body: unknown;
    try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    if (response.ok) return { ok: true, status: response.status, body: body as T };
    const error = (body as { error?: ApiError }).error ?? { code: `http_${response.status}`, message: response.statusText };
    const header = Number(response.headers.get('retry-after'));
    const retryAfter = error.retryAfterSeconds ?? (Number.isFinite(header) && header > 0 ? header : undefined);
    return { ok: false, status: response.status, error, retryAfter };
  }

  /** Wakes the machine behind a server. Concurrent calls for one server share the work. */
  wake(serverId: string, actor: string, budgetMs = WAKE_BUDGET_MS): Promise<WakeResult> {
    const running = this.inflight.get(serverId);
    if (running) return running;
    const work = this.runWake(serverId, actor, budgetMs).finally(() => this.inflight.delete(serverId));
    this.inflight.set(serverId, work);
    return work;
  }

  private async runWake(serverId: string, actor: string, budgetMs: number): Promise<WakeResult> {
    const started = Date.now(), deadline = started + budgetMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    let machineId = '', previousState = 'unknown', action: WakeResult['action'] = 'none', operationId: string | undefined;
    try {
      const { row, key } = this.credentials(serverId);
      machineId = row.machine_id;
      const path = `/v1/machines/${encodeURIComponent(machineId)}`;
      const request = async <T>(method: string, route: string, options: { body?: unknown; idempotencyKey?: string; timeoutMs?: number } = {}): Promise<T> => {
        let result = await this.call<T>(method, route, key, options);
        // One retry: a start limit with time to wait, or an unclear outcome (same idempotency key).
        if (!result.ok && ((result.status === 429 && (result.retryAfter ?? 60) * 1000 < remaining()) || result.status === 0 || result.status >= 500)) {
          await sleep(result.status === 429 ? (result.retryAfter ?? 60) * 1000 : 1000);
          result = await this.call<T>(method, route, key, options);
        }
        if (!result.ok) {
          if (result.status === 409 && result.error.code === 'operation_conflict' && result.error.operationId) return { conflict: result.error.operationId } as T;
          const error = failure(result);
          if (KEY_ERRORS.has(error.code)) this.mark(serverId, 'invalid', error.code);
          throw error;
        }
        return result.body;
      };
      const read = () => request<Machine>('GET', path, { timeoutMs: 15_000 });
      const waitFor = async (id: string) => {
        operationId = id;
        while (remaining() > 1000) {
          const seconds = Math.max(1, Math.min(25, Math.floor(remaining() / 1000) - 1));
          const operation = await request<Operation>('GET', `/v1/operations/${encodeURIComponent(id)}?wait=${seconds}s`, { timeoutMs: (seconds + 5) * 1000 });
          if (operation.state === 'succeeded' || operation.state === 'failed') return operation;
        }
        return undefined;
      };

      let machine = await read();
      previousState = machine.state;
      for (let round = 0; round < 4 && machine.state !== 'running' && remaining() > 1000; round++) {
        const cooldown = machine.cooldownUntil ? Date.parse(machine.cooldownUntil) : NaN;
        if (Number.isFinite(cooldown) && cooldown > Date.now()) {
          throw new AppError('INSTABOX_COOLDOWN', `The instaBox machine is in its cooldown after reaching its maximum runtime until ${new Date(cooldown).toISOString()}. Try again after that.`, 409, { until: new Date(cooldown).toISOString() });
        }
        if (machine.state === 'suspended' && machine.autoSuspendedAt) {
          // Waits up to 45 seconds itself; callers at the same time share the resume.
          action = 'wake';
          const woke = await request<Machine & { conflict?: string }>('POST', `${path}/wake`, { body: {}, timeoutMs: Math.max(5000, remaining()) });
          if (woke.conflict) await waitFor(woke.conflict);
          else if (woke.state) { machine = woke; continue; }
        } else if (machine.state === 'suspended' || machine.state === 'stopped') {
          action = machine.state === 'suspended' ? 'resume' : 'start';
          const accepted = await request<Operation & { conflict?: string }>('POST', `${path}/${action}`, { body: {}, idempotencyKey: randomUUID() });
          await waitFor(accepted.conflict ?? accepted.id);
        } else if (TRANSITIONAL.has(machine.state)) {
          if (machine.operationId) await waitFor(machine.operationId); else await sleep(Math.min(2000, remaining()));
        } else {
          throw new AppError('INSTABOX_STATE', `The instaBox machine is ${machine.state} and cannot be woken from Hostherd.`, 409, { state: machine.state });
        }
        // A resume that could not restore memory leaves the machine stopped with its files; the next round starts it.
        machine = await read();
      }
      this.mark(serverId, 'valid', null);

      if (machine.state === 'running') {
        // Running on instaBox is not usable yet: the agent reconnects after its socket times out.
        while (!this.hub.online(serverId) && remaining() > 0) await sleep(Math.min(500, remaining()));
      }
      const agentOnline = this.hub.online(serverId);
      const ready = machine.state === 'running' && agentOnline;
      const result: WakeResult = {
        serverId, machineId, ...(machine.name ? { machineName: machine.name } : {}),
        previousState, machineState: machine.state, action, alreadyRunning: previousState === 'running',
        agentOnline, ready, processesPreserved: machine.runtime?.processesPreserved ?? null,
        ...(operationId ? { operationId } : {}), durationMs: Date.now() - started,
        ...(ready ? {} : { next: machine.state === 'running'
          ? 'The machine is running and the Hostherd agent is reconnecting. Call server_wake again in a few seconds, or check servers_list.'
          : 'Waking is still in progress. Call server_wake again with the same serverId to keep waiting.' }),
      };
      this.audit?.record({ actor, action: 'instabox.wake', target: serverId, result: 'ok', detail: { machineId, previousState, call: action, state: machine.state, agentOnline, durationMs: result.durationMs } });
      return result;
    } catch (error) {
      this.audit?.record({ actor, action: 'instabox.wake', target: serverId, result: 'error', status: error instanceof AppError ? error.status : null,
        detail: { machineId, previousState, call: action, code: error instanceof AppError ? error.code : 'ERROR', durationMs: Date.now() - started } });
      throw error;
    }
  }
}
