import { repoSettingsSnapshot, repoSettingsPayload, readRepoSetting } from '../shared/repo-settings.ts';
// Repository settings: one explicit PATCH and one topics PUT, each a recorded step.
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { branchLookup, isRepoEdit, visibilityAcknowledgementProblem, repoEditPlan, repoEditPrepareErrors, repoEditStepLabels, REPO_EDIT_STEPS, validateRepoEdit, type RepoEditPlan } from '../shared/repo-edit.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { isDeepStrictEqual } from 'node:util';
import { StaleStateError } from '../shared/verification.ts';
import { positiveId, repositoryIdentity } from './github-identity.ts';
import * as github from './github.ts';

/** A definite GitHub refusal (permission, validation, not found): the write did not happen. */
const refused = (e: unknown): boolean => [400, 401, 403, 404, 422].includes(httpStatus(e) ?? 0);

const enc = encodeURIComponent;
const SHA = /^[0-9a-f]{40}$/;
/** Bounded page-only context: one page of open PRs that target the current default branch. */
const PULL_PAGE = 100;

function names(raw: any): string[] {
  if (!raw || !Array.isArray(raw.names) || raw.names.length > 100 || raw.names.some((n: unknown) => typeof n !== 'string' || n.length > 100)) throw new Error('GitHub returned invalid repository topics');
  return [...raw.names];
}

async function topics(repo: string, api: typeof github.api): Promise<string[]> {
  return names(await api(`repos/${repo}/topics`));
}

function repositoryState(info: any, repo: string) {
  repositoryIdentity(info, repo);
  // Archived, disabled and a missing branch are recorded, not thrown: they become prepare errors for the human.
  if (typeof info.archived !== 'boolean' || typeof info.disabled !== 'boolean') throw new Error('GitHub did not report whether the repository is archived or disabled');
  if (info.description !== null && typeof info.description !== 'string') throw new Error('GitHub returned an invalid repository description');
  if (typeof info.default_branch !== 'string' || !info.default_branch) throw new Error('GitHub returned no default branch');
  return { id: info.id, node_id: info.node_id ?? null, full_name: info.full_name, html_url: info.html_url ?? `https://github.com/${repo}`, description: info.description, default_branch: info.default_branch, archived: info.archived, disabled: info.disabled };
}

/**
 * Bound state: repository identity, description, default branch and topics, plus the requested default
 * branch tip when one is requested. The open PR count is display-only and stays out of the revision.
 */
export async function snapshot(type: string, repo: string, _target: string, fields: OperationFields, beforeRead: () => Promise<void> = async () => {}, api?: typeof github.api): Promise<Record<string, any>> {
  if (!api) return github.withCredential(bound => snapshot(type, repo, _target, fields, beforeRead, bound), beforeRead);
  if (!isRepoEdit(type)) throw new Error('unsupported repository edit operation');
  validateRepoEdit(type, fields);
  await beforeRead();
  const actor = await api('user', 'GET', undefined, beforeRead);
  positiveId(actor?.id);
  if (typeof actor.login !== 'string' || !actor.login) throw new Error('GitHub returned an invalid actor');
  const info = await api(`repos/${repo}`, 'GET', undefined, beforeRead);
  const repository = repositoryState(info, repo);
  await beforeRead();
  const current = await topics(repo, api);
  const repoEdit: Record<string, any> = {
    kind: 'repo-edit',
    actor: { id: actor.id, login: actor.login },
    repository,
    topics: current,
    settings: repoSettingsSnapshot(info, fields),
  };
  const requested = fields['default-branch'];
  if (requested !== undefined) {
    await beforeRead();
    const result: { branch?: any; error?: unknown } = {};
    try { result.branch = await api(`repos/${repo}/branches/${enc(String(requested))}`); } catch (e) { result.error = e; }
    const outcome = branchLookup(String(requested), result, httpStatus);
    // Every unsuccessful read is a page-only prepare error; the error text stays out of the bound snapshot.
    if (outcome !== 'found') repoEdit.targetBranch = { name: String(requested), sha: null, missing: true, ...(outcome === 'renamed' ? { renamed: true } : outcome === 'error' ? { unreadable: true } : {}) };
    else {
      if (typeof result.branch.commit?.sha !== 'string' || !SHA.test(result.branch.commit.sha)) throw new Error('could not read the requested default branch tip');
      repoEdit.targetBranch = { name: result.branch.name, sha: result.branch.commit.sha };
    }
    await beforeRead();
    const pulls = await api(`repos/${repo}/pulls?state=open&base=${enc(info.default_branch)}&per_page=${PULL_PAGE}`);
    if (!Array.isArray(pulls)) throw new Error('could not read open pull requests');
    repoEdit.display = { openPullsTargetingDefault: pulls.length, openPullsAtLeast: pulls.length >= PULL_PAGE };
  }
  return { repoEdit };
}

export function prepareErrors(r: GateRequest): string[] {
  return repoEditPrepareErrors(r.operation!.snapshot, r.operation!.draft);
}

function settingsLabel(plan: RepoEditPlan): string {
  const parts = [plan.description.changes ? 'description' : null, plan.defaultBranch.changes ? `default branch to ${plan.defaultBranch.to}` : null, ...plan.settings.filter(s => s.changes).map(s => s.label)].filter(Boolean);
  return parts.length ? `Update repository ${parts.join(' and ')}` : 'Update repository settings (already as requested; no write)';
}
/** Agent-visible steps come from the requested fields; the page's labels say what each step actually changes. */
export function steps(snapshot: any, fields: OperationFields): { labels: string[]; displayLabels: string[] } {
  const labels = repoEditStepLabels(fields);
  if (!snapshot?.repoEdit || repoEditPrepareErrors(snapshot, fields).some((e) => !/already the default/.test(e))) return { labels, displayLabels: labels };
  const plan = repoEditPlan(snapshot, fields);
  return { labels, displayLabels: labels.map((label) => label === REPO_EDIT_STEPS.settings ? settingsLabel(plan)
    : plan.topics.changes ? `Replace repository topics with: ${plan.topics.to.join(', ') || '(none)'}` : 'Replace repository topics (already as requested; no write)') };
}

/** Runs after the gate's ensureCurrent. Writes only the reviewed plan; topics are never replaced over a change. */
export async function execute(r: GateRequest, save: (msg: string) => Promise<void>, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>, api?: typeof github.api): Promise<string> {
  if (!api) return github.withCredential(bound => execute(r, save, beforeWrite, beforeRead, bound), beforeRead);
  const op = r.operation!;
  validateRepoEdit(r.type, op.draft);
  const errors = repoEditPrepareErrors(op.snapshot, op.draft);
  if (errors.length) throw new Error(`cannot execute: ${errors.join('; ')}`);
  // Approval checked this too; a stored request must never reach GitHub without the human's acknowledgement.
  const unacknowledged = visibilityAcknowledgementProblem(op);
  if (unacknowledged) throw new Error(`cannot execute: ${unacknowledged}`);
  const plan = repoEditPlan(op.snapshot, op.draft), saved = op.snapshot.repoEdit;
  const root = `repos/${r.repo}`, url = saved.repository.html_url;
  const labels = repoEditStepLabels(op.draft);
  if (!op.steps || JSON.stringify(op.steps.map((s) => s.label)) !== JSON.stringify(labels)) throw new Error('saved execution steps do not match the reviewed edit; refresh and review again');
  // The gate's earlier stale check can precede a new credential capture. Compare again
  // in this scope, at each dispatch, so a replaced repository or actor cannot be mutated.
  const expected = structuredClone(saved);
  delete expected.display;
  const assertCurrent = async () => {
    const live = (await snapshot(r.type, r.repo, op.target, op.draft, beforeRead, api)).repoEdit;
    delete live.display;
    if (!isDeepStrictEqual(live, expected)) throw new StaleStateError('repository identity, actor or settings changed since review; refresh and review again');
    // Keep the root identity/settings read last, after topics and branch/PR context.
    // A rename/reuse while those reads run must not redirect the impending write.
    const finalInfo = await api(root, 'GET', undefined, beforeRead);
    if (!isDeepStrictEqual(repositoryState(finalInfo, r.repo), expected.repository) || !isDeepStrictEqual(repoSettingsSnapshot(finalInfo, op.draft), expected.settings)) {
      throw new StaleStateError('repository identity, actor or settings changed since review; refresh and review again');
    }
  };
  const beforeDispatch = async () => { await beforeWrite(); await assertCurrent(); await beforeWrite(); };
  // Check before recording any progress, including a plan whose steps are all no-ops.
  await assertCurrent();
  const indexOf = (label: string) => labels.indexOf(label);
  const display = (label: string) => op.displayLabels?.[indexOf(label)] ?? label;
  // A requested step with nothing to change completes without a write.
  const skip = async (label: string) => {
    const i = indexOf(label); if (i < 0) return;
    op.steps![i].status = 'done'; await save(`completed without a write: ${label}`);
  };
  const step = async (label: string, fn: () => Promise<void>) => {
    const item = op.steps![indexOf(label)]; item.status = 'running'; await save(item.label);
    try { await fn(); item.status = 'done'; await save(`completed: ${item.label}`); }
    // The agent sees the step error, so it stays generic; the GitHub detail goes to the human's activity log.
    catch (e) { item.status = 'failed'; item.error = 'not confirmed; the approval page activity log has the details'; await save(`failed: ${display(item.label)}: ${String((e as Error).message).split('\n')[0].slice(0, 2000)}`); throw e; }
  };
  const settings = plan.description.changes || plan.defaultBranch.changes || plan.settings.some(s => s.changes) ? settingsLabel(plan) : null;
  if (!settings) await skip(REPO_EDIT_STEPS.settings);
  else {
    try {
      await step(REPO_EDIT_STEPS.settings, async () => {
        const data: Record<string, unknown> = repoSettingsPayload(Object.fromEntries(plan.settings.filter(s => s.changes).map(s => [s.key, s.to])));
        if (plan.description.changes) data.description = plan.description.to ?? '';
        if (plan.defaultBranch.changes) data.default_branch = plan.defaultBranch.to;
        await beforeWrite();
        const response = await api(root, 'PATCH', data, beforeDispatch);
        repositoryIdentity(response, r.repo);
        if (response.id !== saved.repository.id) throw new Error('GitHub returned a different repository identity after the settings write');
        for (const setting of plan.settings.filter(s => s.changes)) if (readRepoSetting(response, setting.key) !== setting.to) throw new Error(`GitHub did not confirm the approved ${setting.key}`);
        if (plan.description.changes && (response?.description ?? '') !== (plan.description.to ?? '')) throw new Error('GitHub did not confirm the approved description');
        if (plan.defaultBranch.changes && response?.default_branch !== plan.defaultBranch.to) throw new Error('GitHub did not confirm the approved default branch');
        // The next step expects only our confirmed changes, not arbitrary response state.
        if (plan.description.changes) expected.repository.description = response.description;
        if (plan.defaultBranch.changes) expected.repository.default_branch = plan.defaultBranch.to;
        for (const setting of plan.settings.filter(s => s.changes)) expected.settings[setting.key] = setting.to;
      });
    } catch (e) {
      // Field-only wording: the plan (which settings differed) is the human's private read.
      const rest = labels.includes(REPO_EDIT_STEPS.topics) ? ' Topics were not changed.' : '';
      if (e instanceof StaleStateError) throw e;
      if (refused(e)) throw new Error(`${REPO_EDIT_STEPS.settings} failed: GitHub refused the request, so nothing was changed.${rest} The approval page activity log has the details.`);
      throw new Error(`${REPO_EDIT_STEPS.settings} failed.${rest} GitHub may or may not have applied it; run gh-gate recover ${r.id}`);
    }
  }
  if (!plan.topics.changes) await skip(REPO_EDIT_STEPS.topics);
  else {
    try {
      await step(REPO_EDIT_STEPS.topics, async () => {
        // GitHub's topics PUT replaces the whole list and has no precondition: re-read just before it so a
        // change since review fails here instead of being overwritten.
        await beforeRead();
        if (JSON.stringify(await topics(r.repo, api)) !== JSON.stringify(saved.topics)) throw new Error('repository topics changed on GitHub since review; refresh and review again');
        await beforeWrite();
        const response = names(await api(`${root}/topics`, 'PUT', { names: plan.topics.to }, beforeDispatch));
        if (JSON.stringify([...response].sort()) !== JSON.stringify([...plan.topics.to].sort())) throw new Error('GitHub did not confirm the approved topic list');
      });
    } catch (e) {
      if (e instanceof StaleStateError && !settings) throw e;
      const landed = labels.includes(REPO_EDIT_STEPS.settings) ? `${REPO_EDIT_STEPS.settings} completed; ` : '';
      if (refused(e)) throw new Error(`${landed}${REPO_EDIT_STEPS.topics} failed: GitHub refused the request, so the topics were not changed.${landed ? ` Run gh-gate recover ${r.id}` : ' The approval page activity log has the details.'}`);
      throw new Error(`${landed}${REPO_EDIT_STEPS.topics} failed; GitHub may or may not have applied it. Run gh-gate recover ${r.id}`);
    }
  }
  return url;
}
