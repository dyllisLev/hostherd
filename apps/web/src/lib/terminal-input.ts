/**
 * Hostherd accepts terminal messages up to 128 KiB. One UTF-16 unit takes at most 6 bytes
 * in JSON ("\u001b"), so 16 Ki units always fit.
 */
const CHUNK_UNITS = 16 * 1024;

/** Splits pasted text into ordered pieces without cutting a surrogate pair. */
export function inputChunks(data: string, size = CHUNK_UNITS): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + size, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) end--;
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}
