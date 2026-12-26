import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** Read CLI-local text with a byte ceiling, including files that grow while read. */
export async function readBoundedUtf8Input(path: string, limit: number): Promise<string> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('invalid input byte limit');
  const chunks: Buffer[] = [];
  let size = 0;
  const append = (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) throw new Error(`input exceeds ${limit} UTF-8 bytes`);
    chunks.push(chunk);
  };
  if (path === '-') {
    for await (const chunk of process.stdin) append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  } else {
    // Nonblocking open prevents a replaced FIFO from waiting before fstat can reject it.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('input must be a regular file');
      if (info.size > limit) throw new Error(`input exceeds ${limit} UTF-8 bytes`);
      while (true) {
        const buffer = Buffer.alloc(Math.min(8192, limit - size + 1));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        append(buffer.subarray(0, bytesRead));
      }
    } finally { await file.close(); }
  }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
  catch { throw new Error('input must contain valid UTF-8'); }
}
