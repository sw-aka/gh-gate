import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument } from 'yaml';
import { ACTION_LIMITS, actionInputs, actionRunIds, validateActions } from '../shared/actions.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { GateRequest } from '../shared/types.ts';
import { REPO_RE, SHA_RE } from '../shared/validate.ts';
import { apiIdentity, positiveId, repositoryIdentity } from './github-identity.ts';
import * as github from './github.ts';
import { branchAutoMerge, settleAutoMerge } from './auto-merge.ts';
import { httpStatus } from '../shared/github-errors.ts';
import { refusedStatus } from './write-ledger.ts';
import { credentialScope, type CredentialScope } from './credential-scope.ts';

type Guard = () => Promise<void>;
type Api = (path: string, method?: string, data?: unknown, guard?: Guard) => Promise<any>;
const RERUN_FAILED = ['failure', 'timed_out', 'cancelled', 'startup_failure'];
const clone = <T>(value: T): T => structuredClone(value);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message: string): never => { throw new Error(`Actions: ${message}`); };
function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) return fail(`invalid ${name}`);
  return value;
}
function sha(value: unknown): string { if (typeof value !== 'string' || !SHA_RE.test(value)) return fail('invalid commit SHA'); return value; }
function actor(raw: any) {
  positiveId(raw?.id);
  return { id: raw.id, node_id: text(raw.node_id, 'authenticated actor node'), login: text(raw.login, 'authenticated actor login') };
}
function repository(raw: any, repo: string) {
  repositoryIdentity(raw, repo); apiIdentity(raw.url, repo, '');
  if (raw.archived !== false || raw.disabled !== false) fail('repository is archived, disabled or inaccessible');
  return { id: raw.id, node_id: text(raw.node_id, 'repository node'), full_name: repo, default_branch: text(raw.default_branch, 'default branch') };
}
function workflow(raw: any, repo: string) {
  positiveId(raw?.id); apiIdentity(raw.url, repo, `/actions/workflows/${raw.id}`);
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(raw.path) || /[\x00-\x1f\x7f?#\\]/.test(raw.path)) fail('workflow must be a repository YAML file');
  if (!['active', 'disabled_manually', 'disabled_inactivity', 'disabled_fork', 'deleted'].includes(raw.state)) fail('unknown workflow state');
  return { id: raw.id, node_id: text(raw.node_id, 'workflow node'), name: text(raw.name, 'workflow name'), path: raw.path as string, state: raw.state as string,
    url: `https://github.com/${repo}/actions/workflows/${encodeURIComponent(raw.path.split('/').at(-1))}` };
}
function run(raw: any, repo: string, id: string, info: ReturnType<typeof repository>) {
  positiveId(raw?.id); if (String(raw.id) !== id) fail('run database identity differs');
  apiIdentity(raw.url, repo, `/actions/runs/${id}`); repositoryIdentity(raw.repository, repo);
  if (raw.repository.id !== info.id || raw.repository.node_id !== info.node_id) fail('run repository identity differs');
  positiveId(raw.workflow_id); positiveId(raw.run_attempt);
  if (typeof raw.status !== 'string' || !['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'].includes(raw.status)) fail('unknown run state');
  const headRepo = text(raw.head_repository?.full_name, 'head repository').toLowerCase();
  if (!REPO_RE.test(headRepo)) fail('invalid head repository');
  repositoryIdentity(raw.head_repository, headRepo);
  const headNode = text(raw.head_repository.node_id, 'head repository node');
  if (headRepo === repo && (raw.head_repository.id !== info.id || headNode !== info.node_id)) fail('head repository identity differs');
  const referenced = raw.referenced_workflows ?? [];
  if (!Array.isArray(referenced) || referenced.length > 100) fail('invalid reusable workflow references');
  return { id: raw.id, node_id: text(raw.node_id, 'run node'), workflow_id: raw.workflow_id, run_attempt: raw.run_attempt,
    status: raw.status, conclusion: raw.conclusion === null ? null : text(raw.conclusion, 'conclusion'), head_sha: sha(raw.head_sha),
    head_branch: raw.head_branch === null ? null : text(raw.head_branch, 'head branch'), head_repository: { id: raw.head_repository.id, node_id: headNode, full_name: headRepo },
    event: text(raw.event, 'event'), path: text(raw.path, 'workflow reference'), name: text(raw.display_title || raw.name, 'run title'),
    referenced_workflows: referenced.map((v: any) => ({ path: text(v.path, 'reusable workflow path'), sha: sha(v.sha), ...(v.ref ? { ref: text(v.ref, 'reusable workflow ref') } : {}) })),
    url: `https://github.com/${repo}/actions/runs/${id}` };
}
function cache(raw: any) {
  positiveId(raw?.id);
  if (!Number.isSafeInteger(raw.size_in_bytes) || raw.size_in_bytes < 0) fail('invalid cache size');
  return { id: raw.id, key: text(raw.key, 'cache key'), ref: text(raw.ref, 'cache ref'), version: text(raw.version, 'cache version'),
    created_at: text(raw.created_at, 'cache creation time'), size_in_bytes: raw.size_in_bytes };
}
function validateInputDefinition(content: string, fields: OperationFields) {
  const doc = parseDocument(content, { uniqueKeys: true });
  if (doc.errors.length) fail('workflow YAML is invalid');
  let yaml: any; try { yaml = doc.toJS({ maxAliasCount: 50 }); } catch { return fail('workflow YAML aliases exceed bound'); }
  const on = yaml?.on;
  const enabled = on === 'workflow_dispatch' || (Array.isArray(on) && on.includes('workflow_dispatch')) || (on && typeof on === 'object' && Object.hasOwn(on, 'workflow_dispatch'));
  if (!enabled) fail('selected workflow does not declare workflow_dispatch');
  const defs = on && !Array.isArray(on) && typeof on === 'object' ? on.workflow_dispatch?.inputs ?? {} : {};
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) fail('invalid workflow input definitions');
  const inputs = actionInputs(fields.inputs), effective: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(inputs)) if (!Object.hasOwn(defs, key)) fail(`unknown workflow input: ${key}`);
  for (const [key, raw] of Object.entries(defs)) {
    const def = raw as any;
    if (!def || typeof def !== 'object') fail('invalid workflow input definition');
    const value = Object.hasOwn(inputs, key) ? inputs[key] : def.default;
    if (def.required === true && (value === undefined || value === '')) fail(`required workflow input missing: ${key}`);
    if (value === undefined) continue;
    if (def.type === 'boolean' && ![true, false, 'true', 'false'].includes(value)) fail(`input ${key} must be boolean`);
    if (def.type === 'number' && ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '' || !Number.isFinite(Number(value)))) fail(`input ${key} must be numeric`);
    if (def.type === 'choice' && (!Array.isArray(def.options) || !def.options.includes(value))) fail(`input ${key} must match a declared choice`);
    if (['environment', 'string', 'choice'].includes(def.type) && typeof value !== 'string') fail(`input ${key} must be a string`);
    if (!['boolean', 'number', 'choice', 'environment', 'string', undefined].includes(def.type)) fail(`unsupported input type: ${key}`);
    effective[key] = value;
  }
  return { inputs, effective, definitions: defs };
}

/** Fixed API operations only. Dependencies are private test injection, never agent fields. */
export function createActions(deps: { api: Api; withCredential?: CredentialScope<Api> }) {
  const scoped = credentialScope(deps.api, deps.withCredential);
  const attempted = new Set<string>();
  function context(api: Api) {
    async function read(path: string, guard: Guard): Promise<any> {
      await guard(); const value = await api(path, 'GET', undefined, guard); await guard();
      if (!value || Buffer.byteLength(JSON.stringify(value)) > ACTION_LIMITS.evidenceBytes) fail('missing or oversized GitHub response');
      return value;
    }
    async function list(path: string, key: string, guard: Guard): Promise<any[]> {
      const values: any[] = [], ids = new Set<number>(); let total: number | undefined;
      for (let page = 1; page <= Math.ceil(ACTION_LIMITS.resources / 100) + 1; page++) {
        const raw = await read(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, guard), batch = raw[key];
        if (!Array.isArray(batch) || batch.length > 100 || !Number.isSafeInteger(raw.total_count) || raw.total_count < 0 || raw.total_count > ACTION_LIMITS.resources) fail('complete resource list exceeds bounds or is malformed');
        if (total !== undefined && total !== raw.total_count) fail('resource list changed during pagination'); total = raw.total_count;
        for (const item of batch) { positiveId(item?.id); if (ids.has(item.id)) fail('resource pagination repeated identity'); ids.add(item.id); values.push(item); }
        if (values.length > ACTION_LIMITS.resources) fail('resource list exceeds bound');
        if (batch.length < 100) { if (values.length !== total) fail('resource list is incomplete'); return values; }
      }
      return fail('resource pagination did not complete');
    }
    async function resolveWorkflow(repo: string, selector: string, guard: Guard) {
      const path = `repos/${repo}/actions/workflows`;
      if (/^[1-9]\d*$/.test(selector)) {
        const value = workflow(await read(`${path}/${selector}`, guard), repo);
        if (String(value.id) !== selector) fail('workflow database identity differs'); return value;
      }
      const candidates = (await list(path, 'workflows', guard)).map(v => workflow(v, repo)).filter(v => v.name === selector || v.path === selector || v.path.split('/').at(-1) === selector);
      if (candidates.length !== 1) fail('workflow selector must match exactly one ID, filename or name');
      const selected = workflow(await read(`${path}/${candidates[0].id}`, guard), repo);
      if (!isDeepStrictEqual(selected, candidates[0])) fail('workflow changed during lookup'); return selected;
    }
    async function contentAt(repo: string, path: string, commit: string, guard: Guard) {
      const raw = await read(`repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`, guard);
      if (raw.type !== 'file' || raw.path !== path || raw.encoding !== 'base64' || typeof raw.content !== 'string' || !Number.isSafeInteger(raw.size) || raw.size > ACTION_LIMITS.contentBytes || raw.size < 1) fail('workflow file is missing, invalid or oversized');
      // Content URLs carry ?ref=<sha>; validate the resource path separately and require that exact ref.
      const url = new URL(raw.url); if (url.search !== `?ref=${commit}`) fail('workflow file response changed ref'); url.search = '';
      apiIdentity(url.href, repo, `/contents/${path.split('/').map(encodeURIComponent).join('/')}`);
      const bytes = Buffer.from(raw.content, 'base64'), body = bytes.toString('utf8');
      if (bytes.length !== raw.size || !Buffer.from(body).equals(bytes) || body.includes('\0')) fail('workflow file is not complete UTF-8');
      const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (raw.sha !== blob) fail('workflow blob digest differs');
      return { path, commit, blob, content: body };
    }
    // Rerun evidence for one completed same-repository run. Workflow and file reads are shared within one observation.
    async function rerunEvidence(repo: string, id: string, info: ReturnType<typeof repository>, fields: OperationFields, guard: Guard, seen: Map<string, Promise<any>>) {
      const root = `repos/${repo}`;
      const once = (key: string, load: () => Promise<any>) => { if (!seen.has(key)) seen.set(key, load()); return seen.get(key)!.then(clone); };
      const selected = run(await read(`${root}/actions/runs/${id}`, guard), repo, id, info);
      if (selected.status !== 'completed') fail(`only a completed run can be rerun (run ${id} is ${selected.status})`);
      if (selected.head_repository.id !== info.id || selected.head_repository.full_name !== repo) fail('cross-repository run reruns require additional allowed-repository code evidence');
      const flow = await once(`workflow:${selected.workflow_id}`, () => resolveWorkflow(repo, String(selected.workflow_id), guard));
      const path = selected.path.split('@')[0];
      if (path !== flow.path) fail('run workflow path no longer matches workflow identity');
      const code = await once(`code:${path}@${selected.head_sha}`, () => contentAt(repo, path, selected.head_sha, guard));
      const jobs = (await list(`${root}/actions/runs/${selected.id}/attempts/${selected.run_attempt}/jobs`, 'jobs', guard)).map(raw => {
        positiveId(raw.id); apiIdentity(raw.url, repo, `/actions/jobs/${raw.id}`);
        if (raw.run_id !== selected.id || raw.run_attempt !== selected.run_attempt || raw.head_sha !== selected.head_sha || raw.status !== 'completed') fail('job no longer belongs to the reviewed completed run attempt');
        return { id: raw.id, name: text(raw.name, 'job name'), status: raw.status, conclusion: raw.conclusion === null ? null : text(raw.conclusion, 'job conclusion') };
      });
      if (fields.job && !jobs.some((j: any) => String(j.id) === fields.job)) fail('selected job is absent from the reviewed run attempt');
      // GitHub's "rerun failed jobs" also reruns cancelled, timed out and never-started jobs.
      if (fields.failed && !jobs.some((j: any) => RERUN_FAILED.includes(j.conclusion))) fail(`run ${id} has no failed, cancelled or timed out jobs`);
      // Green checks can be all that an armed auto-merge of a pull request at this commit waits for. The policy
      // guard still refuses here; only GitHub's missing answer is recorded as unknown.
      const branch = selected.head_branch;
      const armed = branch === null ? {} : await once(`auto-merge:${branch}@${selected.head_sha}`, async () => {
        await guard(); const found = await branchAutoMerge(repo, branch, info, { sha: selected.head_sha, api: path => api(path, 'GET', undefined, guard) }); await guard();
        return found;
      });
      return { run: selected, workflow: flow, code, jobs, ...armed };
    }
    // `only` limits a rerun observation to one run of the request: the check made just before that run's write.
    async function observe(type: string, repo: string, fields: OperationFields, guard: Guard, only?: string): Promise<any> {
      const root = `repos/${repo}`, info = repository(await read(root, guard), repo);
      const evidence: any = { kind: 'actions', type, repository: info, actor: actor(await read('user', guard)), intent: clone(fields) };
      if (type === 'run.rerun') {
        const ids = actionRunIds(fields['run-id']), seen = new Map<string, Promise<any>>();
        const observed: any[] = [];
        for (const id of ids) if (only === undefined || only === id) observed.push(await rerunEvidence(repo, id, info, fields, guard, seen));
        // A single-run request keeps the original evidence shape.
        if (ids.length === 1) Object.assign(evidence, observed[0]); else evidence.runs = observed;
      } else if (type.startsWith('run.')) {
        const selected = run(await read(`${root}/actions/runs/${fields['run-id']}`, guard), repo, String(fields['run-id']), info);
        evidence.run = selected;
        if (type === 'run.cancel' && selected.status === 'completed') fail('completed runs cannot be cancelled');
        if (type === 'run.delete' && selected.status !== 'completed') fail('cancel an active run before requesting deletion');
      } else if (type.startsWith('workflow.')) {
        evidence.workflow = await resolveWorkflow(repo, String(fields.workflow), guard);
        if (evidence.workflow.state === 'deleted') fail('workflow was deleted');
        const ref = type === 'workflow.run' && fields.ref ? String(fields.ref) : info.default_branch;
        const commit = await read(`${root}/commits/${encodeURIComponent(ref)}`, guard);
        const commitSha = sha(commit.sha); apiIdentity(commit.url, repo, `/commits/${commitSha}`);
        evidence.ref = { name: ref, sha: commitSha };
        evidence.code = await contentAt(repo, evidence.workflow.path, commitSha, guard);
        if (type === 'workflow.run') {
          if (evidence.workflow.state !== 'active') fail('enable the workflow before dispatching');
          // Dispatch only accepts branch/tag names; validate a real ref, never an arbitrary commit expression.
          const matches: any[] = [];
          for (const namespace of ['heads', 'tags']) {
            const refs = await read(`${root}/git/matching-refs/${namespace}/${encodeURIComponent(ref)}`, guard);
            if (!Array.isArray(refs) || refs.length > ACTION_LIMITS.resources) fail('invalid dispatch ref lookup');
            for (const item of refs) if (item.ref === `refs/${namespace}/${ref}`) matches.push(item);
          }
          if (matches.length !== 1) fail('dispatch requires an unambiguous existing branch or tag name');
          const exact = matches[0];
          apiIdentity(exact.url, repo, `/git/refs/${exact.ref.slice(5).split('/').map(encodeURIComponent).join('/')}`);
          let object = exact.object;
          const tags: { sha: string; node_id: string; target: string; type: string }[] = [], seen = new Set<string>();
          while (object?.type === 'tag') {
            const tagSha = sha(object.sha);
            if (tags.length >= 16 || seen.has(tagSha)) fail('annotated tag chain is cyclic or exceeds bound');
            seen.add(tagSha);
            const tag = await read(`${root}/git/tags/${tagSha}`, guard);
            apiIdentity(tag.url, repo, `/git/tags/${tagSha}`);
            if (sha(tag.sha) !== tagSha || !['tag', 'commit'].includes(tag.object?.type)) fail('annotated tag does not identify a commit');
            tags.push({ sha: tagSha, node_id: text(tag.node_id, 'tag node'), target: sha(tag.object.sha), type: tag.object.type });
            object = tag.object;
          }
          if (object?.type !== 'commit' || sha(object.sha) !== commitSha) fail('dispatch ref no longer identifies the reviewed commit');
          evidence.ref.identity = { ref: exact.ref, node_id: text(exact.node_id, 'ref node'), sha: sha(exact.object.sha), tags };
          evidence.dispatch = validateInputDefinition(evidence.code.content, fields);
        }
      } else {
        const filter = fields.ref ? `?ref=${encodeURIComponent(String(fields.ref))}` : '';
        const caches = (await list(`${root}/actions/caches${filter}`, 'actions_caches', guard)).map(cache);
        evidence.caches = caches.filter(v => (!fields.ref || v.ref === fields.ref) && (fields.all || (/^[1-9]\d*$/.test(String(fields.cache)) ? String(v.id) === fields.cache : v.key === fields.cache))).sort((a, b) => a.id - b.id);
        if (!evidence.caches.length && !fields['succeed-on-no-caches']) fail('no matching caches found');
      }
      if (Buffer.byteLength(JSON.stringify(evidence)) > ACTION_LIMITS.evidenceBytes) fail('review evidence exceeds bound');
      return { actions: evidence };
    }
    async function snapshot(type: string, repo: string, target: string, fields: OperationFields, beforeRead: Guard = async () => {}, only?: string) {
      validateActions(type, target, fields);
      if (!REPO_RE.test(repo)) fail('invalid repository');
      const pinned = clone(fields), guard = async () => { await beforeRead(); if (!isDeepStrictEqual(pinned, fields)) fail('intent changed during lookup'); };
      const a = await observe(type, repo.toLowerCase(), pinned, guard, only), b = await observe(type, repo.toLowerCase(), pinned, guard, only);
      if (!isDeepStrictEqual(a, b)) fail('context changed during lookup; refresh and review again');
      return clone(b);
    }
    async function execute(r: GateRequest, beforeWrite: Guard = async () => {}, beforeRead: Guard = beforeWrite, save: (message: string) => Promise<void> = async () => {}) {
      if (r.status !== 'approved' || !r.operation || !/^[0-9a-f]{12}$/.test(r.id)) fail('requires human approval');
      validateActions(r.type, r.operation!.target, r.operation!.draft);
      const capture = () => ({ id: r.id, type: r.type, repo: r.repo, target: r.operation!.target, draft: r.operation!.draft, original: r.operation!.original, snapshot: r.operation!.snapshot, revision: r.operation!.revision });
      const pinned = clone(capture()), e = pinned.snapshot.actions, root = `repos/${pinned.repo.toLowerCase()}`;
      if (!e || hash(pinned.snapshot) !== pinned.revision) fail('missing reviewed context');
      const assertPinned = () => { if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) fail('approval or reviewed intent changed'); };
      const guard = async () => { assertPinned(); await beforeRead(); assertPinned(); };
      // Before each write of a several-run rerun, check the run about to be rerun; earlier runs have legitimately changed.
      const current = async (removed: number[] = [], only?: string) => {
        const live = await snapshot(pinned.type, pinned.repo, pinned.target, pinned.draft, guard, only);
        const expected = clone(pinned.snapshot);
        if (!isDeepStrictEqual(live.actions.actor, expected.actions.actor)) fail('authenticated actor changed; refresh before approval');
        if (removed.length) expected.actions.caches = expected.actions.caches.filter((v: any) => !removed.includes(v.id));
        if (only !== undefined && expected.actions.runs) expected.actions.runs = expected.actions.runs.filter((v: any) => String(v.run.id) === only);
        settleAutoMerge(live, expected, true);
        if (!isDeepStrictEqual(live, expected)) fail('reviewed context changed; refresh before approval');
      };
      if (attempted.has(pinned.id)) fail('already attempted; inspect GitHub before a new request');
      await current();
      const fields = pinned.draft;
      const writes: { path: string; method: string; data?: unknown; cacheId?: number; runId?: string }[] = [];
      switch (pinned.type) {
        case 'run.cancel': writes.push({ path: `actions/runs/${e.run.id}/${fields.force ? 'force-cancel' : 'cancel'}`, method: 'POST' }); break;
        case 'run.delete': writes.push({ path: `actions/runs/${e.run.id}`, method: 'DELETE' }); break;
        case 'run.rerun':
          if (e.runs) for (const v of e.runs) writes.push({ path: `actions/runs/${v.run.id}/${fields.failed ? 'rerun-failed-jobs' : 'rerun'}`, method: 'POST', data: { enable_debug_logging: fields.debug === true }, runId: String(v.run.id) });
          else writes.push({ path: fields.job ? `actions/jobs/${fields.job}/rerun` : `actions/runs/${e.run.id}/${fields.failed ? 'rerun-failed-jobs' : 'rerun'}`, method: 'POST', data: { enable_debug_logging: fields.debug === true } });
          break;
        case 'workflow.enable': case 'workflow.disable': writes.push({ path: `actions/workflows/${e.workflow.id}/${pinned.type.split('.')[1]}`, method: 'PUT' }); break;
        case 'workflow.run': writes.push({ path: `actions/workflows/${e.workflow.id}/dispatches`, method: 'POST', data: { ref: e.ref.name, inputs: e.dispatch.inputs } }); break;
        case 'cache.delete': for (const v of e.caches) writes.push({ path: `actions/caches/${v.id}`, method: 'DELETE', cacheId: v.id }); break;
      }
      const removed: number[] = [];
      for (let i = 0; i < writes.length; i++) {
        const w = writes[i]; let dispatched = false;
        // Persist a running checkpoint before attempting any write; restart recovery never resends it.
        r.operation!.steps ??= writes.map(v => ({ label: v.cacheId ? `Delete cache ${v.cacheId}` : v.runId ? `Rerun run ${v.runId}` : pinned.type, status: 'waiting' }));
        const step = r.operation!.steps[i];
        if (step.status !== 'waiting') fail('write step already attempted; inspect GitHub');
        step.status = 'running'; await save(`attempting ${step.label}`);
        try {
          await api(`${root}/${w.path}`, w.method, w.data, async () => {
            assertPinned(); await beforeWrite(); assertPinned();
            await current(removed, w.runId); await beforeWrite(); assertPinned();
            if (i === 0 && attempted.has(pinned.id)) fail('already attempted');
            attempted.add(pinned.id); dispatched = true;
          });
          if (!dispatched) fail('transport did not enforce dispatch guard');
          step.status = 'done'; await save(`GitHub accepted ${step.label}`);
          if (w.cacheId) removed.push(w.cacheId);
        } catch (error) {
          const status = httpStatus(error);
          step.status = 'failed'; step.error = !dispatched ? 'Dispatch blocked before send; review fresh context.'
            : status !== null && refusedStatus(status) ? `GitHub refused this (HTTP ${status}) and changed nothing${i ? '; the steps before it were done' : ''}.`
            : 'GitHub outcome uncertain. Inspect GitHub; this attempt will not be replayed.';
          await save(step.error); throw new Error(step.error);
        }
      }
      return e.run?.url ?? e.runs?.[0]?.run.url ?? e.workflow?.url ?? `https://github.com/${pinned.repo}/actions/caches`;
    }
    return { snapshot, execute };
  }
  return {
    snapshot: async (type: string, repo: string, target: string, fields: OperationFields, beforeRead: Guard = async () => {}) => {
      validateActions(type, target, fields);
      const pinned = clone(fields);
      const guard = async () => { await beforeRead(); if (!isDeepStrictEqual(pinned, fields)) fail('intent changed during credential lookup'); };
      return scoped(api => context(api).snapshot(type, repo, target, fields, guard), guard);
    },
    execute: async (r: GateRequest, beforeWrite: Guard = async () => {}, beforeRead: Guard = beforeWrite, save?: (message: string) => Promise<void>) => {
      const capture = () => ({ id: r.id, type: r.type, repo: r.repo, operation: r.operation });
      const pinned = clone(capture());
      const guard = async () => {
        if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) fail('approval or reviewed intent changed');
        await beforeRead();
        if (r.status !== 'approved' || !isDeepStrictEqual(capture(), pinned)) fail('approval or reviewed intent changed');
      };
      // The inner snapshot calls and every write in a bulk deletion share this
      // scope; never reopen a credential scope from a transport dispatch guard.
      return scoped(api => context(api).execute(r, beforeWrite, beforeRead, save), guard);
    },
  };
}
const production = createActions({ api: (...args) => github.api(...args), withCredential: (...args) => github.withCredential(...args) });
export const snapshot = production.snapshot;
export const execute = production.execute;
