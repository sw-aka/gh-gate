import { isDeepStrictEqual } from 'node:util';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { validateSecretDelete } from '../shared/secret-delete.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { repositoryIdentity, positiveId, apiIdentity } from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
function path(repo: string, fields: OperationFields): string {
  return `repos/${repo}/${fields.env === undefined ? String(fields.app ?? 'actions') : `environments/${encodeURIComponent(String(fields.env))}`}/secrets/${String(fields.name).toUpperCase()}`;
}
export async function snapshot(_type: string, repo: string, _target: string, fields: OperationFields, guard: () => Promise<void> = async () => {}, api?: Api): Promise<Record<string, any>> {
  if (!api) return github.withCredential(bound => snapshot(_type, repo, _target, fields, guard, bound), guard);
  validateSecretDelete('secret.delete', fields);
  await guard(); const info = await api(`repos/${repo}`, 'GET', undefined, guard); repositoryIdentity(info, repo);
  let environment: { id: number; name: string } | null = null;
  if (fields.env !== undefined) {
    await guard(); const env = await api(`repos/${repo}/environments/${encodeURIComponent(String(fields.env))}`, 'GET', undefined, guard);
    positiveId(env.id); if (typeof env.name !== 'string' || env.name.toLowerCase() !== String(fields.env).toLowerCase()) throw new Error('GitHub returned a different environment');
    apiIdentity(env.url, repo, `/environments/${encodeURIComponent(env.name)}`);
    environment = { id: env.id, name: env.name };
  }
  await guard(); let raw;
  try { raw = await api(path(repo, fields), 'GET', undefined, guard); }
  catch (error) { if (httpStatus(error) !== 404) throw error; raw = null; }
  const name = String(fields.name).toUpperCase();
  if (raw && (raw.name !== name || typeof raw.updated_at !== 'string' || !Number.isFinite(Date.parse(raw.updated_at)) || typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at)))) throw new Error('invalid secret metadata');
  // Deliberately select metadata only. Never retain any unexpected value/encrypted_value fields.
  return { secretDelete: { repository: { id: info.id, full_name: info.full_name, archived: info.archived, disabled: info.disabled }, name, app: fields.app ?? 'actions', env: fields.env ?? null, environment,
    current: raw ? { name, created_at: raw.created_at, updated_at: raw.updated_at } : null } };
}
export function prepareErrors(r: GateRequest): string[] {
  const saved = r.operation!.snapshot.secretDelete;
  if (!saved?.current) return ['Secret metadata is absent or unavailable; refresh before approving deletion.'];
  if (saved.repository.archived !== false || saved.repository.disabled !== false) return ['The repository must be active before deleting secrets.'];
  return [];
}
export async function execute(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, api?: Api): Promise<string> {
  if (!api) return github.withCredential(bound => execute(r, beforeWrite, beforeRead, bound), beforeRead);
  if (prepareErrors(r).length) throw new Error('secret deletion is not ready for approval');
  const fresh = await snapshot(r.type, r.repo, '', r.operation!.draft, beforeRead, api);
  if (!isDeepStrictEqual(fresh.secretDelete, r.operation!.snapshot.secretDelete)) throw new Error('secret metadata changed since review; refresh and review again');
  await beforeWrite(); await api(path(r.repo, r.operation!.draft), 'DELETE', undefined, beforeWrite);
  return `https://github.com/${r.repo}`;
}
