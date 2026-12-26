import type { IncomingMessage, ServerResponse } from 'node:http';
import { readSecretFrame, SECRET_FRAME_MAX, SECRET_INPUT_TYPE, SECRET_UPLOAD_MS } from '../shared/secret-input.ts';
import type { SecretInputMetadata } from '../shared/secret-input.ts';
import { HttpError } from './gate.ts';
import { abortable } from './abortable.ts';

/** A refusal that closes the connection reaches the client only after its whole body was read: else its write fails first. */
export async function readRest(req: IncomingMessage): Promise<void> {
  if (req.readableEnded || req.destroyed) return;
  let left = SECRET_FRAME_MAX;
  await new Promise<void>((done) => {
    const timer = setTimeout(done, 2000);
    req.once('end', done).once('close', done).once('error', done);
    req.on('data', (c: Buffer) => { left -= c.length; c.fill(0); if (left < 0) done(); });
    void timer.unref();
  });
}

/** One pool shared by agent ingress and authenticated human replacement uploads. */
export class SecretUploads {
  #active = 0;
  async receive<T>(req: IncomingMessage, res: ServerResponse, mode: 'submit' | 'edit', use: (metadata: SecretInputMetadata, bytes: Buffer | undefined, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#active >= 3) throw new HttpError(429, 'protected secret upload capacity reached');
    if (req.headers['content-type'] !== SECRET_INPUT_TYPE || req.headers['content-encoding'] || req.url?.includes('?')) throw new HttpError(400, 'invalid protected secret upload');
    const length = req.headers['content-length'];
    if (typeof length !== 'string' || !/^\d{1,6}$/.test(length) || Number(length) < 4 || Number(length) > SECRET_FRAME_MAX || req.headers['transfer-encoding']) throw new HttpError(400, 'protected secret upload needs a bounded content length');
    this.#active++;
    const ac = new AbortController();
    const abort = () => { ac.abort(); req.destroy(); };
    const disconnect = () => { if (!res.writableFinished) abort(); };
    res.on('close', disconnect);
    const timer = setTimeout(abort, SECRET_UPLOAD_MS);
    let bytes: Buffer | undefined;
    try {
      const input = await readSecretFrame(req, mode); bytes = input.bytes;
      if (ac.signal.aborted) throw new Error();
      // The callback must honor the signal by destroying retained input and
      // aborting its I/O. Bound this wait too (e.g. an uncancellable disk save).
      return await abortable(ac.signal, () => use(input.metadata, bytes, ac.signal));
    } catch { throw new HttpError(400, 'protected secret input failed or unavailable; input discarded'); }
    finally { bytes?.fill(0); clearTimeout(timer); res.off('close', disconnect); this.#active--; }
  }
}
