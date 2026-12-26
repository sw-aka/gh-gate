import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from './gate.ts';

export const CSP = [
  "default-src 'self'",
  "img-src 'self' data: https://avatars.githubusercontent.com https://*.githubusercontent.com https://github.com",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/** A JSON object; an empty body counts as {}. */
export async function readJson(req: IncomingMessage, limit: number): Promise<any> {
  const chunks: Buffer[] = [];
  let len = 0;
  for await (const c of req) {
    len += (c as Buffer).length;
    // Read a body somewhat too large to its end, without keeping it: a client still sending cannot read the answer.
    if (len > 2 * limit) break;
    if (len > limit) chunks.length = 0; else chunks.push(c as Buffer);
  }
  if (len > limit) throw new HttpError(413, 'request body too large');
  if (!len) return {};
  let text: string, body: unknown;
  // A byte order mark is kept, so JSON.parse refuses it.
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
  catch { throw new HttpError(400, 'the request body is not valid UTF-8'); }
  try { body = JSON.parse(text); } catch { throw new HttpError(400, 'invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'the request body must be a JSON object');
  return body;
}

/** A path such as `//` is no URL. */
export function requestUrl(req: IncomingMessage, base: string): URL {
  try { return new URL(req.url ?? '/', base); } catch { throw new HttpError(400, 'invalid request path'); }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

export function sendError(res: ServerResponse, e: unknown): void {
  if (res.headersSent) { res.destroy(); return; }
  const status = e instanceof HttpError ? e.status : 500;
  sendJson(res, status, { error: (e as Error)?.message ?? String(e), ...(e instanceof HttpError && e.code ? { code: e.code } : {}) });
}
