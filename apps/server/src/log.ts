/**
 * Operator log lines for the container log. Each key prints at most one line per
 * interval; the next line says how many were left out. Callers pass codes and
 * IDs, never command text, file contents or credentials.
 */
const LOG_INTERVAL_MS = 60_000;
const MAX_KEYS = 1000;
const MAX_LINE = 400;

/** One printable line: remote text must not add lines or control characters. */
export const oneLine = (text: string, max = MAX_LINE) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);

export class RateLimitedLog {
  private entries = new Map<string, { at: number; skipped: number }>();
  constructor(private intervalMs = LOG_INTERVAL_MS) {}
  info(key: string, text: string) { this.write(key, text, line => console.log(line)); }
  error(key: string, text: string) { this.write(key, text, line => console.error(line)); }
  private write(key: string, text: string, print: (line: string) => void, now = Date.now()) {
    const entry = this.entries.get(key);
    if (entry && now - entry.at < this.intervalMs) { entry.skipped++; return; }
    print(oneLine(text) + (entry?.skipped ? ` (${entry.skipped} similar lines skipped)` : ''));
    this.entries.delete(key);
    this.entries.set(key, { at: now, skipped: 0 });
    if (this.entries.size > MAX_KEYS) this.entries.delete(this.entries.keys().next().value!);
  }
}
export const log = new RateLimitedLog();

/** An error code when there is one. Messages can quote input, so they are not logged. */
export function errorLabel(error: unknown) {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === 'string' && code ? code : typeof name === 'string' && name ? name : 'unknown error';
}

/** Runs one step of a timer or event handler. A failure is logged and does not reach the caller. */
export function guarded(step: string, run: () => unknown) {
  const failed = (error: unknown) => log.error('step:' + step, `${step} failed: ${errorLabel(error)}`);
  try {
    const result = run();
    if (result instanceof Promise) return result.then(() => {}, failed);
  } catch (error) { failed(error); }
  return undefined;
}
