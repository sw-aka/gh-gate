// Separate binary protocol: uint32 BE metadata length, UTF-8 metadata, exact value bytes.
// Never pass the payload to readJson, OperationFields, argv context or diagnostics.
import { SECRET_MAX_BYTES, secretIntent } from './secret-set.ts';
import type { SecretIntent } from './secret-set.ts';

// Keep production disabled until required VM/live acceptance; R3 security review is complete.
export const SECRET_SET_ENABLED = false;
export const SECRET_SET_UNAVAILABLE = 'gh-gate cannot set secrets in this version. Ask the human to do it with gh.';
export const SECRET_INPUT_TYPE = 'application/vnd.gh-gate.secret-v1';
export const SECRET_META_MAX = 4096;
export const SECRET_FRAME_MAX = 4 + SECRET_META_MAX + SECRET_MAX_BYTES;
export const SECRET_UPLOAD_MS = 15_000;
export interface SecretInputMetadata {
  intent: Readonly<SecretIntent>;
  // A caller-generated, per-submission nonce binds one upload to its submitting client.
  client?: string;
  revision?: string;
  replace: boolean;
}
export function secretInputMetadata(raw: unknown, mode: 'submit' | 'edit'): SecretInputMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid protected secret metadata');
  const x = raw as Record<string, unknown>;
  const keys = mode === 'submit' ? ['intent', 'client', 'replace'] : ['intent', 'revision', 'replace'];
  if (Object.keys(x).some(k => !keys.includes(k)) || typeof x.replace !== 'boolean') throw new Error('invalid protected secret metadata');
  if (mode === 'submit' && (x.replace !== true || typeof x.client !== 'string' || !/^[a-f0-9]{64}$/.test(x.client))) throw new Error('invalid protected secret client');
  if (mode === 'edit' && (typeof x.revision !== 'string' || !/^[a-f0-9-]{36}$/.test(x.revision))) throw new Error('invalid protected secret revision');
  return { intent: secretIntent(x.intent), replace: x.replace, ...(mode === 'submit' ? { client: x.client as string } : { revision: x.revision as string }) };
}

/** Own and erase every buffered chunk on success, rejection, disconnect and timeout. */
export async function readSecretFrame(source: AsyncIterable<Uint8Array>, mode: 'submit' | 'edit'): Promise<{ metadata: SecretInputMetadata; bytes?: Buffer }> {
  const frame = Buffer.alloc(SECRET_FRAME_MAX);
  let size = 0;
  try {
    for await (const chunk of source) {
      try {
        if (!(chunk instanceof Uint8Array) || size + chunk.byteLength > frame.length) throw new Error();
        frame.set(chunk, size); size += chunk.byteLength;
        if (size >= 4 && (frame.readUInt32BE(0) > SECRET_META_MAX || frame.readUInt32BE(0) === 0)) throw new Error();
      } finally { chunk.fill(0); }
    }
    if (size < 4) throw new Error();
    const end = 4 + frame.readUInt32BE(0);
    if (end > size || size - end > SECRET_MAX_BYTES) throw new Error();
    const metadata = secretInputMetadata(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(4, end))), mode);
    if (!metadata.replace && size !== end) throw new Error();
    return { metadata, ...(metadata.replace ? { bytes: Buffer.from(frame.subarray(end, size)) } : {}) };
  } catch { throw new Error('invalid protected secret input; input discarded'); }
  finally { frame.fill(0); }
}

export function secretFrame(metadata: SecretInputMetadata, bytes?: Uint8Array): Buffer {
  const header = Buffer.from(JSON.stringify(metadata));
  if (header.length > SECRET_META_MAX || (bytes?.byteLength ?? 0) > SECRET_MAX_BYTES || metadata.replace !== (bytes !== undefined)) throw new Error('invalid protected secret frame');
  const frame = Buffer.alloc(4 + header.length + (bytes?.byteLength ?? 0));
  frame.writeUInt32BE(header.length); frame.set(header, 4);
  if (bytes) frame.set(bytes, 4 + header.length);
  return frame;
}
