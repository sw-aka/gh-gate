// Repository creation: snapshot, preparation errors, execution and recovery inspection.
// The destination does not exist yet, so the snapshot binds the acting account, the owner,
// the owner's permission evidence, the name's availability, the template and the chosen
// .gitignore and license. Selectable lists for the page live in repoCreate.display, which
// the request revision leaves out (see operations.revision).
import { httpStatus } from '../shared/github-errors.ts';
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { RecoveryItem } from '../shared/recovery.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import { repoCreateDestination, repoCreateRequestBody } from '../shared/repo-create.ts';
import * as github from './github.ts';
import { positiveId, repositoryIdentity } from './github-identity.ts';
import { TRANSPORT_TIMEOUT_MS } from './github-transport.ts';
import { StaleStateError } from '../shared/verification.ts';

const enc = encodeURIComponent;
/** GitHub clocks and ours differ; a repository created this long before dispatch is never ours. */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** The daemon stops waiting after TRANSPORT_TIMEOUT_MS; CLOCK_SKEW_MS also absorbs GitHub's processing time after that. */
export const ATTRIBUTION_WINDOW_MS = CLOCK_SKEW_MS + TRANSPORT_TIMEOUT_MS;

/**
 * Only GitHub's own answers count: a 404, or the transport's "GitHub API redirect rejected
 * (HTTP 3xx)". Network failures, including the transport's generic "request failed
 * (redirects are forbidden)" text, are rethrown so the request is refused, never treated
 * as an available or taken name.
 */
export function lookupStatus(e: unknown): 'missing' | 'redirect' | null {
  const text = String((e as Error)?.message ?? e);
  if (/^GitHub API redirect rejected \(HTTP 3\d\d\)$/.test(text)) return 'redirect';
  const code = httpStatus(e);
  if (code === 404) return 'missing';
  if (code !== null && code >= 300 && code < 400) return 'redirect';
  return null;
}
async function optional(path: string): Promise<any> {
  try { return await github.api(path); } catch (e) { if (lookupStatus(e) === 'missing') return null; throw e; }
}

/** Reads owner/name. Any repository there, including a rename redirect, makes the name taken. */
export async function lookup(owner: string, name: string): Promise<{ state: 'absent' } | { state: 'redirect' } | { state: 'present'; repo: any }> {
  try {
    const repo = await github.api(`repos/${enc(owner)}/${enc(name)}`);
    if (!repo || typeof repo !== 'object') throw new Error('GitHub returned an invalid repository');
    return { state: 'present', repo };
  } catch (e) {
    const kind = lookupStatus(e);
    if (kind === 'missing') return { state: 'absent' };
    if (kind === 'redirect') return { state: 'redirect' };
    throw e;
  }
}

type CanCreate = 'yes' | 'no' | 'unknown';
const visibilityFlag: Record<string, string> = {
  public: 'members_can_create_public_repositories', private: 'members_can_create_private_repositories', internal: 'members_can_create_internal_repositories',
};

export async function snapshot(repo: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
  const owner = String(fields.owner), name = String(fields.name), visibility = String(fields.visibility);
  if (repoCreateDestination(fields).toLowerCase() !== repo.toLowerCase()) throw new Error('the request repository does not match the owner and repository name');
  await beforeRead();
  const viewer = await github.api('user');
  positiveId(viewer?.id);
  if (typeof viewer.login !== 'string' || !viewer.login) throw new Error('GitHub did not identify the approving account');
  const personal = viewer.login.toLowerCase() === owner.toLowerCase();
  let account: Record<string, any>;
  if (personal) {
    if (visibility === 'internal') throw new Error('internal repositories can only be created in an organization');
    account = { login: viewer.login, id: viewer.id, type: 'User', personal: true, role: 'owner', canCreate: 'yes' as CanCreate };
  } else {
    await beforeRead();
    const user = await optional(`users/${enc(owner)}`);
    if (!user) throw new Error(`owner not found on GitHub: ${owner}`);
    positiveId(user.id);
    if (typeof user.login !== 'string' || user.login.toLowerCase() !== owner.toLowerCase()) throw new Error('GitHub returned a different owner');
    if (user.type !== 'Organization') throw new Error(`${user.login} is another user's account; repositories can only be created in your account or an organization`);
    const membership = await optional(`user/memberships/orgs/${enc(user.login)}`);
    const org = await optional(`orgs/${enc(user.login)}`);
    const role = membership?.state === 'active' && ['admin', 'member'].includes(membership?.role) ? membership.role : null;
    let canCreate: CanCreate = 'no';
    if (role === 'admin') canCreate = 'yes';
    else if (role === 'member') {
      const flag = org?.[visibilityFlag[visibility]] ?? org?.members_can_create_repositories;
      canCreate = flag === true ? 'yes' : flag === false ? 'no' : 'unknown';
    }
    account = { login: user.login, id: user.id, type: 'Organization', personal: false, role, canCreate };
  }
  // Selectable owners for the approval page (display only). Missing org scope narrows the list.
  let owners: { login: string; type: string }[] = [{ login: viewer.login, type: 'User' }];
  let ownersComplete = true;
  try {
    await beforeRead();
    const orgs = await github.allPages('user/orgs');
    for (const org of orgs.slice(0, 200)) if (typeof org?.login === 'string') owners.push({ login: org.login, type: 'Organization' });
    if (orgs.length > 200) ownersComplete = false;
  } catch { ownersComplete = false; }
  if (!owners.some((o) => o.login.toLowerCase() === account.login.toLowerCase())) owners.push({ login: account.login, type: account.type });
  owners = [owners[0], ...owners.slice(1).sort((a, b) => a.login.localeCompare(b.login))];
  await beforeRead();
  const found = await lookup(owner, name);
  const existing = found.state === 'present'
    ? { full_name: String(found.repo.full_name ?? `${owner}/${name}`), html_url: typeof found.repo.html_url === 'string' ? found.repo.html_url : null }
    : found.state === 'redirect' ? { redirected: true } : null;
  let template: Record<string, any> | null = null;
  if (fields.template !== undefined) {
    await beforeRead();
    const t = await optional(`repos/${fields.template}`);
    if (!t) throw new Error(`template repository not found: ${fields.template}`);
    repositoryIdentity(t, String(fields.template));
    if (t.is_template !== true) throw new Error(`${t.full_name} is not a template repository`);
    template = { id: t.id, full_name: t.full_name, html_url: t.html_url, private: t.private === true, default_branch: t.default_branch ?? null };
  }
  await beforeRead();
  const gitignoreTemplates = await github.api('gitignore/templates');
  const licenses = await github.api('licenses');
  if (!Array.isArray(gitignoreTemplates) || gitignoreTemplates.some((t) => typeof t !== 'string')) throw new Error('GitHub returned an invalid .gitignore template list');
  if (!Array.isArray(licenses) || licenses.some((l) => typeof l?.key !== 'string')) throw new Error('GitHub returned an invalid license list');
  if (fields.gitignore !== undefined && !gitignoreTemplates.includes(fields.gitignore)) throw new Error(`unknown .gitignore template: ${fields.gitignore}`);
  const chosenLicense = fields.license === undefined ? null : licenses.find((l: any) => l.key === fields.license);
  if (fields.license !== undefined && !chosenLicense) throw new Error(`unknown license key: ${fields.license}`);
  const licenseList = licenses.map((l: any) => ({ key: l.key, name: typeof l.name === 'string' ? l.name : l.key }));
  return { repoCreate: {
    destination: { owner, name, full_name: `${owner}/${name}` },
    viewer: { login: viewer.login, id: viewer.id },
    owner: account,
    available: existing === null, existing, template,
    // Bound choices: only the selected entries, so a catalog change elsewhere does not invalidate approval.
    gitignore: fields.gitignore === undefined ? null : fields.gitignore,
    license: chosenLicense ? { key: chosenLicense.key, name: typeof chosenLicense.name === 'string' ? chosenLicense.name : chosenLicense.key } : null,
    display: { owners, ownersComplete, gitignoreTemplates: [...gitignoreTemplates].sort(), licenses: licenseList },
  } };
}

/** Problems that block approval but leave the request editable (pick another name or owner). */
export function prepareErrors(r: GateRequest): string[] {
  const s = r.operation?.snapshot.repoCreate;
  if (!s || !s.display) return ['refresh this repository creation request to load GitHub state'];
  const errors: string[] = [];
  if (!s.available) errors.push(`${s.destination.full_name} already exists on GitHub${s.existing?.redirected ? ' (the name redirects to a renamed or moved repository)' : ''}; choose another name`);
  if (s.owner.canCreate === 'no') errors.push(`your account cannot create ${r.operation!.draft.visibility} repositories in ${s.owner.login}`);
  return errors;
}

/** Refuses a taken name with a specific message before the generic revision check. */
export function assertCurrent(live: Record<string, any>): void {
  const s = live.repoCreate;
  if (!s?.available) throw new StaleStateError(`${s?.destination?.full_name ?? 'the repository'} already exists on GitHub; it was created or renamed after review. Choose another name.`);
  if (s.owner.canCreate === 'no') throw new StaleStateError(`your account can no longer create this repository in ${s.owner.login}`);
}

/**
 * Differences between a repository and the approved fields. Always: owner, name, visibility,
 * description. Without a template also homepage, has_issues and has_wiki. With a template, the
 * template_repository id when GitHub returns that field.
 */
export function mismatches(created: any, fields: OperationFields, templateId?: number | null): string[] {
  const out: string[] = [];
  const dest = repoCreateDestination(fields);
  if (String(created?.owner?.login ?? '').toLowerCase() !== String(fields.owner).toLowerCase()) out.push('owner');
  if (created?.name !== fields.name || String(created?.full_name ?? '').toLowerCase() !== dest.toLowerCase()) out.push('name');
  const visibility = typeof created?.visibility === 'string' ? created.visibility : created?.private === true ? 'private' : created?.private === false ? 'public' : null;
  if (visibility !== fields.visibility) out.push('visibility');
  if ((created?.description ?? '') !== (fields.description ?? '')) out.push('description');
  if (fields.template === undefined) {
    if ((created?.homepage ?? '') !== (fields.homepage ?? '')) out.push('homepage');
    if (created?.has_issues !== (fields['disable-issues'] !== true)) out.push('issues setting');
    if (created?.has_wiki !== (fields['disable-wiki'] !== true)) out.push('wiki setting');
  } else if (created?.template_repository != null && created.template_repository.id !== templateId) out.push('template');
  return out;
}

/** Each request dispatches at most once per daemon process, whatever happens to its saved state. */
const attempted = new Set<string>();

export async function execute(r: GateRequest, save: (msg: string) => Promise<void>, beforeWrite: () => Promise<void>): Promise<string> {
  const capture = () => ({ id: r.id, type: r.type, repo: r.repo, status: r.status, draft: r.operation?.draft, original: r.operation?.original, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
  const pinned = structuredClone(capture());
  const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) throw new Error('approval or saved request changed before repository creation was dispatched'); };
  const op = r.operation!;
  const { fields: f } = validateOperation(r.type, op.target, op.draft);
  const s = op.snapshot.repoCreate;
  const dest = repoCreateDestination(f);
  if (!s?.available || s.destination.full_name !== dest || dest.toLowerCase() !== r.repo.toLowerCase()) throw new Error('the reviewed repository destination is missing or changed; refresh and review again');
  if (r.repoCreate || attempted.has(r.id)) throw new Error('this request already dispatched a repository creation; inspect recovery instead');
  const { path, body } = repoCreateRequestBody(f, !s.owner.personal);
  let created: any;
  try {
    created = await github.api(path, 'POST', body, async () => {
      // Last step before the request leaves: policy, pin, then the durable dispatch marker.
      // Recovery attributes a repository only when this marker exists and the outcome was unknown.
      assertPinned(); await beforeWrite(); assertPinned();
      if (attempted.has(r.id)) throw new Error('this request already dispatched a repository creation');
      attempted.add(r.id);
      r.repoCreate = { destination: dest, dispatchedAt: new Date().toISOString() };
      await save('dispatching repository creation');
    });
  } catch (e) {
    const code = httpStatus(e), marker = r.repoCreate as GateRequest['repoCreate'];
    if (marker && code !== null && code >= 400 && code < 500) {
      // GitHub definitely refused this request; any repository at the name is someone else's.
      marker.refused = code;
      await save(`GitHub refused repository creation (HTTP ${code})`);
    }
    throw e;
  }
  positiveId(created?.id);
  repositoryIdentity(created, String(created?.full_name ?? ''));
  r.repoCreate!.created = { id: created.id, full_name: created.full_name, html_url: created.html_url, created_at: String(created.created_at ?? '') };
  r.result = { url: created.html_url, edited: !isDeepStrictEqual(op.draft, op.original) };
  await save('GitHub created the repository');
  const wrong = mismatches(created, f, s.template?.id ?? null);
  if (wrong.length) throw new Error(`GitHub created ${created.full_name}, but its ${wrong.join(', ')} differ from the approval; inspect it on GitHub`);
  return created.html_url;
}

/** Read-only recovery: complete, uncertain, or (only when nothing exists) a fresh approval. */
export async function inspect(source: GateRequest): Promise<{ items: RecoveryItem[]; evidence: unknown; remaining: boolean }> {
  const f = source.operation!.draft, dest = repoCreateDestination(f);
  const found = await lookup(String(f.owner), String(f.name));
  const marker = source.repoCreate;
  const dispatchedAt = Date.parse(marker?.dispatchedAt ?? '');
  const refused = marker?.refused;
  const item = (state: RecoveryItem['state'], detail: string, url?: string): RecoveryItem => ({ key: 'repository', title: `Repository ${dest}`, state, detail, ...(url ? { url } : {}) });
  if (found.state === 'redirect') return { remaining: false, evidence: { state: 'redirect' }, items: [item('uncertain', 'The name redirects to a renamed or moved repository. Inspect GitHub; nothing will be created.')] };
  if (found.state === 'absent') {
    if (marker?.created) return { remaining: false, evidence: { state: 'absent' }, items: [item('uncertain', 'GitHub returned a created repository for this request, but nothing exists at this name now: it was created, then deleted, renamed or moved. Inspect GitHub; nothing will be created again.', marker.created.html_url)] };
    return { remaining: true, evidence: { state: 'absent' }, items: [item('remaining', refused !== undefined
      ? `GitHub refused this request's creation (HTTP ${refused}) and no repository exists at this name. A fresh approval is needed.`
      : Number.isFinite(dispatchedAt)
        ? 'No repository exists at this name. Creation may have failed before GitHub created it. New repositories can take a moment to appear, so inspect again before preparing a fresh approval; GitHub refuses a second repository with the same name.'
        : 'Creation was never dispatched and no repository exists at this name. A fresh approval is needed.')] };
  }
  const live = found.repo;
  const createdAt = Date.parse(String(live.created_at ?? ''));
  const evidence = { state: 'present', id: live.id, full_name: live.full_name, created_at: live.created_at, visibility: live.visibility ?? null, private: live.private, description: live.description ?? null };
  const url = typeof live.html_url === 'string' ? live.html_url : undefined;
  if (refused !== undefined) return { remaining: false, evidence, items: [item('uncertain', `GitHub refused this request's creation (HTTP ${refused}), so the repository at this name was created by someone else. Inspect it; nothing will be created.`, url)] };
  if (marker?.created && marker.created.id !== live.id) return { remaining: false, evidence, items: [item('uncertain', 'The repository at this name is not the one GitHub returned for this request. Inspect GitHub; nothing will be created.', url)] };
  const returned = marker?.created?.id === live.id;
  const inWindow = Number.isFinite(dispatchedAt) && Number.isFinite(createdAt) && createdAt >= dispatchedAt - CLOCK_SKEW_MS && createdAt <= dispatchedAt + ATTRIBUTION_WINDOW_MS;
  if (!returned && !inWindow) return { remaining: false, evidence, items: [item('uncertain', 'A repository with this name exists, but it was not created while this request was dispatching its creation. It cannot be attributed to this request; nothing will be created.', url)] };
  const wrong = mismatches(live, f, source.operation!.snapshot.repoCreate?.template?.id ?? null);
  if (wrong.length) return { remaining: false, evidence, items: [item('uncertain', `A repository was created after this request dispatched, but its ${wrong.join(', ')} differ from the approval. Inspect it; nothing will be created again.`, url)] };
  return { remaining: false, evidence, items: [item('complete', 'GitHub has this repository, created after this request dispatched with an unknown outcome, with the approved fields. No new write is needed.', url)] };
}
