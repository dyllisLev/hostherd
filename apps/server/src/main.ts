import path from 'node:path';
import { createApp } from './app.js';
import { errorLabel } from './log.js';
import { startLocalAdmin } from './local-admin.js';

const port = Number(process.env.PORT ?? 3000);
const publicUrl = process.env.PUBLIC_URL ?? `http://localhost:${port}`;
if (process.env.NODE_ENV === 'production' && !publicUrl.startsWith('https://')) throw new Error('PUBLIC_URL must use HTTPS in production');
const reserve = process.env.DISK_RESERVE_MB?.trim();
if (reserve && !/^\d+$/.test(reserve)) throw new Error('DISK_RESERVE_MB must be a whole number of megabytes');
const app = await createApp({ storage: { reserveBytes: reserve ? Number(reserve) * 1024 * 1024 : undefined },
   dataDir: path.resolve(process.env.DATA_DIR ?? './data'), publicUrl,
  releaseDir: process.env.RELEASE_DIR, webDir: process.env.WEB_DIR });
app.server.listen(port, process.env.HOST ?? '0.0.0.0', () => console.log(`Hostherd listening on port ${port}; public URL ${publicUrl}`));
// The admin CLI's socket. The central server still runs without it.
const socketPath = process.env.ADMIN_SOCKET;
const localAdmin = socketPath ? await startLocalAdmin({ socketPath, app: app.app, audit: app.audit })
  .catch(error => { console.error('Local admin socket is unavailable:', error instanceof Error ? error.message : error); return undefined; }) : undefined;
let closing = false;
// Every close step is bounded; this only covers one that never returns. Container stop allows 30 s.
const SHUTDOWN_LIMIT_MS = 20_000;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  setTimeout(() => { console.error('Shutdown took too long; exiting'); process.exit(1); }, SHUTDOWN_LIMIT_MS).unref();
  try { await localAdmin?.close(); await app.close(); process.exit(0); }
  catch (error) { console.error('Shutdown failed:', errorLabel(error)); process.exit(1); }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
