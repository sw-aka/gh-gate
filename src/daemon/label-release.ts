import { generatedRelease } from '../shared/release-notes.ts';
import { assertReviewed } from './release-notes.ts';
// Labels and releases keep preparation, pagination and final checks on one credential.
import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import { validateOperation, type OperationFields } from '../shared/operations.ts';
import { StaleStateError } from '../shared/verification.ts';
import { httpStatus } from '../shared/github-errors.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';
import { checkedAsset } from './assets.ts';

const enc = encodeURIComponent;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map(k => [k, o[k] ?? null]));
export function supports(type: string): boolean {
  return ['label.create', 'label.edit', 'label.delete', 'release.create', 'release.edit', 'release.delete-asset', 'release.upload'].includes(type);
}

/** Fixed-route pagination through the bound API, never a separately authenticated CLI. */
async function allPages(path: string, read: typeof github.api): Promise<any[]> {
  const items: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const batch = await read(`${path}?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length > 100) throw new Error('invalid release list page');
    items.push(...batch);
    if (batch.length < 100) return items;
  }
  throw new Error('release list exceeds the review limit; no write was attempted');
}

/** The tag endpoint omits drafts. Resolve an exact draft from the release list on 404. */
async function releaseForTag(root: string, tag: string, retryMissing: boolean, optional: (path: string) => Promise<any>, read: typeof github.api): Promise<any> {
  // GitHub's list can briefly lag a successful draft creation. Retry only absence;
  // permission failures and ambiguous matches must surface immediately.
  for (let attempt = 0; ; attempt++) {
    const published = await optional(`${root}/releases/tags/${enc(tag)}`);
    if (published) return published;
    const matches = (await allPages(`${root}/releases`, read)).filter((r: any) => r.tag_name === tag);
    if (matches.length > 1) throw new Error('multiple draft releases use this tag; resolve the duplicate drafts on GitHub first');
    if (matches.length || !retryMissing || attempt === 3) return matches[0] ?? null;
    await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
}

export function createLabelReleases(withCredential: typeof github.withReleaseCredential = github.withReleaseCredential) {
  async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}, api?: typeof github.api): Promise<Record<string, any>> {
    if (!api) return withCredential(bound => snapshot(type, repo, target, fields, beforeRead, bound), beforeRead);
    if (!supports(type)) throw new Error('unsupported label/release operation');
    if (type === 'label.create') {
      fields = validateOperation(type, target, fields).fields;
      target = String(fields.name);
    }
    const read: typeof github.api = async path => { await beforeRead(); return api(path, 'GET', undefined, beforeRead); };
    const optional = async (path: string) => { try { return await read(path); } catch (e) { if (httpStatus(e) === 404) return null; throw e; } };
    const root = `repos/${repo}`;
    const actor = await read('user');
    identity.positiveId(actor?.id);
    if (typeof actor.login !== 'string' || !actor.login) throw new Error('GitHub returned an invalid actor');
    const repository = await read(root); identity.repositoryIdentity(repository, repo);
    const repoIdentity = (info: any) => ({ id: info.id, node_id: info.node_id ?? null, full_name: info.full_name.toLowerCase() });
    const result: Record<string, any> = { repository: repoIdentity(repository), actor: { id: actor.id, login: actor.login } };
    if (type.startsWith('label.')) {
      result.label = type === 'label.create' ? await optional(`${root}/labels/${enc(target)}`) : await read(`${root}/labels/${enc(target)}`);
      if (type !== 'label.create' || result.label) identity.labelIdentity(result.label, repo, target);
      if (type === 'label.create' && result.label && fields.force !== true) throw new Error('label already exists; use label edit or label create --force');
      if (type === 'label.create') result.labelCreate = { name: target, force: fields.force === true, action: result.label ? 'update' : 'create' };
      if (result.label) result.label = pick(result.label, ['id', 'name', 'color', 'description']);
    } else {
      const release = await releaseForTag(root, target, type !== 'release.create', optional, read);
      if (release) identity.releaseIdentity(release, repo, target);
      if (!release && type !== 'release.create') throw new Error(`release not found: ${target}`);
      if (type === 'release.create' && release) throw new Error('release already exists; use release edit');
      result.release = release ? pick(release, ['id', 'tag_name', 'name', 'body', 'draft', 'prerelease', 'immutable', 'published_at', 'html_url', 'target_commitish']) : null;
      if (release) result.assets = (release.assets ?? []).map((a: any) => {
        identity.assetIdentity(a, repo);
        return pick(a, ['id', 'name', 'size', 'digest', 'updated_at']);
      });
      if (type === 'release.delete-asset') {
        result.asset = result.assets.find((a: any) => a.name === fields.name);
        if (!result.asset) throw new Error('release asset not found');
      }
      const selectedTag = typeof fields.tag === 'string' ? fields.tag : target;
      if (selectedTag !== target) {
        const occupied = await releaseForTag(root, selectedTag, false, optional, read);
        if (occupied && occupied.id !== release?.id) throw new Error('replacement tag already belongs to a different release');
        result.originalTag = (await optional(`${root}/git/ref/tags/${enc(target)}`))?.object ?? null;
      }
      const tag = await optional(`${root}/git/ref/tags/${enc(selectedTag)}`);
      result.tag = tag?.object ?? null;
      result.releaseTag = selectedTag;
      if (type === 'release.create' || (type === 'release.edit' && (fields.tag !== undefined || fields.target !== undefined || (release.draft && fields.draft === false)))) {
        let commitish = fields.target;
        if (commitish === undefined) {
          if (tag) commitish = selectedTag;
          else if (release) commitish = release.target_commitish;
          else {
            if (typeof repository.default_branch !== 'string' || !repository.default_branch) throw new Error('default branch is unavailable');
            commitish = repository.default_branch;
          }
        }
        result.target_ref = commitish;
        result.target_sha = (await read(`${root}/commits/${enc(String(commitish))}`)).sha;
        if (typeof result.target_sha !== 'string' || !/^[0-9a-f]{40}$/.test(result.target_sha)) throw new Error('release target commit could not be pinned');
        if (tag && (await read(`${root}/commits/${enc(selectedTag)}`)).sha !== result.target_sha) throw new Error('existing tag points at a different commit than --target');
      }
    }
    if (generatedRelease(type, fields)) {
      const previous = fields['notes-start-tag'];
      result.notesRange = previous === undefined ? { selection: 'GitHub automatic previous release' } : {
        selection: previous,
        tag: (await read(`${root}/git/ref/tags/${enc(String(previous))}`)).object,
        sha: (await read(`${root}/commits/${enc(String(previous))}`)).sha,
      };
      if (previous !== undefined && (!result.notesRange.tag || !/^[0-9a-f]{40}$/.test(result.notesRange.sha))) throw new Error('previous tag could not be pinned');
    }
    // Pagination/target resolution may be slow: reject rename/reuse during preparation as well.
    const finalRepository = await read(root); identity.repositoryIdentity(finalRepository, repo);
    if (!isDeepStrictEqual(result.repository, repoIdentity(finalRepository))) throw new StaleStateError('repository identity changed during review; refresh and review again');
    return result;
  }

  async function execute(r: GateRequest, save: (msg: string) => Promise<void> = async () => {}, beforeWrite: () => Promise<void> = async () => {}, beforeRead: () => Promise<void> = async () => {}): Promise<string> {
    if (generatedRelease(r.type, r.operation?.draft)) assertReviewed(r);
    return withCredential(async (api, upload) => {
      const op = r.operation!, t = op.target, root = `repos/${r.repo}`;
      const { fields: f } = validateOperation(r.type, t, op.draft);
      const before = structuredClone(op.snapshot);
      if (r.type === 'label.create' && !before.labelCreate) throw new StaleStateError('Refresh GitHub state and review the label name, repository and acting account before approving this saved request.');
      const expected = structuredClone(before);
      const url = before.release?.html_url ?? `https://github.com/${r.repo}`;
      const assertCurrent = async () => {
        const live = await snapshot(r.type, r.repo, t, f, beforeRead, api);
        if (!isDeepStrictEqual(live, expected)) throw new StaleStateError('repository, actor or label/release state changed since review; refresh and review again');
      };
      const beforeDispatch = async () => { await beforeWrite(); await assertCurrent(); await beforeWrite(); };
      const write = (path: string, method: string, data?: unknown) => api(`${root}/${path}`, method, data, beforeDispatch);
      await assertCurrent();
      switch (r.type) {
        case 'label.create': {
          const name = String(f.name);
          if (before.label) {
            if (f.force !== true) throw new Error('updating an existing label requires force=true');
            await write(`labels/${enc(name)}`, 'PATCH', { color: f.color, ...(f.description !== undefined ? { description: f.description } : {}) });
          } else await write('labels', 'POST', { name, color: f.color, description: f.description ?? '' });
          return `https://github.com/${r.repo}/labels/${enc(name)}`;
        }
        case 'label.edit': await write(`labels/${enc(t)}`, 'PATCH', { ...(f.name !== undefined ? { new_name: f.name } : {}), ...(f.color !== undefined ? { color: f.color } : {}), ...(f.description !== undefined ? { description: f.description } : {}) }); return `https://github.com/${r.repo}/labels/${enc(String(f.name ?? t))}`;
        case 'label.delete': await write(`labels/${enc(t)}`, 'DELETE'); break;
        case 'release.upload': {
          for (let i = 0; i < op.assets!.length; i++) {
            const step = op.steps![i]; step.status = 'running'; await save(step.label);
            try {
              const { bytes, asset } = await checkedAsset(r, i);
              const response = await upload(`${root}/releases/${before.release.id}/assets?name=${enc(asset.name)}`, bytes, beforeDispatch);
              identity.assetIdentity(response, r.repo);
              if (response.name !== asset.name || response.size !== asset.size || (response.digest != null && response.digest !== `sha256:${asset.sha256}`)) throw new Error('GitHub did not confirm the approved release asset');
              expected.assets.push(pick(response, ['id', 'name', 'size', 'digest', 'updated_at']));
              step.status = 'done'; await save(`uploaded ${op.assets![i].name}`);
            } catch (e) { step.status = 'failed'; step.error = String((e as Error).message).slice(0, 2000); await save(`upload failed: ${op.assets![i].name}`); throw e; }
          }
          break;
        }
        case 'release.delete-asset': await write(`releases/assets/${before.asset.id}`, 'DELETE'); break;
        case 'release.create': case 'release.edit': {
          // Preserve the reviewed tag explicitly: draft updates can otherwise replace
          // an uncreated tag with GitHub's generated untagged-* name.
          if (f['verify-tag'] === true && !before.tag) throw new Error('verify-tag requires an existing tag');
          const data = { tag_name: f.tag ?? t, target_commitish: before.target_sha ?? before.release.target_commitish, ...(f.title !== undefined ? { name: f.title } : {}), ...(f.body !== undefined ? { body: f.body } : {}), ...(f.draft !== undefined ? { draft: f.draft } : {}), ...(f.prerelease !== undefined ? { prerelease: f.prerelease } : {}), ...(f.latest !== undefined ? { make_latest: f.latest } : {}) };
          return (await write(r.type === 'release.create' ? 'releases' : `releases/${before.release.id}`, r.type === 'release.create' ? 'POST' : 'PATCH', data)).html_url;
        }
        default: throw new Error(`unsupported operation: ${r.type}`);
      }
      return url;
    }, beforeRead);
  }
  return { snapshot, execute };
}
export const { snapshot, execute } = createLabelReleases();
