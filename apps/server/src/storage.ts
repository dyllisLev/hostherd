import { EventEmitter } from 'node:events';
import { statfsSync } from 'node:fs';
import { errorLabel, log } from './log.js';

const MIB = 1024 * 1024;
const DEFAULT_RESERVE_BYTES = 512 * MIB;
/** Small volumes keep a share instead of the full default. */
const DEFAULT_RESERVE_SHARE = 0.05;
/** Writing resumes a little above the reserve, so it does not stop and start with every chunk. */
const RESUME_FACTOR = 1.2;
const FREE_CACHE_MS = 1000;
const CHECK_INTERVAL_MS = 30_000;
/** Agents resend unconfirmed output every 10 seconds, so a lasting problem keeps renewing this. */
const FAILURE_WINDOW_MS = 5 * 60_000;

const STORAGE_CODES = new Set(['ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EMFILE', 'ENFILE', 'EACCES', 'EPERM', 'EFBIG']);
export type StorageStatus = 'ok' | 'low' | 'failing';
export interface StorageState { status: StorageStatus; freeBytes: number | null; reserveBytes: number; error?: string }
export interface StorageOptions {
  /** Free bytes to keep; default 512 MiB, or 5% of a smaller volume. 0 turns the check off. */
  reserveBytes?: number;
  statfs?: (path: string) => { bavail: number; blocks: number; bsize: number };
}

/** A failed write to the data directory or its databases, as opposed to bad input. */
export function isStorageError(error: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && (code === 'STORAGE_LOW' || STORAGE_CODES.has(code) || /^SQLITE_(FULL|IOERR|READONLY|CANTOPEN|BUSY|LOCKED)/.test(code));
}

/**
 * Watches the data volume. Job output and file downloads stop while free space is
 * below the reserve, which leaves room for the databases, and resume by themselves.
 * Emits 'change' (StorageState) when the status changes.
 */
export class Storage extends EventEmitter {
  private free: number | null = null;
  private reserve = 0;
  private readAt = 0;
  private isLow = false;
  private failure?: { at: number; label: string };
  private status: StorageStatus = 'ok';
  private timer: NodeJS.Timeout;
  constructor(private directory: string, private options: StorageOptions = {}) {
    super();
    this.timer = setInterval(() => this.state(), CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  /** Current state; announces a change since the last call. */
  state(now = Date.now()): StorageState {
    this.read(now);
    if (this.failure && now - this.failure.at > FAILURE_WINDOW_MS) this.failure = undefined;
    const status: StorageStatus = this.isLow ? 'low' : this.failure ? 'failing' : 'ok';
    const state: StorageState = { status, freeBytes: this.free, reserveBytes: this.reserve, ...(status === 'failing' ? { error: this.failure!.label } : {}) };
    if (status !== this.status) {
      this.status = status;
      if (status === 'ok') log.info('storage:ok', 'Storage recovered; saving resumed');
      else if (status === 'low') log.error('storage:low', `Storage low: ${megabytes(this.free ?? 0)} MiB free, ${megabytes(this.reserve)} MiB reserved; job output and downloads are paused`);
      this.emit('change', state);
    }
    return state;
  }

  /** Whether `bytes` more can be stored without using the reserve. */
  hasRoom(bytes = 0) {
    const { status, freeBytes, reserveBytes } = this.state();
    return status !== 'low' && (freeBytes === null || !reserveBytes || freeBytes - bytes >= reserveBytes);
  }

  /** Records a failed write. `what` names the kind of data, not its content. */
  failed(what: string, error: unknown) {
    this.readAt = 0;
    const label = errorLabel(error);
    // Paused output is reported once as low storage, not as a failure per attempt.
    if (label !== 'STORAGE_LOW') {
      this.failure = { at: Date.now(), label };
      log.error('storage:' + what, `Saving ${what} failed: ${label}`);
    }
    this.state();
  }

  close() { clearInterval(this.timer); }

  private read(now: number) {
    if (now - this.readAt < FREE_CACHE_MS) return;
    this.readAt = now;
    try {
      const { bavail, blocks, bsize } = (this.options.statfs ?? statfsSync)(this.directory);
      this.free = bavail * bsize;
      this.reserve = this.options.reserveBytes ?? Math.min(DEFAULT_RESERVE_BYTES, Math.floor(blocks * bsize * DEFAULT_RESERVE_SHARE));
    } catch (error) {
      // Without a reading, writes are still tried and their own errors are handled.
      this.free = null;
      log.error('storage:statfs', `Reading free space failed: ${errorLabel(error)}`);
    }
    this.isLow = this.free !== null && this.free < this.reserve * (this.isLow ? RESUME_FACTOR : 1);
  }
}
const megabytes = (bytes: number) => Math.floor(bytes / MIB);
