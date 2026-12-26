import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { validateRepoAdmin, repoRenameDestination } from '../shared/repo-admin.ts';
import { isRepoOwner } from '../shared/repo-create.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { repositoryIdentity, positiveId, apiIdentity } from './github-identity.ts';
import * as github from './github.ts';

type Api = typeof github.api;
function renameRepository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, '');
  if (raw.html_url !== `https://github.com/${raw.full_name}` || raw.name !== raw.full_name.split('/')[1]
      || !isRepoOwner(raw.owner?.login) || raw.owner.login.toLowerCase() !== repo.split('/')[0].toLowerCase()
      || typeof raw.node_id !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(raw.node_id)
      || typeof raw.archived !== 'boolean' || typeof raw.disabled !== 'boolean' || typeof raw.private !== 'boolean'
      || !['public', 'private', 'internal'].includes(raw.visibility)) throw new Error('repository rename identity or state is unavailable');
  positiveId(raw.owner.id);
  return { id: raw.id, node_id: raw.node_id, full_name: raw.full_name, name: raw.name,
    owner: { id: raw.owner.id, login: raw.owner.login }, url: raw.url, html_url: raw.html_url,
    archived: raw.archived, disabled: raw.disabled, private: raw.private, visibility: raw.visibility,
    description: raw.description ?? null, default_branch: raw.default_branch ?? null };
}
function keyBlob(key: string): Buffer {
  const [kind, encoded] = key.split(' '), bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '') || bytes.length < 8) throw new Error('invalid SSH public key encoding');
  const n = bytes.readUInt32BE(0);
  if (n > bytes.length - 4 || bytes.subarray(4, 4 + n).toString('utf8') !== kind) throw new Error('SSH public key type does not match its bytes');
  return bytes;
}
function resource(raw: any, type: string, repo: string): any {
  positiveId(raw?.id);
  if (type.includes('deploy-key')) {
    apiIdentity(raw.url, repo, `/keys/${raw.id}`);
    validateRepoAdmin('repo.deploy-key.add', { key: raw.key });
    if (typeof raw.read_only !== 'boolean' || typeof raw.title !== 'string') throw new Error('invalid deploy key evidence');
    return { id: raw.id, key: raw.key, title: raw.title, read_only: raw.read_only, fingerprint: `SHA256:${createHash('sha256').update(keyBlob(raw.key)).digest('base64').replace(/=+$/, '')}` };
  }
  validateRepoAdmin('repo.autolink.create', { 'key-prefix': raw.key_prefix, 'url-template': raw.url_template });
  if (typeof raw.is_alphanumeric !== 'boolean') throw new Error('invalid autolink evidence');
  return { id: raw.id, key_prefix: raw.key_prefix, url_template: raw.url_template, is_alphanumeric: raw.is_alphanumeric };
}
export async function snapshot(type: string, repo: string, _target: string, fields: OperationFields, guard: () => Promise<void> = async () => {}, api?: Api): Promise<Record<string, any>> {
  if (!api) return github.withCredential(bound => snapshot(type, repo, _target, fields, guard, bound), guard);
  validateRepoAdmin(type, fields);
  if (type === 'repo.deploy-key.add') keyBlob(String(fields.key));
  await guard(); const raw = await api(`repos/${repo}`, 'GET', undefined, guard); repositoryIdentity(raw, repo);
  if (typeof raw.archived !== 'boolean' || typeof raw.disabled !== 'boolean' || typeof raw.private !== 'boolean') throw new Error('repository state is unavailable');
  const saved: Record<string, any> = { repository: { id: raw.id, full_name: raw.full_name, archived: raw.archived, disabled: raw.disabled, private: raw.private, description: raw.description ?? null, default_branch: raw.default_branch ?? null } };
  if (type === 'repo.rename') {
    saved.repository = renameRepository(raw, repo);
    await guard(); const actor = await api('user', 'GET', undefined, guard); positiveId(actor?.id);
    if (!isRepoOwner(actor.login)) throw new Error('GitHub did not identify the acting account');
    saved.actor = { id: actor.id, login: actor.login };
    const destination = repoRenameDestination(raw.full_name, fields);
    let availability = 'same-repository';
    if (destination.toLowerCase() !== repo.toLowerCase()) {
      await guard();
      try {
        const found = await api(`repos/${destination}`, 'GET', undefined, guard);
        repositoryIdentity(found, destination);
        availability = 'unavailable';
      } catch (error) {
        const status = httpStatus(error);
        if (status === 404) availability = 'absent';
        else if (status !== null && status >= 300 && status < 400) availability = 'redirect';
        else throw error;
      }
    }
    saved.destination = { name: fields['new-name'], full_name: destination, html_url: `https://github.com/${destination}`, availability };
    await guard();
  }
  if (type.includes('autolink') || type.includes('deploy-key')) {
    const collection = type.includes('autolink') ? 'autolinks' : 'keys';
    if (fields.id !== undefined) {
      await guard(); saved.resource = resource(await api(`repos/${repo}/${collection}/${fields.id}`, 'GET', undefined, guard), type, repo);
      if (saved.resource.id !== fields.id) throw new Error('GitHub returned a different resource ID');
    } else {
      const list: any[] = [];
      for (let page = 1; ; page++) {
        if (page > 30) throw new Error('repository resource list exceeds review limit');
        await guard(); const entries = await api(`repos/${repo}/${collection}?per_page=100&page=${page}`, 'GET', undefined, guard);
        if (!Array.isArray(entries) || entries.length > 100) throw new Error('invalid repository resource list');
        list.push(...entries.map(raw => resource(raw, type, repo)));
        if (entries.length < 100) break;
      }
      if (new Set(list.map(item => item.id)).size !== list.length) throw new Error('duplicate resource identity');
      saved.existing = list.sort((a, b) => a.id - b.id);
    }
  }
  return { repoAdmin: saved };
}
export function prepareErrors(r: GateRequest): string[] {
  const saved = r.operation?.snapshot.repoAdmin, fields = r.operation!.draft;
  if (!saved || saved.repository.disabled !== false) return ['The repository is disabled or its state is unavailable.'];
  if (!['repo.unarchive', 'repo.delete', 'repo.archive'].includes(r.type) && saved.repository.archived !== false) return ['Unarchive the repository before changing its configuration.'];
  if (r.type === 'repo.rename') {
    if (!saved.actor || !saved.repository.node_id || saved.destination?.full_name !== repoRenameDestination(saved.repository.full_name, fields)) return ['Refresh to review the repository rename identity, destination and acting account.'];
    if (saved.repository.name === fields['new-name']) return ['Choose a different repository name.'];
    if (!['absent', 'same-repository'].includes(saved.destination.availability)) return ['The destination name exists or redirects to another repository; choose another name.'];
  }
  if (r.type === 'repo.autolink.create' && saved.existing.some((item: any) => item.key_prefix === fields['key-prefix'])) return ['An autolink already uses this prefix. Review or delete the existing autolink first.'];
  if (r.type === 'repo.deploy-key.add') {
    const fingerprint = createHash('sha256').update(keyBlob(String(fields.key))).digest('base64').replace(/=+$/, '');
    if (saved.existing.some((item: any) => item.fingerprint === `SHA256:${fingerprint}`)) return ['This deploy key already exists in this repository.'];
  }
  return [];
}
/**
 * Why a repository deletion may not be approved yet, or null. The confirmation counts only when
 * the human typed it on the page (a draft save); the request as submitted never carries one.
 * Kept out of prepareErrors: an empty box is the normal state of a new request, not a failure.
 */
export function deleteConfirmationProblem(r: GateRequest): string | null {
  if (r.type !== 'repo.delete') return null;
  const op = r.operation;
  if (!op) return 'The repository deletion request is incomplete.';
  if (op.original?.confirm !== undefined) return 'This request was submitted with its confirmation already filled in. Reject it and ask for a new request; you type the repository name yourself.';
  if (op.draft.confirm !== r.repo) return `Type ${r.repo} exactly to confirm the deletion.`;
  return null;
}
export async function execute(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, api?: Api, save: (message: string) => Promise<void> = async () => {}): Promise<string> {
  if (r.type === 'repo.rename') return executeRename(r, beforeWrite, beforeRead, save, api);
  if (!api) return github.withCredential(bound => execute(r, beforeWrite, beforeRead, bound), beforeRead);
  if (prepareErrors(r).length || deleteConfirmationProblem(r)) throw new Error('repository administration request is not ready for approval');
  const fields = r.operation!.draft, saved = r.operation!.snapshot.repoAdmin;
  const live = await snapshot(r.type, r.repo, '', fields, beforeRead, api);
  if (r.type === 'repo.delete') {
    // GitHub deletes by name. After a rename, a new repository can take the reviewed name, so the
    // numeric ID from this last read before the DELETE must be the reviewed one. The whole-snapshot
    // comparison below already refuses a changed ID (the reviewed snapshot holds repository.id);
    // this block only gives that refusal its own message. It does NOT close the window between this
    // read and the DELETE, which is still sent by name: a rename plus a new repository taking the
    // name inside that window would be deleted. Closing it needs the ID-bound route
    // (DELETE repositories/<reviewed id>), which changes what is executed and is not done here.
    const reviewed = saved.repository?.id;
    if (!Number.isSafeInteger(reviewed) || reviewed < 1) throw new Error('the reviewed repository has no numeric ID; nothing was deleted. Refresh and review again');
    if (live.repoAdmin.repository.id !== reviewed) throw new Error(`${r.repo} on GitHub is not the repository that was reviewed: its numeric ID changed, so the name now belongs to another repository. Nothing was deleted. Refresh and review again`);
  }
  if (!isDeepStrictEqual(live.repoAdmin, saved)) throw new Error('repository configuration changed; refresh and review again');
  const root = `repos/${r.repo}`; await beforeWrite();
  switch (r.type) {
    case 'repo.archive': case 'repo.unarchive': {
      const archived = r.type === 'repo.archive';
      if (saved.repository.archived !== archived) {
        const response = await api(root, 'PATCH', { archived }, beforeWrite); repositoryIdentity(response, r.repo);
        if (response.id !== saved.repository.id || response.archived !== archived) throw new Error('GitHub did not confirm the requested repository and archive state; inspect before submitting again');
      }
      break;
    }
    case 'repo.delete': await api(root, 'DELETE', undefined, beforeWrite); break;
    case 'repo.autolink.create': await api(`${root}/autolinks`, 'POST', { key_prefix: fields['key-prefix'], url_template: fields['url-template'], is_alphanumeric: fields.numeric !== true }, beforeWrite); break;
    case 'repo.autolink.delete': await api(`${root}/autolinks/${saved.resource.id}`, 'DELETE', undefined, beforeWrite); break;
    case 'repo.deploy-key.add': await api(`${root}/keys`, 'POST', { key: fields.key, ...(fields.title !== undefined ? { title: fields.title } : {}), read_only: fields['allow-write'] !== true }, beforeWrite); break;
    case 'repo.deploy-key.delete': await api(`${root}/keys/${saved.resource.id}`, 'DELETE', undefined, beforeWrite); break;
    default: throw new Error('unsupported repository administration operation');
  }
  return `https://github.com/${r.repo}`;
}

const renameAttempted = new Set<string>();
/** One fixed PATCH. Persist intent before send and confirm canonical identity at the new URL. */
async function executeRename(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, save: (message: string) => Promise<void>, api?: Api): Promise<string> {
  const capture = () => ({ id: r.id, type: r.type, repo: r.repo, status: r.status, target: r.operation?.target,
    draft: r.operation?.draft, original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
  const pinned = structuredClone(capture());
  const assertPinned = () => {
    if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('repository rename approval changed before dispatch');
  };
  const guard = async () => { assertPinned(); await beforeRead(); assertPinned(); };
  assertPinned(); validateRepoAdmin('repo.rename', pinned.draft!);
  if (renameAttempted.has(pinned.id) || r.operation?.steps?.length) throw new Error('repository rename was already attempted; inspect both names before a separate request (no replay)');
  if (prepareErrors(r).length) throw new Error('repository rename is not ready for approval');
  const saved = pinned.snapshot!.repoAdmin;
  const work = async (bound: Api): Promise<string> => {
    const current = async () => {
      await guard();
      const live = await snapshot('repo.rename', pinned.repo, '', pinned.draft!, guard, bound);
      if (!isDeepStrictEqual(live, pinned.snapshot)) throw new Error('repository rename state or acting account changed since review; refresh and review again');
    };
    await current();
    let dispatched = false;
    try {
      const raw = await bound(`repos/${pinned.repo}`, 'PATCH', { name: pinned.draft!['new-name'] }, async () => {
        await beforeWrite(); assertPinned(); await current();
        if (renameAttempted.has(pinned.id) || r.operation?.steps?.length) throw new Error('repository rename was already attempted');
        renameAttempted.add(pinned.id);
        r.operation!.steps = [{ label: 'Rename repository (never replay)', status: 'running' }];
        await save('repository rename dispatch intent saved; never replay');
        // Check after persistence and inside the bound transport's final send callback.
        await current(); await beforeWrite(); assertPinned();
        dispatched = true;
      });
      if (!dispatched) throw new Error('transport did not run the rename dispatch guard');
      const expected = { ...saved.repository, name: saved.destination.name, full_name: saved.destination.full_name,
        url: `https://api.github.com/repos/${saved.destination.full_name}`, html_url: saved.destination.html_url };
      const confirm = (value: any) => {
        if (!isDeepStrictEqual(renameRepository(value, saved.destination.full_name), expected)) throw new Error('GitHub did not confirm the exact repository rename');
      };
      confirm(raw);
      await guard(); confirm(await bound(`repos/${saved.destination.full_name}`, 'GET', undefined, guard)); await guard();
      r.operation!.steps![0] = { label: 'Rename repository (never replay)', status: 'done', url: saved.destination.html_url };
      await save('confirmed renamed repository ID, owner, exact name and URL');
      return saved.destination.html_url;
    } catch (error) {
      if (!dispatched) throw error;
      r.operation!.steps![0].status = 'failed';
      throw new Error('Repository rename may already have applied, but the exact repository ID, owner, name and URL were not confirmed. Inspect both names on GitHub before a separate request; no automatic replay.');
    }
  };
  return api ? work(api) : github.withCredential(work, guard);
}
