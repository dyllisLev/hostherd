import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { enableIncrementalVacuum, reclaimSpace } from './sqlite-space.js';
import { errorLabel, guarded, log } from './log.js';
import { isStorageError, Storage, type StorageOptions } from './storage.js';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const LANGUAGES = ['en', 'ko'] as const;
export type Language = typeof LANGUAGES[number];
export class AppError extends Error {
  /** `params` carries interpolated values so clients can localize the message by `code`. */
  constructor(public code: string, message: string, public status = 400, public params?: Record<string, string | number>) { super(message); }
}
export interface Job {
  id: string; serverId: string; serverName?: string; kind: 'job' | 'terminal'; path: string; cmd: string;
  status: string; startedAt: string; endedAt?: string; exitCode?: number; signal?: string; error?: string; errorCode?: string;
  pid?: number; cols?: number; rows?: number; runnerVersion?: string; outputBytes: number; label?: string | null;
}
interface JobRow { state: string; server_id: string; output_bytes: number; server_name: string; label: string | null }
const jobFromRow = (r: JobRow): Job => ({ ...JSON.parse(r.state), serverId: r.server_id, serverName: r.server_name, outputBytes: r.output_bytes, label: r.label ?? null });
export interface ServerRecord {
  id: string; name: string; hostname: string; executionUser: string; version: string;
  os: string; arch: string; lastSeen: string | null; createdAt: string; fault: string | null;
}

export interface JobQuery { kind?: string; serverId?: string; status?: string; q?: string; from?: string; limit: number; offset: number }
export interface ActivityDay { date: string; completed: number; failed: number; interrupted: number; other: number }
const FINISHED = ['completed', 'failed', 'interrupted', 'lost'];
/** Open jobs are closed once their server has been away this long. */
export const STALE_OPEN_JOB_MS = 24 * 3600_000;
/** Finished jobs and their output are kept this long; agents use the same period. */
const JOB_RETENTION_MS = 30 * 86400_000;
/** The remaining row (ID and output offset) of an expired job goes after this, once its agent has had time to prune it. */
const EXPIRED_ROW_MS = 60 * 86400_000;
const PRUNED_AFTER_CONNECTED_MS = 3600_000;
const RESULT_LOST = 'RESULT_LOST';
const LOST_ERROR = 'The final result was lost. The agent did not report how the job ended.';

// Ordered schema changes; PRAGMA user_version records how many have run.
const MIGRATIONS: ((db: Database.Database) => void)[] = [
  db => {
    const columns = new Set((db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(c => c.name));
    if (!columns.has('status')) db.exec('ALTER TABLE jobs ADD COLUMN status TEXT');
    if (!columns.has('started_at')) db.exec('ALTER TABLE jobs ADD COLUMN started_at TEXT');
    db.exec(`UPDATE jobs SET status=json_extract(state,'$.status'), started_at=json_extract(state,'$.startedAt') WHERE expired=0;
      CREATE INDEX IF NOT EXISTS jobs_started ON jobs(kind, started_at);`);
  },
  // Central-owned display name; agent state updates never touch it.
  db => {
    const columns = new Set((db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(c => c.name));
    if (!columns.has('label')) db.exec('ALTER TABLE jobs ADD COLUMN label TEXT');
  },
  // Administrator writes and agent connect/disconnect. Detail is small JSON and must not hold secrets.
  db => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        result TEXT NOT NULL CHECK (result IN ('ok', 'error')),
        status INTEGER,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events(at);
    `);
  },
  // Job lists and dashboard counts without reading every job's state. Indexes only, so an
  // earlier version runs on the migrated database. jobs_recent replaces jobs_started.
  db => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS jobs_recent ON jobs(kind, expired, started_at, status, server_id, ended_at);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, expired, started_at, kind, server_id);
      CREATE INDEX IF NOT EXISTS jobs_server_recent ON jobs(server_id, expired, started_at);
      DROP INDEX IF EXISTS jobs_started;
    `);
  },
  // What an approval prompt could not show in full. A new database gets the column with the
  // table. Earlier versions name their columns when inserting, so they run on this database.
  db => {
    const columns = db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[];
    if (columns.length && !columns.some(column => column.name === 'details')) db.exec('ALTER TABLE approvals ADD COLUMN details TEXT');
  },
];

type JobState = Omit<Job, 'serverId' | 'outputBytes' | 'label'>;
type StoredJobRow = { server_id: string; expired: number; state: string };
type PreviousState = { status?: string; error?: string; errorCode?: string };
type SavedJob = { id: string; wasOpen: boolean };
/** No final result was known. A lost result is only a guess, so a later report replaces it. */
const isOpen = (state?: PreviousState) => !!state && (!FINISHED.includes(state.status ?? '') || (state.status === 'lost' && state.errorCode === RESULT_LOST));

/**
 * Emits 'servers' when server records change, 'job' (id, serverId, wasOpen) when a job
 * state is stored, and 'fault' / 'fault-cleared' for server faults.
 */
export class Store extends EventEmitter {
  readonly db: Database.Database;
  readonly outputDir: string;
  readonly storage: Storage;
  /** Changes whenever job or server data does; keys short-lived query caches. */
  revision = 0;
  private readonly readJobRow: Database.Statement;
  private readonly writeJobState: Database.Statement;
  constructor(readonly dataDir: string, storage?: StorageOptions) {
    super();
    const changed = () => { this.revision++; };
    this.on('job', changed); this.on('servers', changed);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.storage = new Storage(dataDir, storage);
    this.outputDir = path.join(dataDir, 'outputs');
    mkdirSync(this.outputDir, { recursive: true, mode: 0o700 });
    this.db = new Database(path.join(dataDir, 'hostherd.sqlite'));
    chmodSync(path.join(dataDir, 'hostherd.sqlite'), 0o600);
    enableIncrementalVacuum(this.db);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, execution_user TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE, hostname TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '', arch TEXT NOT NULL DEFAULT '', last_seen TEXT,
        created_at TEXT NOT NULL, deleted_at TEXT, fault TEXT
      );
      CREATE TABLE IF NOT EXISTS enrollments (
        code_hash TEXT PRIMARY KEY, name TEXT NOT NULL, execution_user TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES servers(id), kind TEXT NOT NULL,
        state TEXT NOT NULL, output_bytes INTEGER NOT NULL DEFAULT 0, ended_at TEXT, expired INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS jobs_server ON jobs(server_id);
      CREATE INDEX IF NOT EXISTS jobs_ended ON jobs(ended_at);
      CREATE TABLE IF NOT EXISTS requests (request_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, job_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.migrate();
    this.readJobRow = this.db.prepare('SELECT server_id,expired,state FROM jobs WHERE id=?');
    this.writeJobState = this.db.prepare(`INSERT INTO jobs (id,server_id,kind,state,ended_at,status,started_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,ended_at=excluded.ended_at,status=excluded.status,started_at=excluded.started_at,expired=0`);
  }
  private migrate() {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    for (let index = version; index < MIGRATIONS.length; index++) {
      this.db.transaction(() => { MIGRATIONS[index](this.db); this.db.pragma(`user_version = ${index + 1}`); })();
    }
    // A replaced index leaves free pages behind.
    if (version < MIGRATIONS.length) reclaimSpace(this.db);
  }
  servers(): ServerRecord[] {
    return this.db.prepare(`SELECT id,name,hostname,execution_user executionUser,version,os,arch,
      last_seen lastSeen,created_at createdAt,fault FROM servers WHERE deleted_at IS NULL ORDER BY created_at`).all() as ServerRecord[];
  }
  server(id: string): ServerRecord {
    const result = this.servers().find(s => s.id === id);
    if (!result) throw new AppError('SERVER_NOT_FOUND', 'Server not found.', 404);
    return result;
  }
  authenticateAgent(token: string): string | null {
    return (this.db.prepare('SELECT id FROM servers WHERE token_hash=? AND deleted_at IS NULL').get(hash(token)) as { id: string } | undefined)?.id ?? null;
  }
  enrollment(name: string, executionUser = '') {
    const code = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    this.db.prepare('INSERT INTO enrollments VALUES (?,?,?,?)').run(hash(code), name, executionUser, expiresAt);
    return { code, expiresAt };
  }
  enroll(code: string, info: Record<string, string>) {
    const result = this.db.transaction(() => {
      const enrollment = this.db.prepare('SELECT * FROM enrollments WHERE code_hash=? AND expires_at>?').get(hash(code), new Date().toISOString()) as { name: string; execution_user: string } | undefined;
      if (!enrollment) throw new AppError('INVALID_CODE', 'The enrollment code has expired or was already used.', 401);
      // An enrollment may fix the execution account; otherwise it is the
      // account reported by the verified native installer.
      const executionUser = enrollment.execution_user || info.executionUser;
      if (!executionUser) throw new AppError('INVALID_EXECUTION_USER', 'The agent did not report its execution account.');
      const serverId = randomUUID(); const token = randomBytes(32).toString('base64url');
      this.db.prepare(`INSERT INTO servers (id,name,execution_user,token_hash,hostname,version,os,arch,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(serverId, enrollment.name, executionUser, hash(token), info.hostname ?? '', info.version ?? '', info.os ?? '', info.arch ?? '', new Date().toISOString());
      this.db.prepare('DELETE FROM enrollments WHERE code_hash=?').run(hash(code));
      return { serverId, token, executionUser };
    })();
    this.emit('servers');
    return result;
  }
  renameServer(id: string, name: string) {
    this.server(id);
    this.db.prepare('UPDATE servers SET name=? WHERE id=?').run(name, id);
    this.emit('servers');
  }
  deleteServer(id: string) {
    this.server(id);
    this.db.prepare('UPDATE servers SET deleted_at=? WHERE id=?').run(new Date().toISOString(), id);
    this.emit('servers');
  }
  seen(id: string, info?: Record<string, string>) {
    if (info) this.db.prepare('UPDATE servers SET hostname=?,version=?,os=?,arch=?,fault=NULL WHERE id=?').run(info.hostname ?? '', info.version ?? '', info.os ?? '', info.arch ?? '', id);
    this.db.prepare('UPDATE servers SET last_seen=? WHERE id=?').run(new Date().toISOString(), id);
    if (info) this.emit('servers');
  }
  fault(id: string, message: string | null) {
    this.db.prepare('UPDATE servers SET fault=? WHERE id=?').run(message, id); this.emit('servers');
    if (message) this.emit('fault', id, message); else this.emit('fault-cleared', id);
  }
  storedJob(serverId: string, id: string): { status?: string; error?: string } | undefined {
    const row = this.db.prepare('SELECT state FROM jobs WHERE id=? AND server_id=?').get(id, serverId) as { state: string } | undefined;
    return row && JSON.parse(row.state);
  }
  labelJob(id: string, label: string | null) {
    this.job(id);
    this.db.prepare('UPDATE jobs SET label=? WHERE id=?').run(label, id);
    this.emit('job', id, this.job(id).serverId, false);
  }
  saveJob(serverId: string, state: JobState) {
    const { saved, errors } = this.applyJobStates(serverId, [state]);
    if (errors.length) throw errors[0].error;
    for (const job of saved) this.emit('job', job.id, serverId, job.wasOpen);
  }
  /**
   * One agent's sync. Every changed job is upserted in order in a single transaction;
   * a job that cannot be stored is skipped and the rest are kept. A storage failure
   * stores none of them and is thrown.
   */
  saveJobStates(serverId: string, states: JobState[], beforeEach?: (state: JobState, previous: PreviousState | undefined) => void) {
    const { saved, errors } = this.db.transaction(() => this.applyJobStates(serverId, states, beforeEach))();
    for (const job of saved) this.emit('job', job.id, serverId, job.wasOpen);
    return { saved: saved.map(job => job.id), errors };
  }
  private applyJobStates(serverId: string, states: JobState[], beforeEach?: (state: JobState, previous: PreviousState | undefined) => void) {
    const saved: SavedJob[] = [];
    const errors: { id: string; error: Error }[] = [];
    for (const state of states) {
      const id = typeof state?.id === 'string' ? state.id : '';
      try {
        if (!state || !/^[a-zA-Z0-9-]{1,100}$/.test(state.id)) throw new AppError('BAD_ID', 'Invalid job ID');
        const old = this.readJobRow.get(state.id) as StoredJobRow | undefined;
        const json = JSON.stringify(state);
        // Agents resend every job on reconnect; nearly all of them are unchanged.
        const unchanged = old?.state === json;
        const previous: PreviousState | undefined = old && old.server_id === serverId ? unchanged ? state : JSON.parse(old.state) : undefined;
        beforeEach?.(state, previous);
        if (old && old.server_id !== serverId) throw new AppError('JOB_OWNER', 'Job belongs to another server', 403);
        if (unchanged) continue;
        // A server away for over a month can return with a job that was closed as lost and then
        // expired. It is stored again when it still runs or ended recently.
        if (old?.expired && state.status !== 'running' && !(Date.parse(state.endedAt ?? '') >= Date.now() - JOB_RETENTION_MS)) continue;
        // A fast command can finish before its start RPC response arrives.
        const wasOpen = isOpen(previous);
        if (previous && !wasOpen && ['running', 'pending', 'unknown'].includes(state.status)) continue;
        this.writeJobState.run(state.id, serverId, state.kind, json, state.endedAt ?? null, state.status, state.startedAt);
        saved.push({ id: state.id, wasOpen });
      } catch (error) {
        if (isStorageError(error)) throw error;
        errors.push({ id, error: error instanceof Error ? error : new Error('Invalid job state') });
      }
    }
    return { saved, errors };
  }
  jobs(kind?: string, serverId?: string): Job[] {
    const rows = this.db.prepare(`SELECT j.*,s.name server_name FROM jobs j JOIN servers s ON s.id=j.server_id
      WHERE j.expired=0 AND (? IS NULL OR j.kind=?) AND (? IS NULL OR j.server_id=?)
      ORDER BY j.started_at DESC`).all(kind ?? null, kind ?? null, serverId ?? null, serverId ?? null) as JobRow[];
    return rows.map(jobFromRow);
  }
  /** One filtered page of jobs, newest first, with the total match count. */
  jobPage(query: JobQuery): { items: Job[]; total: number } {
    const where = ['j.expired=0']; const params: unknown[] = [];
    if (query.kind) { where.push('j.kind=?'); params.push(query.kind); }
    if (query.serverId) { where.push('j.server_id=?'); params.push(query.serverId); }
    if (query.status) { where.push('j.status=?'); params.push(query.status); }
    if (query.from) { where.push('j.started_at>=?'); params.push(query.from); }
    if (query.q) {
      where.push(`(instr(lower(json_extract(j.state,'$.cmd')),?)>0 OR instr(lower(json_extract(j.state,'$.path')),?)>0 OR instr(j.id,?)>0)`);
      const q = query.q.toLowerCase(); params.push(q, q, q);
    }
    const clause = where.join(' AND ');
    if (query.q) {
      // A text search reads every job, so match once and then load only the page.
      const ids = this.db.prepare(`SELECT j.id FROM jobs j WHERE ${clause} ORDER BY j.started_at DESC`).pluck().all(...params) as string[];
      const row = this.db.prepare('SELECT j.*,s.name server_name FROM jobs j JOIN servers s ON s.id=j.server_id WHERE j.id=?');
      return { items: ids.slice(query.offset, query.offset + query.limit).map(id => jobFromRow(row.get(id) as JobRow)), total: ids.length };
    }
    const total = (this.db.prepare(`SELECT count(*) n FROM jobs j WHERE ${clause}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT j.*,s.name server_name FROM jobs j JOIN servers s ON s.id=j.server_id WHERE ${clause}
      ORDER BY j.started_at DESC LIMIT ? OFFSET ?`).all(...params, query.limit, query.offset) as JobRow[];
    return { items: rows.map(jobFromRow), total };
  }
  /** Daily command-job counts for the last `days` days, bucketed by the client's UTC offset in minutes. */
  activity(days: number, offsetMinutes: number, now = Date.now()): ActivityDay[] {
    const shift = `${offsetMinutes >= 0 ? '+' : ''}${offsetMinutes} minutes`;
    const dayOf = (ms: number) => new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 10);
    const dates = Array.from({ length: days }, (_, i) => dayOf(now - (days - 1 - i) * 86400_000));
    const rows = this.db.prepare(`SELECT date(started_at, ?) day, status, count(*) n FROM jobs
      WHERE expired=0 AND kind='job' AND started_at>=? GROUP BY day, status`).all(shift, new Date(now - (days + 1) * 86400_000).toISOString()) as { day: string; status: string; n: number }[];
    const byDate = new Map(dates.map(date => [date, { date, completed: 0, failed: 0, interrupted: 0, other: 0 }]));
    for (const row of rows) {
      const day = byDate.get(row.day); if (!day) continue;
      if (row.status === 'completed' || row.status === 'failed' || row.status === 'interrupted') day[row.status] += row.n; else day.other += row.n;
    }
    return [...byDate.values()];
  }
  /** Running counts skip deleted servers: their remote jobs are not marked ended but are no longer reachable. */
  jobCounts(since: string) {
    const running = this.db.prepare(`SELECT total(j.kind='job') runningJobs, total(j.kind='terminal') activeTerminals
      FROM jobs j JOIN servers s ON s.id=j.server_id WHERE j.expired=0 AND j.status='running' AND s.deleted_at IS NULL`).get() as Record<'runningJobs' | 'activeTerminals', number | null>;
    const recent = this.db.prepare(`SELECT total(status='failed') failedJobs, count(*) recentJobs
      FROM jobs WHERE expired=0 AND kind='job' AND started_at>=?`).get(since) as Record<'failedJobs' | 'recentJobs', number | null>;
    return { ...running, ...recent };
  }
  /** Administrator language for server-generated texts (webhooks); English unless set to Korean. */
  language(): Language { return this.setting('language') === 'ko' ? 'ko' : 'en'; }
  setting(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }
  setSetting(key: string, value: string) {
    this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    this.revision++;
  }
  /** Command jobs started since `since` that failed after `after` (an acknowledgement time). */
  failedJobs(since: string, after?: string) {
    return (this.db.prepare(`SELECT count(*) n FROM jobs WHERE expired=0 AND kind='job' AND status='failed' AND started_at>=?
      AND (? IS NULL OR coalesce(ended_at, started_at)>?)`).get(since, after ?? null, after ?? null) as { n: number }).n;
  }
  /** Running command jobs and terminals per server. */
  runningByServer(): Record<string, { jobs: number; terminals: number }> {
    const rows = this.db.prepare(`SELECT server_id, sum(kind='job') jobs, sum(kind='terminal') terminals FROM jobs
      WHERE expired=0 AND status='running' AND server_id IN (SELECT id FROM servers WHERE deleted_at IS NULL) GROUP BY server_id`).all() as { server_id: string; jobs: number; terminals: number }[];
    return Object.fromEntries(rows.map(row => [row.server_id, { jobs: row.jobs, terminals: row.terminals }]));
  }
  job(id: string): Job {
    const r = this.db.prepare(`SELECT j.*,s.name server_name FROM jobs j JOIN servers s ON s.id=j.server_id WHERE j.id=? AND expired=0`).get(id) as JobRow | undefined;
    if (!r) throw new AppError('JOB_NOT_FOUND', 'Job not found.', 404);
    return jobFromRow(r);
  }
  request(requestId: string, payload: unknown): string | undefined {
    const old = this.db.prepare('SELECT * FROM requests WHERE request_id=?').get(requestId) as { payload_hash: string; job_id: string } | undefined;
    if (old && old.payload_hash !== hash(JSON.stringify(payload))) throw new AppError('REQUEST_CONFLICT', 'requestId was already used with a different command. Use a new requestId for a different command.', 409);
    return old?.job_id;
  }
  rememberRequest(requestId: string, payload: unknown, jobId: string) {
    this.db.prepare('INSERT INTO requests VALUES (?,?,?)').run(requestId, hash(JSON.stringify(payload)), jobId);
  }
  cursors(serverId: string): Record<string, number> {
    const rows = this.db.prepare('SELECT id,output_bytes FROM jobs WHERE server_id=?').all(serverId) as { id: string; output_bytes: number }[];
    return Object.fromEntries(rows.map(r => [r.id, r.output_bytes]));
  }
  outputPath(id: string) { return path.join(this.outputDir, `${id}.log`); }
  async appendOutput(serverId: string, id: string, offset: number, bytes: Buffer) {
    const row = this.db.prepare('SELECT server_id,output_bytes,expired FROM jobs WHERE id=?').get(id) as { server_id: string; output_bytes: number; expired: number } | undefined;
    if (!row || row.server_id !== serverId) throw new AppError('JOB_OWNER', 'Unknown output stream');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > row.output_bytes) throw new AppError('OUTPUT_GAP', 'Output cursor mismatch');
    const overlap = row.output_bytes - offset;
    if (overlap >= bytes.length) return row.output_bytes;
    const data = bytes.subarray(overlap);
    const next = row.output_bytes + data.length;
    const confirm = () => { this.db.prepare('UPDATE jobs SET output_bytes=? WHERE id=?').run(next, id); return next; };
    // Retention already removed this job; confirming its late output lets the agent prune it too.
    if (row.expired) return confirm();
    // Refused output stays on the target: the agent keeps it until confirmed and sends it again.
    if (!this.storage.hasRoom(data.length)) throw new AppError('STORAGE_LOW', 'Hostherd is low on storage space. New output is kept on the server and appears here once space is available.', 507);
    const filename = this.outputPath(id);
    const file = await open(filename, existsSync(filename) ? 'r+' : 'w+', 0o600);
    try {
      let written = 0;
      while (written < data.length) {
        const result = await file.write(data, written, data.length - written, row.output_bytes + written);
        if (!result.bytesWritten) throw new Error('Unable to write output');
        written += result.bytesWritten;
      }
      await file.sync();
    } finally { await file.close(); }
    return confirm();
  }
  async output(id: string, cursor = 0, limit = 65536) {
    const job = this.job(id);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > job.outputBytes) throw new AppError('BAD_CURSOR', 'The output cursor is invalid.');
    limit = Math.min(1024 * 1024, Math.max(1, limit));
    const length = Math.min(limit, job.outputBytes - cursor);
    const bytes = Buffer.alloc(length);
    if (length) {
      const file = await open(this.outputPath(id), 'r');
      try { await file.read(bytes, 0, length, cursor); } finally { await file.close(); }
    }
    return { data: bytes.toString('base64'), cursor, nextCursor: cursor + length, eof: cursor + length >= job.outputBytes };
  }
  /**
   * Hourly retention. `connectedAt` tells since when a server has been connected. Steps
   * are separate, so one failure is logged and the others still run.
   */
  async cleanup(now = Date.now(), connectedAt: (serverId: string) => number | undefined = () => undefined) {
    guarded('Closing stale jobs', () => this.closeStaleJobs(now, connectedAt));
    await guarded('Expiring old jobs', () => this.expireJobs(now));
    guarded('Removing expired job rows', () => this.removeExpiredRows(now, connectedAt));
    guarded('Removing expired request IDs', () => this.db.prepare('DELETE FROM requests WHERE job_id NOT IN (SELECT id FROM jobs WHERE expired=0)').run());
    guarded('Removing expired enrollments', () => this.db.prepare('DELETE FROM enrollments WHERE expires_at<?').run(new Date(now).toISOString()));
    // Request logs, audit events and approvals are pruned just before this in the same hourly pass.
    guarded('Reclaiming database space', () => reclaimSpace(this.db));
    this.revision++;
  }
  private async expireJobs(now: number) {
    const cutoff = new Date(now - JOB_RETENTION_MS).toISOString();
    // Jobs of servers deleted before the cutoff expire too: they can never report an end.
    const rows = this.db.prepare(`SELECT id FROM jobs WHERE expired=0 AND ((ended_at IS NOT NULL AND ended_at<?)
      OR server_id IN (SELECT id FROM servers WHERE deleted_at<?))`).all(cutoff, cutoff) as { id: string }[];
    for (const { id } of rows) {
      try { await unlink(this.outputPath(id)); }
      catch (error) {
        // The row stays, so the next pass tries this file again.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { log.error('output-unlink', `Removing expired job output failed: ${errorLabel(error)}`); continue; }
      }
      // Keep only the ID and acknowledged offset, so reconnect cannot resurrect old jobs.
      this.db.prepare("UPDATE jobs SET state='{}',expired=1 WHERE id=?").run(id);
    }
  }
  /**
   * Agents drop a finished job 30 days after its end, within minutes of starting. Its row is
   * removed only when the agent cannot report it again: the server is deleted, or the job is
   * long past that age and the server has been connected for a while. Rows of a server that
   * is away stay, because it may come back with its old records.
   */
  private removeExpiredRows(now: number, connectedAt: (serverId: string) => number | undefined) {
    this.db.prepare('DELETE FROM jobs WHERE expired=1 AND server_id IN (SELECT id FROM servers WHERE deleted_at IS NOT NULL)').run();
    const remove = this.db.prepare('DELETE FROM jobs WHERE server_id=? AND expired=1 AND ended_at<?');
    for (const { id } of this.servers()) {
      const since = connectedAt(id);
      if (since !== undefined && now - since >= PRUNED_AFTER_CONNECTED_MS) remove.run(id, new Date(now - EXPIRED_ROW_MS).toISOString());
    }
  }
  /** Mark open jobs whose result never arrived. Rows stay until the normal retention cutoff. */
  private closeStaleJobs(now: number, connectedAt: (serverId: string) => number | undefined) {
    const cutoff = new Date(now - STALE_OPEN_JOB_MS).toISOString();
    const endedAt = new Date(now).toISOString();
    const rows = this.db.prepare(`SELECT j.id, j.server_id, j.state, j.status, s.last_seen FROM jobs j JOIN servers s ON s.id=j.server_id
      WHERE j.expired=0 AND j.status IN ('pending','running','unknown') AND (j.started_at IS NULL OR j.started_at<?)`).all(cutoff) as { id: string; server_id: string; state: string; status: string; last_seen: string | null }[];
    const update = this.db.prepare(`UPDATE jobs SET state=?, status='lost', ended_at=? WHERE id=? AND expired=0 AND status IN ('pending','running','unknown')`);
    const changed = this.db.transaction(() => {
      const updated: { id: string; serverId: string }[] = [];
      for (const row of rows) {
        // A connected agent syncs every job it knows on reconnect, so a running job on it
        // can still report. A job still pending or unknown after the cutoff never reached
        // that agent (or was lost), and would otherwise stay open and never expire.
        // A server that is away is given the same time from when it was last connected.
        if (connectedAt(row.server_id) !== undefined ? row.status === 'running' : row.last_seen !== null && row.last_seen >= cutoff) continue;
        const state = JSON.parse(row.state) as Record<string, unknown>;
        state.status = 'lost';
        state.endedAt = endedAt;
        state.error = LOST_ERROR;
        state.errorCode = RESULT_LOST;
        if (update.run(JSON.stringify(state), endedAt, row.id).changes) updated.push({ id: row.id, serverId: row.server_id });
      }
      return updated;
    })();
    for (const row of changed) this.emit('job', row.id, row.serverId, true);
  }
  close() { this.storage.close(); this.db.close(); }
}
