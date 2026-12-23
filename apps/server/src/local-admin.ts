import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import path from 'node:path';
import type { AuditLog } from './audit.js';

/** Where the image puts the socket (ADMIN_SOCKET in the Dockerfile): the container user's home, not the data volume. */
export const DEFAULT_ADMIN_SOCKET = '/home/node/.hostherd/admin.sock';
/** Audit actor for writes made through the local admin socket. */
export const LOCAL_ACTOR = 'local-cli';

/**
 * Connections accepted by the local admin socket. Membership is the only proof
 * of a local administrator: it belongs to the connection object, so nothing a
 * client sends (header, cookie, path) can add a TCP connection to it.
 */
const localConnections = new WeakSet<Socket>();
export const isLocalAdmin = (req: Pick<IncomingMessage, 'socket'>): boolean => localConnections.has(req.socket);

/** Sign-in, first setup and agent enrollment are not administrator operations. */
const EXCLUDED = /^\/api\/+(?:setup|login|logout|agent)(?:\/|$)/i;
/** Only plain `/api/…` targets; other pages (OAuth consent, MCP, downloads) stay on the public listener. */
function allowed(url = ''): boolean {
  const pathname = url.split('?')[0];
  return /^\/api\/[\w\-.~%:@!$&'()*+,;=/]*$/.test(pathname) && !EXCLUDED.test(pathname);
}

/** The private directory that holds the socket: ours, a real directory, closed to everyone else. */
function prepareDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw new Error(`${directory} must be a directory that only this user can open (mode 0700)`);
  }
}

const accepts = (socketPath: string) => new Promise<boolean>((resolve, reject) => {
  const probe = connect(socketPath);
  probe.once('connect', () => { probe.destroy(); resolve(true); });
  probe.once('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(false); else reject(error);
  });
});

/** Removes a socket file left by a killed process. A live socket or any other file is an error. */
async function removeStale(socketPath: string) {
  const info = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);
  if (await accepts(socketPath)) throw new Error(`${socketPath} is in use by another process`);
  rmSync(socketPath, { force: true });
}

/**
 * Serves the admin API on a Unix socket for `admin-cli`. Whoever can open the
 * socket is the administrator, so file permissions are the access control.
 */
export async function startLocalAdmin({ socketPath, app, audit }: { socketPath: string; app: RequestListener; audit: AuditLog }) {
  prepareDirectory(path.dirname(socketPath));
  await removeStale(socketPath);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!allowed(req.url)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'LOCAL_PATH_NOT_ALLOWED', error: 'Only administrator API paths are available on the local admin socket.' }));
      return;
    }
    // The normal audit entry is written with the response. Without one the write may still have run.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) res.once('close', () => {
      if (!res.writableFinished) audit.record({
        actor: LOCAL_ACTOR, action: `${req.method} ${req.url!.split('?')[0]}`, target: /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(req.url!)?.[0],
        result: 'error', detail: { reason: 'The client disconnected before the response; the request may have run.' },
      });
    });
    app(req, res);
  });
  server.on('connection', socket => { localConnections.add(socket); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
  // The 0700 directory already keeps others out between listen and chmod.
  chmodSync(socketPath, 0o600);
  return {
    /** Stops accepting, which also removes the socket file, and gives running requests a moment to finish. */
    close: () => new Promise<void>(resolve => {
      const timer = setTimeout(() => server.closeAllConnections(), 2000);
      server.close(() => { clearTimeout(timer); resolve(); });
      server.closeIdleConnections();
    }),
  };
}
