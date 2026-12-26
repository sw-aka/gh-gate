import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { cloneEdits, cloneRepository, LABEL_CLONE_LIMIT, labelValues } from '../shared/label-clone.ts';
import { StaleStateError } from '../shared/verification.ts';
import * as identity from './github-identity.ts';
import * as github from './github.ts';

type Label = { id: number; name: string; color: string; description: string | null };
type Values = { name: string; color: string; description: string };
type Repository = { id: number; full_name: string; node_id: string };
type Evidence = { actor: { id: number; login: string }; source: Repository; destination: Repository; sourceLabels: Label[]; destinationLabels: Label[] };
type Change = { source: Label; before: Label | null; after: Values; action: 'create' | 'update' | 'skip' };
const enc = encodeURIComponent;
const sort = (labels: Label[]) => labels.sort((a, b) => a.id - b.id);
const stale = () => new StaleStateError('label clone account, repository or labels changed; refresh and review again');

function checkedLabel(raw: any, repo: string): Label {
  labelValues({ ...raw, description: raw?.description === null ? '' : raw?.description });
  identity.labelIdentity(raw, repo, raw.name);
  return { id: raw.id, name: raw.name, color: raw.color.toLowerCase(), description: raw.description };
}
function checkedRepository(raw: any, repo: string, write: boolean): Repository {
  identity.repositoryIdentity(raw, repo);
  identity.apiIdentity(raw.url, repo, '');
  if (typeof raw.node_id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(raw.node_id)) throw new Error('label clone repository node identity is unavailable');
  if (raw.permissions?.pull !== true || (write && raw.permissions?.push !== true)) throw new Error('label clone requires source read and destination write permission');
  return { id: raw.id, node_id: raw.node_id, full_name: raw.full_name.toLowerCase() };
}

function plan(evidence: Evidence, fields: OperationFields): Change[] {
  const edits = cloneEdits(fields.edits), names = new Set<string>();
  if (edits.some(edit => !evidence.sourceLabels.some(label => label.name === edit.source))) throw new Error('per-label edits must identify an exact reviewed source label');
  const changes: Change[] = evidence.sourceLabels.map(source => {
    const edit = edits.find(row => row.source === source.name);
    const after = { name: edit?.name ?? source.name, color: (edit?.color ?? source.color).toLowerCase(), description: edit?.description ?? source.description ?? '' };
    labelValues(after);
    const key = after.name.toLowerCase();
    if (names.has(key)) throw new Error('multiple source labels select the same destination name');
    names.add(key);
    const before = evidence.destinationLabels.find(label => label.name.toLowerCase() === key) ?? null;
    // Existing spellings remain unchanged, matching gh clone's color/description overwrite.
    if (before) after.name = before.name;
    return { source, before, after, action: before ? fields.force === true ? 'update' : 'skip' : 'create' };
  });
  if (evidence.destinationLabels.length + changes.filter(row => row.action === 'create').length > LABEL_CLONE_LIMIT) {
    throw new Error('label clone would exceed 500 destination labels; reduce the plan before approval');
  }
  return changes;
}

export function createLabelClones(withCredential: typeof github.withReleaseCredential = github.withReleaseCredential) {
  // Reserve before any await, including credential capture; clones of a request share its ID.
  const attempted = new Set<string>();
  async function evidence(repo: string, source: string, api: typeof github.api, guard: () => Promise<void>): Promise<Evidence> {
    const read = async (path: string) => { await guard(); return api(path, 'GET', undefined, guard); };
    const actor = await read('user'); identity.positiveId(actor?.id);
    if (typeof actor.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(actor.login)) throw new Error('label clone account identity is unavailable');
    const sourceRepository = checkedRepository(await read(`repos/${source}`), source, false);
    const destination = checkedRepository(await read(`repos/${repo}`), repo, true);
    if (sourceRepository.id === destination.id || sourceRepository.node_id === destination.node_id) throw new Error('label clone repositories must have distinct identities');
    const labels = async (repository: string): Promise<Label[]> => {
      const result: Label[] = [], ids = new Set(), names = new Set();
      for (let page = 1; page <= LABEL_CLONE_LIMIT / 100 + 1; page++) {
        const batch = await read(`repos/${repository}/labels?per_page=100&page=${page}`);
        if (!Array.isArray(batch) || batch.length > 100 || result.length + batch.length > LABEL_CLONE_LIMIT) throw new Error('label clone requires complete lists of at most 500 labels per repository');
        for (const raw of batch) {
          const label = checkedLabel(raw, repository), key = label.name.toLowerCase();
          if (ids.has(label.id) || names.has(key)) throw new Error('duplicate label evidence; refresh and review again');
          ids.add(label.id); names.add(key); result.push(label);
        }
        if (batch.length < 100) return sort(result);
      }
      throw new Error('incomplete label evidence');
    };
    const sourceLabels = await labels(source), destinationLabels = await labels(repo);
    if (!isDeepStrictEqual(sourceRepository, checkedRepository(await read(`repos/${source}`), source, false))
      || !isDeepStrictEqual(destination, checkedRepository(await read(`repos/${repo}`), repo, true))) throw stale();
    const finalActor = await read('user');
    if (finalActor?.id !== actor.id || finalActor?.login !== actor.login) throw stale();
    return { actor: { id: actor.id, login: actor.login }, source: sourceRepository, destination, sourceLabels, destinationLabels };
  }

  async function snapshot(repo: string, fields: OperationFields, guard: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
    repo = cloneRepository(repo); const source = cloneRepository(fields.source);
    if (source === repo) throw new Error('label clone requires distinct source and destination repositories');
    return withCredential(async api => {
      const saved = await evidence(repo, source, api, guard);
      // Detect page movement, repository reuse and mutation during preparation.
      if (!isDeepStrictEqual(saved, await evidence(repo, source, api, guard))) throw stale();
      return { labelClone: { intent: structuredClone(fields), evidence: saved, plan: plan(saved, fields) } };
    }, guard);
  }

  function enrich(r: GateRequest): void {
    const op = r.operation!, saved = op.snapshot.labelClone;
    if (!saved) {
      delete op.steps; delete op.displayLabels;
      r.prepareErrors = ['Refresh GitHub state and review the complete label clone plan before approving.'];
      return;
    }
    if (!isDeepStrictEqual(saved.intent, op.draft)) throw new Error('label clone intent needs fresh preparation');
    const changes = (saved.plan as Change[]).filter(row => row.action !== 'skip');
    // Progress returned to the agent contains no labels read with the human's credential.
    op.steps = changes.map((_, i) => ({ label: `Clone label ${i + 1}`, status: 'waiting' }));
    op.displayLabels = changes.map(row => `${row.action === 'create' ? 'Create' : 'Update'} label: ${row.after.name}`);
    r.prepareErrors = [];
  }

  async function execute(r: GateRequest, save: (message: string) => Promise<void> = async () => {}, beforeWrite: () => Promise<void> = async () => {}, beforeRead: () => Promise<void> = async () => {}): Promise<string> {
    const capture = () => ({ id: r.id, type: r.type, repo: r.repo, status: r.status, target: r.operation?.target,
      original: r.operation?.original, draft: r.operation?.draft, snapshot: r.operation?.snapshot, revision: r.operation?.revision });
    const pinned = structuredClone(capture());
    const progress = structuredClone(r.operation?.steps);
    const assertPinned = () => {
      if (pinned.type !== 'label.clone' || r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)
        || !isDeepStrictEqual(r.operation?.steps, progress)) throw new Error('label clone approval or progress changed before dispatch');
    };
    assertPinned();
    const saved = pinned.snapshot?.labelClone;
    if (!saved || !isDeepStrictEqual(saved.intent, pinned.draft) || !isDeepStrictEqual(saved.plan, plan(saved.evidence, pinned.draft!))) throw new Error('label clone plan is missing or changed; refresh and review again');
    // Dispatch only from private copies; request evidence remains immutable throughout execution.
    const changes = (saved.plan as Change[]).filter(row => row.action !== 'skip');
    if (attempted.has(pinned.id) || progress?.length !== changes.length || progress.some(step => step.status !== 'waiting')) throw new Error('label clone cannot replay or recover an attempted plan; inspect GitHub before submitting a new request');
    const repo = cloneRepository(pinned.repo), source = cloneRepository(pinned.draft!.source), expected: Evidence = structuredClone(saved.evidence);
    const readGuard = async () => { assertPinned(); await beforeRead(); assertPinned(); };
    const writeGuard = async () => { assertPinned(); await beforeWrite(); assertPinned(); };
    const checkpoint = async (index: number, status: 'running' | 'done' | 'failed', message: string) => {
      assertPinned();
      progress[index].status = status;
      if (status === 'failed') progress[index].error = 'Write not confirmed; it may have applied. Inspect GitHub. Automatic replay and recovery are unsupported.';
      r.operation!.steps = structuredClone(progress);
      await save(message);
      assertPinned();
    };
    attempted.add(pinned.id);
    return withCredential(async api => {
      assertPinned();
      const assertCurrent = async () => {
        assertPinned();
        const live = await evidence(repo, source, api, readGuard);
        assertPinned();
        if (!isDeepStrictEqual(expected, live)) throw stale();
      };
      await assertCurrent();
      for (const [index, change] of changes.entries()) {
        // A failed checkpoint must leave a non-replayable attempt and must never dispatch.
        await checkpoint(index, 'running', `Attempting clone label ${index + 1}; outcome may be uncertain until confirmed`);
        let dispatched = false;
        try {
          const dispatch = async () => {
            assertPinned();
            if (dispatched) throw new Error('label clone cannot replay a dispatched step');
            await writeGuard(); await assertCurrent(); await writeGuard();
            assertPinned(); dispatched = true;
          };
          const path = change.before ? `repos/${repo}/labels/${enc(change.before.name)}` : `repos/${repo}/labels`;
          const payload = change.before ? { color: change.after.color, description: change.after.description } : change.after;
          const raw = await api(path, change.before ? 'PATCH' : 'POST', payload, dispatch);
          assertPinned();
          if (!dispatched) throw new Error('transport did not run the label clone dispatch guard');
          const response = checkedLabel(raw, repo);
          if ((change.before && response.id !== change.before.id) || (!change.before && expected.destinationLabels.some(label => label.id === response.id))
            || response.name !== change.after.name || response.color !== change.after.color || (response.description ?? '') !== change.after.description) throw new Error('GitHub did not confirm the approved label identity and values');
          expected.destinationLabels = sort([...expected.destinationLabels.filter(label => label.id !== response.id), response]);
          await checkpoint(index, 'done', `Confirmed clone label ${index + 1}`);
        } catch (error) {
          // Never persist a mutated identity or overwrite a tampered confirmed prefix.
          assertPinned();
          await checkpoint(index, 'failed', `Clone label ${index + 1} stopped; inspect GitHub before a new request`);
          throw error;
        }
      }
      await assertCurrent();
      return `https://github.com/${repo}/labels`;
    }, readGuard);
  }
  return { snapshot, execute, enrich };
}
const service = createLabelClones();
export const { snapshot, execute, enrich } = service;
