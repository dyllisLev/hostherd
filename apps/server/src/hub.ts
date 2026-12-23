import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { AppError, Store, type Job } from './store.js';
import { errorLabel, guarded, log, oneLine } from './log.js';
import { isStorageError } from './storage.js';
import { redactText, type RequestLogs } from './request-logs.js';
import type { AuditLog } from './audit.js';
import { metricsSample, type MetricsStore } from './metrics.js';

type AgentJob = Parameters<Store['saveJob']>[1];
interface Connection {
  socket: WebSocket; ready: boolean; alive: boolean; capabilities: string[]; disconnectError: string;
  /** Error code for the container log; disconnectError can quote what the agent sent. */
  logReason?: string; readyAt?: number;
  /** Job states that could not be stored yet, by job ID. The agent sends each state only once per connection. */
  unsaved: Map<string, AgentJob>;
}
/** Job states stored per transaction; other work runs between batches. */
const STATE_BATCH = 500;
/** One message for SERVER_OFFLINE wherever it is raised. */
export const OFFLINE_MESSAGE = 'The server is offline. Wait for it to reconnect, then retry.';
export interface UninstallResult { status: 'accepted' | 'failed'; code?: string; error?: string }
interface Pending { serverId: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

export class AgentHub extends EventEmitter {
  readonly connections = new Map<string, Connection>();
  private pending = new Map<string, Pending>();
  private heartbeat: NodeJS.Timeout;
  private closing = false;
  constructor(readonly store: Store, readonly requestLogs?: RequestLogs, readonly publicUrl = '', readonly metrics?: MetricsStore, readonly audit?: AuditLog) {
    super();
    this.heartbeat = setInterval(() => {
      for (const [id, c] of this.connections) {
        guarded('Agent heartbeat', () => {
          if (!c.alive) { c.disconnectError ||= 'Heartbeat timed out'; c.logReason ??= 'heartbeat timed out'; c.socket.terminate(); return; }
          c.alive = false;
          c.socket.ping();
        });
        if (c.ready) this.stored('server status', () => this.store.seen(id));
        if (c.unsaved.size) guarded('Retrying job states', () => this.retryStates(id, c));
      }
    }, 15_000);
    this.heartbeat.unref();
  }
  online(id: string) { const c = this.connections.get(id); return !!c?.ready && c.socket.readyState === WebSocket.OPEN; }
  /** When the current connection became ready; undefined while offline. */
  connectedAt(id: string) { return this.online(id) ? this.connections.get(id)!.readyAt : undefined; }
  /** Bookkeeping that must not cost the agent its connection when it cannot be stored. */
  private stored(what: string, run: () => void) {
    try { run(); } catch (error) { this.store.storage.failed(what, error); }
  }
  /** Stores states and announces the changed ones. On a storage failure they are kept for the next heartbeat. */
  private saveStates(serverId: string, connection: Connection, jobs: AgentJob[], beforeEach?: Parameters<Store['saveJobStates']>[2]) {
    try {
      const { saved, errors } = this.store.saveJobStates(serverId, jobs, beforeEach);
      for (const job of jobs) connection.unsaved.delete(job.id);
      for (const id of saved) guarded('Announcing a job state', () => this.emit('state', id));
      return errors;
    } catch (error) {
      if (!isStorageError(error)) throw error;
      for (const job of jobs) connection.unsaved.set(job.id, job);
      this.store.storage.failed('job states', error);
      return [];
    }
  }
  private retryStates(serverId: string, connection: Connection) {
    const jobs = [...connection.unsaved.values()];
    for (let index = 0; index < jobs.length; index += STATE_BATCH) {
      const batch = jobs.slice(index, index + STATE_BATCH);
      this.saveStates(serverId, connection, batch);
      if (connection.unsaved.has(batch[0].id)) return;
    }
  }
  /**
   * A server whose last recorded change is "online" but which did not return after a central
   * restart went away while central was not running. Its last contact is the best known time.
   */
  recordMissedDisconnects() {
    for (const server of this.store.servers()) {
      if (!this.online(server.id) && server.lastSeen) this.metrics?.missedOffline(server.id, Date.parse(server.lastSeen));
    }
  }
  servers() {
    const metrics = this.metrics?.summaries();
    return this.store.servers().map(s => ({ ...s, online: this.online(s.id), metrics: metrics?.get(s.id) ?? null }));
  }
  attach(serverId: string, socket: WebSocket) {
    this.connections.get(serverId)?.socket.close(4001, 'Replaced by a new connection');
    const connection: Connection = { socket, ready: false, alive: true, capabilities: [], disconnectError: '', unsaved: new Map() };
    this.connections.set(serverId, connection);
    socket.on('pong', () => { connection.alive = true; });
    let sequence = Promise.resolve();
    // Agents resend every job state on reconnect, each runtime error followed
    // by a fault. A finished job's unchanged error was already reported once.
    const repeatedFaults = new Set<string>();
    socket.on('message', raw => {
      sequence = sequence.then(async () => {
        if (this.connections.get(serverId) !== connection || socket.readyState !== WebSocket.OPEN) return;
        const message = JSON.parse(raw.toString());
        switch (message.type) {
          case 'hello': {
            if (message.protocol !== 1) throw new AppError('PROTOCOL', 'Unsupported agent protocol');
            const server = this.store.server(serverId);
            if (message.user && message.user !== server.executionUser) throw new AppError('USER_MISMATCH', 'Execution account differs from enrollment');
            this.stored('server status', () => this.store.seen(serverId, message));
            connection.ready = true; connection.readyAt = Date.now();
            // Agents announce optional features; a missing list means none.
            connection.capabilities = Array.isArray(message.capabilities) ? message.capabilities.filter((c: unknown): c is string => typeof c === 'string') : [];
            const metrics = this.metrics && connection.capabilities.includes('metrics');
            socket.send(JSON.stringify({ type: 'welcome', cursors: this.store.cursors(serverId), publicUrl: this.publicUrl, ...(metrics ? { metrics: { intervalMs: this.metrics!.intervalMs } } : {}) }));
            this.stored('metrics', () => this.metrics?.event(serverId, 'online'));
            this.audit?.connection(serverId, 'agent.connect');
            log.info('connect:' + serverId, `Agent connected: ${serverId} version ${oneLine(String(message.version ?? 'unknown'), 40)}`);
            this.emit('connection', serverId);
            break;
          }
          case 'response': {
            const pending = this.pending.get(message.id);
            if (!pending || pending.serverId !== serverId) return;
            clearTimeout(pending.timer); this.pending.delete(message.id);
            if (message.error) pending.reject(new AppError(message.error.code ?? 'REMOTE_ERROR', message.error.message ?? 'Remote operation failed', 502));
            else pending.resolve(message.result);
            break;
          }
          case 'state': {
            if (!connection.ready) throw new Error('Agent must send hello first');
            // A sync sends every changed job in `jobs`. One invalid entry is skipped.
            const batched = Array.isArray(message.jobs);
            const jobs = batched ? message.jobs : [message.job];
            const accepted = [];
            for (const job of jobs) {
              if (!job || !['job', 'terminal'].includes(job.kind) || !['running', 'completed', 'failed', 'interrupted'].includes(job.status)) {
                if (!batched) throw new Error('Invalid job state');
                continue;
              }
              accepted.push(job);
            }
            const failed = [];
            for (let index = 0; index < accepted.length; index += STATE_BATCH) {
              if (index) {
                await new Promise(resolve => setImmediate(resolve));
                if (this.connections.get(serverId) !== connection) return;
              }
              failed.push(...this.saveStates(serverId, connection, accepted.slice(index, index + STATE_BATCH), (job, previous) => {
                if (job.error && job.status !== 'running' && previous?.status === job.status && previous?.error === job.error) repeatedFaults.add(`${job.id}: ${job.error}`);
              }));
            }
            if (!batched && failed.length) throw failed[0].error;
            break;
          }
          case 'output': {
            if (!connection.ready || typeof message.data !== 'string' || message.data.length > 100_000) throw new Error('Invalid output chunk');
            // The job's own record has to be stored first; the agent sends this chunk again.
            if (connection.unsaved.has(message.jobId) && !this.store.storedJob(serverId, message.jobId)) break;
            let offset: number;
            try { offset = await this.store.appendOutput(serverId, message.jobId, message.offset, Buffer.from(message.data, 'base64')); }
            catch (error) {
              // Bad input ends the connection. A failed write leaves the chunk unconfirmed: the
              // agent keeps it and sends it again, while other jobs and requests go on.
              if (error instanceof AppError && error.code !== 'STORAGE_LOW') throw error;
              this.store.storage.failed('job output', error);
              this.emit('output-refused', message.jobId);
              break;
            }
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ack', jobId: message.jobId, offset }));
            this.emit('output', message.jobId);
            break;
          }
          case 'fault': {
            const text = String(message.message);
            if (!repeatedFaults.delete(text)) this.stored('a server fault', () => this.store.fault(serverId, text.slice(0, 2000)));
            break;
          }
          case 'metrics': {
            if (!connection.ready || !this.metrics) return;
            const sample = metricsSample.safeParse(message.sample);
            // A malformed sample is dropped; it must not cost the job connection.
            if (sample.success) this.stored('metrics', () => { this.metrics!.record(serverId, sample.data); this.emit('metrics', serverId); });
            break;
          }
          // Unknown message types are ignored.
          default: break;
        }
      }).catch(error => {
        const message = error instanceof Error ? error.message : 'Agent communication failed';
        connection.disconnectError ||= message;
        connection.logReason ??= errorLabel(error);
        this.stored('a server fault', () => this.store.fault(serverId, message));
        socket.close(1011, 'Agent protocol or storage error');
      });
    });
    socket.on('error', error => { connection.disconnectError ||= error instanceof Error ? error.message : 'socket error'; connection.logReason ??= errorLabel(error); });
    socket.on('close', (code, reason) => {
      const current = this.connections.get(serverId) === connection;
      if (current) {
        this.connections.delete(serverId);
        // A central shutdown is not the server going offline.
        if (connection.ready && !this.closing) this.stored('metrics', () => this.metrics?.event(serverId, 'offline'));
        for (const [id, p] of this.pending) {
          if (p.serverId === serverId) {
            clearTimeout(p.timer); this.pending.delete(id);
            p.reject(new AppError('EXECUTION_UNKNOWN', 'No confirmed response from the server; the request may or may not have run. Check the job status with the same job ID before retrying.', 503));
          }
        }
        guarded('Announcing a disconnect', () => this.emit('connection', serverId));
      }
      if (this.closing) return;
      const framed = reason?.byteLength ? reason.toString('utf8') : '';
      this.audit?.connection(serverId, 'agent.disconnect', code, connection.disconnectError || framed);
      log.info('disconnect:' + serverId, `Agent disconnected: ${serverId} code ${code} reason ${oneLine(redactText(connection.logReason ?? framed), 120) || 'none'}`);
    });
  }
  async rpc<T = unknown>(serverId: string, method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    const id = randomUUID();
    const traceResult = this.requestLogs?.rpc(serverId, method, id, params);
    try {
      this.store.server(serverId);
      if (!this.online(serverId)) throw new AppError('SERVER_OFFLINE', OFFLINE_MESSAGE, 503);
      const result = await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AppError('EXECUTION_UNKNOWN', 'No confirmed response from the server; the request may or may not have run. Check the job status with the same job ID before retrying.', 504));
        }, timeoutMs);
        this.pending.set(id, { serverId, resolve: value => resolve(value as T), reject, timer });
        this.connections.get(serverId)!.socket.send(JSON.stringify({ type: 'request', id, method, params }), error => {
          if (error && this.pending.has(id)) {
            clearTimeout(timer); this.pending.delete(id);
            reject(new AppError('EXECUTION_UNKNOWN', 'No confirmed response from the server; the request may or may not have run. Check the job status with the same job ID before retrying.', 503));
          }
        });
      });
      traceResult?.(result);
      return result;
    } catch (error) { traceResult?.(undefined, error); throw error; }
  }
  /** The agent removes itself on request while it is connected. */
  canUninstall(id: string) { return this.online(id); }
  /**
   * Deletes the registration. With `uninstall`, the agent is asked to remove
   * itself first, while its token is still valid; the registration is deleted
   * whatever the outcome, and a failure is reported for manual removal.
   */
  async deleteServer(id: string, uninstall = false): Promise<UninstallResult | undefined> {
    this.store.server(id);
    let result: UninstallResult | undefined;
    if (uninstall) {
      try {
        if (!this.canUninstall(id)) throw new AppError('SERVER_OFFLINE', OFFLINE_MESSAGE, 409);
        await this.rpc(id, 'agent.uninstall', {}, 15_000);
        result = { status: 'accepted' };
      } catch (error) {
        result = { status: 'failed', code: error instanceof AppError ? error.code : 'UNINSTALL_FAILED', error: error instanceof Error ? error.message : 'Could not request agent removal.' };
      }
    }
    this.removeServer(id);
    return result;
  }
  removeServer(id: string) {
    this.store.deleteServer(id);
    this.metrics?.forget(id);
    this.connections.get(id)?.socket.close(4003, 'Server registration revoked');
  }
  async start(serverId: string, kind: 'job' | 'terminal', params: Record<string, unknown>, requestId?: string): Promise<Job> {
    const payload = { serverId, kind, ...params };
    if (requestId) {
      const existing = this.store.request(requestId, payload);
      if (existing) {
        this.requestLogs?.job(existing);
        this.requestLogs?.event('job', 'info', { jobId: existing, deduplicated: true });
        return this.store.job(existing);
      }
    }
    this.store.server(serverId);
    if (!this.online(serverId)) throw new AppError('SERVER_OFFLINE', OFFLINE_MESSAGE, 503);
    const id = randomUUID();
    this.store.db.transaction(() => {
      this.store.saveJob(serverId, { id, kind, path: String(params.path), cmd: String(params.cmd ?? ''), status: 'pending', startedAt: new Date().toISOString() });
      if (requestId) this.store.rememberRequest(requestId, payload, id);
    })();
    this.requestLogs?.job(id);
    this.requestLogs?.event('job', 'start', { jobId: id });
    try {
      const state = await this.rpc<Job>(serverId, kind === 'job' ? 'job.start' : 'terminal.create', { ...params, id }, 5000);
      this.store.saveJob(serverId, state);
    } catch (error) {
      const job = this.store.job(id);
      if (job.status === 'pending') {
        const unknown = error instanceof AppError && ['EXECUTION_UNKNOWN', 'SERVER_OFFLINE'].includes(error.code);
        this.store.saveJob(serverId, { ...job, status: unknown ? 'unknown' : 'failed', error: error instanceof Error ? error.message : 'Request failed', errorCode: error instanceof AppError ? error.code : 'START_FAILED', ...(unknown ? {} : { endedAt: new Date().toISOString() }) });
      }
    }
    return this.store.job(id);
  }
  close() {
    this.closing = true;
    clearInterval(this.heartbeat);
    for (const c of this.connections.values()) c.socket.close(1001, 'Central restarting');
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new AppError('EXECUTION_UNKNOWN', 'No confirmed response from the server; the request may or may not have run. Check the job status with the same job ID before retrying.', 503)); }
    this.pending.clear();
  }
}
