// Login tokens for the review UI. The long-lived secret never leaves the daemon state dir:
// links carry a single-use token = expiry.nonce.HMAC(secret, expiry.nonce), and `gh-gate open`
// first makes the server prove it knows the secret (so a process squatting the port learns nothing).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from './paths.ts';

function mac(secret: string, purpose: string, data: string): string {
  return createHmac('sha256', secret).update(`gh-gate:${purpose}:${data}`).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function mintLoginToken(secret: string, ttlMs: number): string {
  const payload = `${Date.now() + ttlMs}.${randomBytes(16).toString('hex')}`;
  return `${payload}.${mac(secret, 'login', payload)}`;
}

/** Returns the nonce if the token is authentic and unexpired (caller enforces single use). */
export function checkLoginToken(secret: string, token: string): string | null {
  const m = /^(\d{1,15})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(token);
  if (!m) return null;
  if (!safeEqual(m[3], mac(secret, 'login', `${m[1]}.${m[2]}`))) return null;
  if (Number(m[1]) < Date.now()) return null;
  return m[2];
}

export function helloResponse(secret: string, challenge: string): string {
  return mac(secret, 'hello', challenge);
}

/**
 * Publish where the review UI listens and the secret that proves it. The port comes first and every
 * reader reads the secret first, so a reader holding the new secret always gets the new port. The
 * other way round it could sign in at the old port, where another process may listen by now. The
 * old secret goes away first. Readers check the form of a secret, so one still being written is refused.
 */
export async function writeLoginFiles(port: number, secret: string): Promise<void> {
  await rm(paths.uiSecret, { force: true });
  await writeFile(paths.uiPort, String(port), { mode: 0o600 });
  await writeFile(paths.uiSecret, secret, { mode: 0o600, flag: 'wx' });
}

/**
 * Write a 0600 HTML file that forwards the browser to the review UI with a login token, and
 * return its file:// URL. Only this URL appears in process arguments; the token stays on disk
 * (unreadable to sandboxed agents) and in the URL fragment, which is never sent to a server.
 */
export async function writeLaunchFile(port: number, token: string, route: string): Promise<string> {
  const dir = join(paths.launch);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Housekeeping: launch files older than a day are useless (tokens expire).
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    const p = join(dir, f);
    const st = await stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 24 * 3600_000) await rm(p, { force: true });
  }
  const target = `http://127.0.0.1:${port}/#/auth/${token}${route}`;
  const file = join(dir, `${randomBytes(12).toString('hex')}.html`);
  await writeFile(file, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${target}"><title>gh-gate</title>
<p>Opening gh-gate...</p>
`, { mode: 0o600 });
  return `file://${file.split('/').map(encodeURIComponent).join('/')}`;
}
