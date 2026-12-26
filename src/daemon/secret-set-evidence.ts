import { isDeepStrictEqual } from 'node:util';
import type { SecretIntent } from '../shared/secret-set.ts';
import { secretCollection } from '../shared/secret-set.ts';
import type { GitHubTransportClient } from './github-transport.ts';
import { apiIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import { decodeSecretPublicKey } from './secret-values.ts';

export interface SecretMetadata { name: string; created_at: string; updated_at: string }
export interface SecretEvidence {
  actor: { id: number; login: string };
  repository: { id: number; node_id: string; full_name: string; ownerId: number; private: boolean };
  environment: { id: number; name: string } | null;
  publicKey: { key_id: string; key: string };
  current: SecretMetadata | null;
  effect: 'create' | 'replace';
}

function metadata(raw: any): SecretMetadata {
  if (!raw || typeof raw.name !== 'string' || !/^[A-Z_][A-Z_0-9]{0,255}$/.test(raw.name) ||
    ![raw.created_at, raw.updated_at].every(time => typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(time) && Number.isFinite(Date.parse(time)))) throw new Error('invalid secret metadata');
  // Whitelist; never retain unexpected value, ciphertext or arbitrary response fields.
  return { name: raw.name, created_at: raw.created_at, updated_at: raw.updated_at };
}

/** A successful complete list proves observed absence; a target 404 never does. */
async function currentSecret(api: GitHubTransportClient, intent: Readonly<SecretIntent>, guard: () => Promise<void>, atDispatch: () => void): Promise<SecretMetadata | null> {
  const seen = new Set<string>();
  let total: number | undefined, current: SecretMetadata | null = null;
  for (let page = 1; page <= 6; page++) {
    const { data: raw } = await api.jsonResponse(`${secretCollection(intent)}?per_page=100&page=${page}`, 'GET', undefined, guard, atDispatch);
    if (!raw || !Number.isSafeInteger(raw.total_count) || raw.total_count < 0 || raw.total_count > 500 || !Array.isArray(raw.secrets) || raw.secrets.length > 100) throw new Error('secret evidence exceeds bounds or is incomplete');
    total ??= raw.total_count;
    if (total !== raw.total_count) throw new Error('secret list changed during review');
    for (const item of raw.secrets) {
      const entry = metadata(item);
      if (seen.has(entry.name)) throw new Error('duplicate secret metadata');
      seen.add(entry.name);
      if (entry.name === intent.name.toUpperCase()) current = entry;
    }
    if (seen.size > total!) throw new Error('incomplete secret evidence');
    if (raw.secrets.length < 100) {
      if (seen.size !== total) throw new Error('incomplete secret evidence');
      return current;
    }
  }
  throw new Error('secret evidence exceeds bounds');
}

/** Called within one captured credential; both guards run at every HTTP dispatch. */
export async function secretEvidence(api: GitHubTransportClient, intent: Readonly<SecretIntent>, guard: () => Promise<void>, atDispatch: () => void): Promise<SecretEvidence> {
  const { data: actor } = await api.jsonResponse('user', 'GET', undefined, guard, atDispatch);
  positiveId(actor?.id);
  if (typeof actor.login !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(actor.login)) throw new Error('invalid secret actor');
  const { data: repo } = await api.jsonResponse(`repos/${intent.repo}`, 'GET', undefined, guard, atDispatch);
  repositoryIdentity(repo, intent.repo); positiveId(repo.owner?.id);
  apiIdentity(repo.url, intent.repo, '');
  if (typeof repo.node_id !== 'string' || !repo.node_id || repo.node_id.length > 200 || repo.archived !== false || repo.disabled !== false || typeof repo.private !== 'boolean' || repo.permissions?.push !== true) throw new Error('secret repository must be active and writable');
  let environment: SecretEvidence['environment'] = null;
  if (intent.env !== undefined) {
    const { data: env } = await api.jsonResponse(`repos/${intent.repo}/environments/${encodeURIComponent(intent.env)}`, 'GET', undefined, guard, atDispatch);
    positiveId(env?.id);
    if (typeof env.name !== 'string' || env.name.toLowerCase() !== intent.env.toLowerCase()) throw new Error('secret environment identity changed');
    apiIdentity(env.url, intent.repo, `/environments/${encodeURIComponent(env.name)}`);
    environment = { id: env.id, name: env.name };
  }
  const { data: key } = await api.jsonResponse(`${secretCollection(intent)}/public-key`, 'GET', undefined, guard, atDispatch);
  if (!key || typeof key.key_id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(key.key_id)) throw new Error('invalid secret key identity');
  decodeSecretPublicKey(key.key);
  const current = await currentSecret(api, intent, guard, atDispatch);
  return {
    actor: { id: actor.id, login: actor.login },
    repository: { id: repo.id, node_id: repo.node_id, full_name: repo.full_name, ownerId: repo.owner.id, private: repo.private },
    environment, publicKey: { key_id: key.key_id, key: key.key }, current, effect: current ? 'replace' : 'create',
  };
}

export function sameSecretEvidence(before: SecretEvidence, after: SecretEvidence): void {
  if (!isDeepStrictEqual(before, after)) throw new Error('secret identity, public key or metadata changed; review again');
}
