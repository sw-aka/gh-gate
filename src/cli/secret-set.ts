import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { secretIntent, SECRET_MAX_BYTES } from '../shared/secret-set.ts';
import { secretFrame, SECRET_INPUT_TYPE, SECRET_UPLOAD_MS } from '../shared/secret-input.ts';
import { paths } from '../shared/paths.ts';

// Deliberately independent from generic flag parsing: its error messages can echo argv.
export function parseSecretSet(argv: string[]) {
  const options: Record<string, string | boolean> = {};
  const names: string[] = [];
  const aliases: Record<string, string> = { b: 'body', a: 'app', e: 'env', R: 'repo', h: 'help' };
  const bools = ['help', 'dry-run', 'no-wait', 'json'];
  let literal = false;
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--' && !literal) { literal = true; continue; }
      if (literal || !arg.startsWith('-')) { names.push(arg); continue; }
      const long = arg.startsWith('--');
      const eq = arg.indexOf('=');
      const key = long ? arg.slice(2, eq < 0 ? undefined : eq) : aliases[arg[1]];
      if (key === 'no-store') throw new Error('unsupported --no-store: requires caller-only key lookup/encryption; daemon credentials are never a fallback');
      if (key === 'env-file' || (!long && arg[1] === 'f')) throw new Error('unsupported --env-file: bounded dotenv parsing and per-secret batch review/partial-completion semantics are not implemented');
      if (['org', 'user', 'repos', 'visibility', 'no-repos-selected'].includes(key) || (!long && ['o', 'u', 'r', 'v'].includes(arg[1]))) throw new Error('account and organization secret administration is deferred');
      if (!key || ![...bools, 'body', 'app', 'env', 'repo'].includes(key) || Object.hasOwn(options, key)) throw new Error('invalid or duplicate secret-set flag');
      const inline = long ? (eq < 0 ? undefined : arg.slice(eq + 1)) : (arg.length > 2 ? arg.slice(2).replace(/^=/, '') : undefined);
      if (bools.includes(key)) { if (inline !== undefined) throw new Error('secret-set boolean flags do not accept values'); options[key] = true; }
      else { const value = inline ?? argv[++i]; if (value === undefined) throw new Error('secret-set flag requires a value'); options[key] = value; }
    }
    if (!options.help && names.length !== 1) throw new Error('provide exactly one secret name; interactive prompting is unsupported');
    return { name: names[0], options };
  } finally { /* Never capture argv in agent context or an error. Caller owns immutable argv strings. */ }
}

export async function secretInput(body: string | undefined, source: AsyncIterable<Uint8Array>, tty = false): Promise<Buffer> {
  if (body !== undefined) {
    if (Buffer.byteLength(body) > SECRET_MAX_BYTES) throw new Error('secret exceeds 48 KiB');
    return Buffer.from(body);
  }
  if (tty) throw new Error('provide --body or pipe bounded UTF-8 input; interactive prompting is unsupported');
  const input = Buffer.alloc(SECRET_MAX_BYTES); let size = 0;
  try {
    for await (const chunk of source) {
      try { if (!(chunk instanceof Uint8Array) || size + chunk.length > input.length) throw new Error(); input.set(chunk, size); size += chunk.length; }
      finally { chunk.fill(0); }
    }
    return Buffer.from(input.subarray(0, size));
  } catch { throw new Error('secret stdin exceeds bounds or was interrupted'); }
  finally { input.fill(0); }
}

/** Which failure it was, never its message: that could name what was sent. */
const code = (e: NodeJS.ErrnoException) => /^E[A-Z]{2,20}$/.test(e.code ?? '') ? ` (${e.code})` : '';

export async function submitSecret(intent: unknown, bytes: Buffer): Promise<any> {
  let frame: Buffer | undefined;
  try {
    frame = secretFrame({ intent: secretIntent(intent), replace: true, client: randomBytes(32).toString('hex') }, bytes);
    bytes.fill(0);
    return await new Promise((resolve, reject) => {
      const req = request({ socketPath: paths.socket, method: 'POST', path: '/secret-input', headers: { 'Content-Type': SECRET_INPUT_TYPE, 'Content-Length': frame!.length } }, res => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 8192) req.destroy(); else chunks.push(c); });
        res.on('error', (e) => reject(new Error(`protected secret response interrupted${code(e)}; do not automatically retry`)));
        res.on('end', () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode !== 201 || !/^[a-f0-9]{12}$/.test(result.id) || !['pending', 'failed'].includes(result.status)) throw new Error();
            // Fixed projection: never trust arbitrary response fields for CLI output.
            resolve({ id: result.id, status: result.status, url: null, edited: false, rejectReason: null, error: result.status === 'failed' ? 'secret input unavailable' : null });
          } catch { reject(new Error('protected secret submission refused or unconfirmed; do not automatically retry')); }
        });
      });
      const timer = setTimeout(() => req.destroy(), SECRET_UPLOAD_MS + 1000);
      req.once('close', () => clearTimeout(timer));
      req.once('error', (e) => reject(new Error(`protected secret submission interrupted${code(e)}; do not automatically retry`)));
      req.end(frame);
    });
  } finally { bytes.fill(0); frame?.fill(0); }
}
