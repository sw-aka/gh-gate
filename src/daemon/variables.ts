import { isDeepStrictEqual } from 'node:util';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { validateVariable, variableCollection } from '../shared/variables.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { repositoryIdentity, positiveId, apiIdentity } from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
async function optional(path: string, guard: () => Promise<void>, api: Api) {
  await guard();
  try { return await api(path, 'GET', undefined, guard); }
  catch (error) { if (httpStatus(error) === 404) return null; throw error; }
}
export async function snapshot(type: string, repo: string, _target: string, fields: OperationFields, guard: () => Promise<void> = async () => {}, api?: Api): Promise<Record<string, any>> {
  if (!api) return github.withCredential(bound => snapshot(type, repo, _target, fields, guard, bound), guard);
  validateVariable(type, fields);
  await guard();
  const repository = await api(`repos/${repo}`, 'GET', undefined, guard);
  repositoryIdentity(repository, repo);
  const name = String(fields.name).toUpperCase(), env = fields.env === undefined ? null : String(fields.env);
  let environment: { id: number; name: string } | null = null;
  if (env !== null) {
    const raw = await optional(`repos/${repo}/environments/${encodeURIComponent(env)}`, guard, api);
    if (raw) {
      positiveId(raw.id);
      if (typeof raw.name !== 'string' || raw.name.toLowerCase() !== env.toLowerCase()) throw new Error('GitHub returned a different environment');
      apiIdentity(raw.url, repo, `/environments/${encodeURIComponent(raw.name)}`);
      environment = { id: raw.id, name: raw.name };
    }
  }
  const raw = env !== null && !environment ? null : await optional(`${variableCollection(repo, env ?? undefined)}/${name}`, guard, api);
  let variable: { name: string; value: string; created_at: string; updated_at: string } | null = null;
  if (raw) {
    if (typeof raw.name !== 'string' || raw.name !== name || typeof raw.value !== 'string' || new TextEncoder().encode(raw.value).length > 48 * 1024 || typeof raw.updated_at !== 'string' || !Number.isFinite(Date.parse(raw.updated_at)) || typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at))) throw new Error('GitHub returned invalid variable evidence');
    variable = { name, value: raw.value, created_at: raw.created_at, updated_at: raw.updated_at };
  }
  return { variable: { repository: { id: repository.id, full_name: repository.full_name, archived: repository.archived, disabled: repository.disabled }, name, env, environment, current: variable } };
}
export function prepareErrors(r: GateRequest): string[] {
  const saved = r.operation?.snapshot.variable;
  if (!saved) return ['Variable evidence is unavailable; refresh before approving.'];
  if (saved.repository.archived !== false || saved.repository.disabled !== false) return ['The repository must be active before editing variables.'];
  if (saved.env !== null && !saved.environment) return ['The selected environment does not exist or is not readable. This request cannot create it.'];
  if (r.type === 'variable.delete' && !saved.current) return ['The selected variable does not exist or is not readable.'];
  return [];
}
/** Single structured write, never retry uncertain dispatches. The gate also checks the full revision. */
export async function execute(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, api?: Api): Promise<string> {
  if (!api) return github.withCredential(bound => execute(r, beforeWrite, beforeRead, bound), beforeRead);
  const op = r.operation!; validateVariable(r.type, op.draft);
  const errors = prepareErrors(r); if (errors.length) throw new Error('variable request is not ready; refresh and review again');
  const live = await snapshot(r.type, r.repo, '', op.draft, beforeRead, api);
  if (!isDeepStrictEqual(live.variable, op.snapshot.variable)) throw new Error('variable state changed since review; refresh and review again');
  const saved = op.snapshot.variable, root = variableCollection(r.repo, saved.env ?? undefined);
  await beforeWrite();
  if (r.type === 'variable.delete') await api(`${root}/${saved.name}`, 'DELETE', undefined, beforeWrite);
  else if (!saved.current) await api(root, 'POST', { name: saved.name, value: op.draft.body }, beforeWrite);
  else if (saved.current.value !== op.draft.body) await api(`${root}/${saved.name}`, 'PATCH', { name: saved.name, value: op.draft.body }, beforeWrite);
  return `https://github.com/${r.repo}/settings/variables/actions`;
}
