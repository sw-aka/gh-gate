import { isDeepStrictEqual } from 'node:util';
import type { GateRequest } from '../shared/types.ts';
import type { OperationFields } from '../shared/operations.ts';
import { PROJECT_LIMITS, PROJECT_MUTATIONS, PROJECT_QUERIES, isNodeId, isProject, projectReadFields, validateProjectOperation } from '../shared/projects.ts';
import { runProjectRead } from '../shared/project-read.ts';
import * as github from './github.ts';
import * as identity from './github-identity.ts';
import { StaleStateError } from '../shared/verification.ts';

// GitHub Projects in the daemon. project.read: no GitHub access before approval, then one fixed read
// under the human's credential. Writes (project.item-*, and project associations of issue.create and
// issue.edit): snapshots bind the reviewed IDs and values; execution re-snapshots, sends one fixed
// mutation per change, and verifies the result by re-reading. Any failure after dispatch is uncertain.

/** The token lacks the project scope. Surfaces at execution as the request's error. */
export class ProjectScopeError extends Error {}

/**
 * Refusals that need no project read: they are shown to the agent at once. Input validation, owner
 * mismatch and duplicate titles are thrown directly; the allowlist guard, REST checks of the issue and
 * the login scope are tagged here. Everything else raised after the first project read is pending.
 */
const refusals = new WeakSet<object>();
function refuseNow<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((e: unknown) => { if (e && typeof e === 'object') refusals.add(e); throw e; });
}

/**
 * Runs the project part of preparation. A failure during the project read with the human's credential
 * is not refused: the request is saved as pending with snapshot.project.error, the message is shown to
 * the human as a prepare error, and the agent receives the same 201 response as for a valid request.
 * This includes a ProjectScopeError raised by GitHub mid-read. Immediate (not converted): the refuseNow
 * checks (REST issue or repository checks, the allowlist guard). The header scope check runs before the
 * read (requireProjectScope) and refuses at once.
 */
async function projectRead(load: () => Promise<Record<string, any>>): Promise<Record<string, any>> {
  try { return await load(); }
  catch (e) {
    if (e && typeof e === 'object' && refusals.has(e)) throw e;
    const display = e && typeof e === 'object' ? errorDisplays.get(e) : undefined;
    return { project: { version: 1, error: true, message: String((e as Error)?.message ?? e).split('\n')[0].slice(0, 500), ...(display ? { display } : {}) } };
  }
}

/**
 * Page-only context for a failure after the project was found (for example `field not found`): the project's
 * real title and its settable fields, so the human can see what was meant and pick a field. It lands in
 * snapshot.project.display, which is excluded from the revision and, like every snapshot, never reaches the agent.
 */
const errorDisplays = new WeakMap<object, Record<string, unknown>>();
function withDisplay(e: unknown, display: Record<string, unknown>): unknown {
  if (e && typeof e === 'object' && !refusals.has(e) && !errorDisplays.has(e)) errorDisplays.set(e, display);
  return e;
}

const SCOPE_MESSAGE = 'gh-gate\'s GitHub login lacks the "project" scope. In your own terminal (not the agent) run: gh auth refresh -h github.com -s project ; then press Refresh on this request.';

/** Binds the normalized read. The owner must be the anchor repository's owner. */
export function snapshot(repo: string, fields: unknown): { project: { version: 1; read: Record<string, unknown> } } {
  const read = projectReadFields(fields);
  const owner = repo.split('/')[0]!;
  if (String(read.owner).toLowerCase() !== owner.toLowerCase()) throw new Error(`project owner must be the repository owner (${owner}) in this build`);
  return { project: { version: 1, read } };
}

/** Errors proven to come before any write (GraphQL scope or permission refusals on a mutation). */
const definite = new WeakSet<object>();

/**
 * A mutation answered with INSUFFICIENT_SCOPES or FORBIDDEN wrote nothing only when the response
 * carries no root payload (data absent or data[rootField] null) and every error in the response,
 * refusals or not, is scoped to the root field itself (path absent or exactly [rootField]).
 * Otherwise the outcome is uncertain.
 */
function mutationRefusal(response: unknown, owner: string, rootField: string): Error | null {
  const errors: any[] = Array.isArray((response as { errors?: unknown } | null)?.errors) ? (response as { errors: any[] }).errors : [];
  const refusals = errors.filter((e) => e?.type === 'INSUFFICIENT_SCOPES' || e?.type === 'FORBIDDEN');
  if (refusals.length === 0) return null;
  let error: Error;
  try {
    mapErrors(response, owner, undefined);
    error = new Error(`GitHub refused the project change: ${String(errors[0]?.message ?? 'permission denied').split('\n')[0].slice(0, 200)}`);
  } catch (e) {
    error = e as Error;
  }
  const data = (response as { data?: unknown } | null)?.data;
  const rootAbsent = data === null || data === undefined || (typeof data === 'object' && (data as Record<string, unknown>)[rootField] === null);
  const scopedToRoot = errors.every((e) => e.path === undefined || (Array.isArray(e.path) && e.path.length === 1 && e.path[0] === rootField));
  if (rootAbsent && scopedToRoot) definite.add(error);
  return error;
}

/**
 * Classic and OAuth tokens report their scopes in X-OAuth-Scopes. "project" implies read, so
 * "read:project" alone cannot write. Fine-grained tokens send no header; viewerCanUpdate covers them.
 */
async function requireProjectScope(beforeRead: () => Promise<void>): Promise<void> {
  const scopes = await github.oauthScopes(beforeRead);
  if (scopes !== null && !scopes.split(',').map((scope) => scope.trim()).includes('project')) throw new ProjectScopeError(SCOPE_MESSAGE);
}

/** GitHub reports viewerCanUpdate per project; false means the login cannot write it. Checked before any write. */
function requireWritable(project: ProjectRef): void {
  if (project.viewerCanUpdate !== true) {
    throw new Error(`gh-gate's GitHub login cannot change project ${project.title} (#${project.number}): GitHub reports no write access to it. Use a login with write access to that project, or choose another project.`);
  }
}

/** Maps GraphQL error types to messages that say what to do. */
function mapErrors(response: unknown, owner: string, project: unknown): void {
  const errors = response && typeof response === 'object' && Array.isArray((response as { errors?: unknown }).errors) ? (response as { errors: any[] }).errors : [];
  for (const e of errors) {
    if (e?.type === 'INSUFFICIENT_SCOPES') throw new ProjectScopeError(SCOPE_MESSAGE);
    if (e?.type === 'FORBIDDEN' && /personal access token/i.test(String(e.message ?? ''))) {
      throw new Error(`gh-gate's GitHub token cannot access ${owner}'s projects. A fine-grained token can use organization projects only (organization permission "Projects: Read and write"); user-owned projects need gh's OAuth login or a classic token with the "project" scope.`);
    }
    if (e?.type === 'NOT_FOUND' && project !== undefined) throw new Error(`project ${owner} #${project} not found or not visible to gh-gate's login`);
  }
}

/**
 * Runs the approved read with the human's credential. `loadAllowed` returns the current
 * allowlist predicate; items in repositories it rejects are redacted.
 */
export async function execute(r: GateRequest, guard: () => Promise<void>, loadAllowed: () => Promise<(repo: string) => boolean>): Promise<string> {
  const op = r.operation!;
  if (r.status !== 'approved' || !isDeepStrictEqual(op.original, op.draft) || !isDeepStrictEqual(op.snapshot, snapshot(r.repo, op.draft))) {
    throw new Error('read request changed; submit and approve a new request');
  }
  const fields = projectReadFields(op.draft);
  let allowed = await loadAllowed();
  const result = await github.withCredential(async (api) => runProjectRead(fields, async (query, variables) => {
    await guard();
    const response = await api('graphql', 'POST', { query, variables }, guard);
    mapErrors(response, String(fields.owner), fields.project);
    // The human may have changed the list while GitHub answered.
    allowed = await loadAllowed();
    return response;
    // A rule allows one repository. Reads the human approved, and the switch for all repositories, show every item.
  }, { repo: r.repo, allowed: repo => allowed(repo), ...(r.automaticApproval?.source === 'rule' ? { only: r.repo } : {}) }), guard);
  await guard();
  // Once more for all of them: the list may have changed after an earlier page was taken.
  allowed = await loadAllowed();
  if (Array.isArray(result.items)) result.items = result.items.map((item) => typeof item.repository === 'string' && !allowed(item.repository) ? { redacted: true, type: item.type, isArchived: item.isArchived } : item);
  r.readResult = result;
  r.readResultFiltered = true;
  return `https://github.com/${fields.owner}`;
}

// ---- Writes ---------------------------------------------------------------------------------

const UNCERTAIN = 'project outcome could not be confirmed; inspect GitHub before a new approval (no automatic retry)';
const EDITABLE: Record<string, string> = { TEXT: 'text', NUMBER: 'number', DATE: 'date', SINGLE_SELECT: 'single-select', ITERATION: 'iteration' };
const VALUE_FLAGS = ['text', 'number', 'date', 'single-select', 'iteration'] as const;

type Api = (path: string, method?: string, data?: unknown, beforeDispatch?: () => Promise<void>) => Promise<any>;
export interface ProjectRef { id: string; number: number; title: string; closed: boolean; url: string; viewerCanUpdate: boolean }
export interface OwnerRef { login: string; type: 'User' | 'Organization'; id: string }
export interface ItemRef { id: string; isArchived: boolean }
export type ProjectValue =
  | { kind: 'text'; text: string } | { kind: 'number'; number: number } | { kind: 'date'; date: string }
  | { kind: 'single-select'; optionId: string; name: string }
  | { kind: 'iteration'; iterationId: string; title: string; startDate: string; duration: number }
  | { kind: 'clear' };
interface Field { id: string; name: string; dataType: string; options: { id: string; name: string }[]; iterations: { id: string; title: string; startDate: string; duration: number; completed: boolean }[] }
interface Membership { item: ItemRef; project: ProjectRef & { owner: string }; values: any[] }
interface Content { id: string; type: 'Issue' | 'PullRequest'; number: number; memberships: Membership[] }

/** The request error stays generic; the daemon log names the cause in one line (control and hidden characters escaped). */
function uncertain(cause: unknown): Error {
  const line = String((cause as Error)?.message ?? cause).split('\n')[0]!
    .replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁠-⁯﻿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).slice(0, 300);
  console.error(`project outcome uncertain: ${line}`);
  return new Error(UNCERTAIN, { cause });
}

/** Confirming reads after a sent mutation: four attempts at most, after 0.5, 1 and 2 s. A failed read or an
 * unconfirmed state is retried; a refusal from the guard is not. The mutation itself is never resent. */
const CONFIRM_DELAYS_MS = [500, 1000, 2000];
async function confirmed(check: (guard: () => Promise<void>) => Promise<void>, guard: () => Promise<void>): Promise<void> {
  let guardRefused = false;
  const watched = async () => { try { await guard(); } catch (e) { guardRefused = true; throw e; } };
  for (let attempt = 0; ; attempt++) {
    try { return await check(watched); } catch (e) {
      if (guardRefused || attempt === CONFIRM_DELAYS_MS.length) throw e;
      await new Promise((resolveWait) => setTimeout(resolveWait, CONFIRM_DELAYS_MS[attempt]));
    }
  }
}
/** Page-only display (pickers, option lists) is not bound; operations.revision excludes it the same way. */
function withoutDisplay(snapshot: Record<string, any>): Record<string, any> {
  const { display: _display, ...project } = snapshot.project ?? {};
  return { ...snapshot, project };
}
const refOf = ({ id, number, title, closed, url, viewerCanUpdate }: ProjectRef): ProjectRef => ({ id, number, title, closed, url, viewerCanUpdate });

/** One read document. Errors map to scope and visibility messages before any generic failure. */
async function query(api: Api, guard: () => Promise<void>, document: string, variables: Record<string, unknown>, owner: string, number?: number): Promise<any> {
  await guard();
  return checked(await api('graphql', 'POST', { query: document, variables }, guard), owner, number);
}
function checked(response: any, owner: string, number?: number): any {
  mapErrors(response, owner, number);
  const errors = Array.isArray(response?.errors) ? response.errors : [];
  if (errors.length) throw new Error(`GitHub project read failed: ${String(errors[0]?.message ?? 'unknown error').split('\n')[0].slice(0, 200)}`);
  if (!response?.data || typeof response.data !== 'object') throw new Error('GitHub project read returned no data');
  if (Buffer.byteLength(JSON.stringify(response)) > PROJECT_LIMITS.pageBytesMax) throw new Error('GitHub project response exceeds the size bound');
  return response.data;
}

function ownerOf(value: any, login: string): OwnerRef {
  if (!value || (value.__typename !== 'User' && value.__typename !== 'Organization') || typeof value.login !== 'string' || value.login.toLowerCase() !== login.toLowerCase() || !isNodeId(value.id)) {
    throw new Error(`project owner ${login} not found or not visible to gh-gate's login`);
  }
  return { login: value.login, type: value.__typename, id: value.id };
}

function projectRef(value: any, number?: number): ProjectRef {
  if (!isNodeId(value?.id) || !Number.isSafeInteger(value.number) || (number !== undefined && value.number !== number) || typeof value.title !== 'string'
    || !value.title.trim() || Buffer.byteLength(value.title) > 1024 || /[\x00-\x1f\x7f]/.test(value.title) || typeof value.closed !== 'boolean'
    || typeof value.url !== 'string' || !/^https:\/\/github\.com\/\S+$/.test(value.url) || typeof value.viewerCanUpdate !== 'boolean') throw new Error('invalid GitHub project identity');
  return { id: value.id, number: value.number, title: value.title, closed: value.closed, url: value.url, viewerCanUpdate: value.viewerCanUpdate };
}

/** The project's fields gh-gate can set, as the approval page lists them. */
function settableFields(project: any) {
  return fieldsOf(project).filter((f) => EDITABLE[f.dataType]).map((f) => ({ id: f.id, name: f.name, dataType: f.dataType, options: f.options, iterations: f.iterations }));
}

function fieldsOf(project: any): Field[] {
  const nodes = project.fields?.nodes;
  if (!Array.isArray(nodes) || !Number.isSafeInteger(project.fields.totalCount) || project.fields.totalCount > PROJECT_LIMITS.fieldsMax || nodes.length > PROJECT_LIMITS.fieldsMax) {
    throw new Error('project has too many fields for gate writes');
  }
  // GitHub lists active and upcoming iterations apart from completed ones; the flag lets the approval page group them.
  const iterations = (list: any[] | undefined, completed: boolean) => (list ?? []).map((i: any) => ({ id: String(i.id), title: String(i.title), startDate: String(i.startDate), duration: Number(i.duration), completed }));
  return nodes.filter((n: any) => isNodeId(n?.id)).map((n: any) => ({
    id: n.id, name: String(n.name), dataType: String(n.dataType),
    options: (n.options ?? []).map((o: any) => ({ id: String(o.id), name: String(o.name) })),
    iterations: [...iterations(n.configuration?.iterations, false), ...iterations(n.configuration?.completedIterations, true)],
  }));
}

/** Current value of one field on an item; null when unset. */
function valueOf(nodes: any[], fieldId: string): ProjectValue | null {
  const node = nodes.find((n) => n?.field?.id === fieldId);
  if (!node) return null;
  switch (node.__typename) {
    case 'ProjectV2ItemFieldTextValue': return { kind: 'text', text: String(node.text ?? '') };
    case 'ProjectV2ItemFieldNumberValue': return { kind: 'number', number: Number(node.number) };
    case 'ProjectV2ItemFieldDateValue': return { kind: 'date', date: String(node.date) };
    case 'ProjectV2ItemFieldSingleSelectValue': return { kind: 'single-select', optionId: String(node.optionId), name: String(node.name) };
    case 'ProjectV2ItemFieldIterationValue': return { kind: 'iteration', iterationId: String(node.iterationId), title: String(node.title), startDate: String(node.startDate), duration: Number(node.duration) };
    default: return null;
  }
}

function sameValue(a: ProjectValue, b: ProjectValue | null): boolean {
  if (!b || a.kind !== b.kind) return false;
  const x = a as any, y = b as any;
  switch (a.kind) {
    case 'text': return x.text === y.text;
    case 'number': return x.number === y.number;
    case 'date': return x.date === y.date;
    case 'single-select': return x.optionId === y.optionId;
    case 'iteration': return x.iterationId === y.iterationId;
    default: return true;
  }
}

function valueFor(kind: string, fields: OperationFields, field: Field): ProjectValue {
  if (kind === 'clear') return { kind: 'clear' };
  if (kind === 'text') return { kind: 'text', text: String(fields.text) };
  if (kind === 'number') return { kind: 'number', number: Number(fields.number) };
  if (kind === 'date') return { kind: 'date', date: String(fields.date) };
  if (kind === 'single-select') {
    const name = String(fields['single-select']);
    const matches = field.options.filter((o) => o.name === name);
    if (!matches.length) throw new Error(`option not found: ${name}`);
    if (matches.length > 1) throw new Error(`option name is ambiguous: ${name}`);
    return { kind: 'single-select', optionId: matches[0]!.id, name: matches[0]!.name };
  }
  const title = String(fields.iteration);
  const matches = field.iterations.filter((i) => i.title === title);
  if (!matches.length) throw new Error(`iteration not found: ${title}`);
  if (matches.length > 1) throw new Error(`iteration title is ambiguous: ${title}`);
  const iteration = matches[0]!;
  return { kind: 'iteration', iterationId: iteration.id, title: iteration.title, startDate: iteration.startDate, duration: iteration.duration };
}

function valueInput(value: ProjectValue): Record<string, unknown> {
  switch (value.kind) {
    case 'text': return { text: value.text };
    case 'number': return { number: value.number };
    case 'date': return { date: value.date };
    case 'single-select': return { singleSelectOptionId: value.optionId };
    case 'iteration': return { iterationId: value.iterationId };
    default: throw new Error('clear has no value input');
  }
}

/** Whether preparing this request reads GitHub Projects. Such requests are answered before any read starts. */
export function readsProjects(type: string, fields: OperationFields): boolean {
  const some = (value: unknown) => Array.isArray(value) && value.length > 0;
  if (isProject(type)) return type !== 'project.read';
  if (type === 'issue.create') return some(fields.project);
  if (type === 'issue.edit') return some(fields['add-project']) || some(fields['remove-project']);
  return false;
}

/**
 * The checks of a project preparation that need no project read, run before the agent is answered:
 * owner, the scope header, REST checks of the anchor issue, and duplicate titles in the input. Their
 * outcome does not depend on project state, so the submit response cannot reveal it. Everything else
 * (titles, options, writability, membership) is read later, in the background (itemSnapshot, issueSnapshot).
 */
export async function preflight(type: string, repo: string, target: string, raw: OperationFields, rawBeforeRead: () => Promise<void> = async () => {}): Promise<void> {
  const beforeRead = () => refuseNow(rawBeforeRead);
  if (isProject(type)) {
    const { fields } = validateProjectOperation(type, target, raw);
    const owner = repo.split('/')[0]!;
    if (String(fields.owner).toLowerCase() !== owner.toLowerCase()) throw new Error(`project owner must be the repository owner (${owner}) in this build`);
    await requireProjectScope(beforeRead);
    const number = Number(target);
    await github.withCredential(async (api) => {
      const issue = await refuseNow(() => api(`repos/${repo}/issues/${number}`, 'GET', undefined, beforeRead));
      await refuseNow(async () => identity.issueIdentity(issue, repo, number, issue.pull_request ? 'pr' : 'issue'));
    }, beforeRead);
    return;
  }
  if (type !== 'issue.create' && type !== 'issue.edit') return;
  const addTitles = ((type === 'issue.create' ? raw.project : raw['add-project']) as string[] | undefined) ?? [];
  const removeTitles = (raw['remove-project'] as string[] | undefined) ?? [];
  for (const list of [addTitles, removeTitles]) if (new Set(list).size !== list.length) throw new Error('a project is listed more than once');
  if (addTitles.length || removeTitles.length) await requireProjectScope(beforeRead);
}

/** Two identical reads prove the snapshot is not mid-change. */
async function stable<T>(load: () => Promise<T>): Promise<T> {
  const first = await load(), second = await load();
  if (!isDeepStrictEqual(first, second)) throw new StaleStateError('GitHub project data changed while loading; refresh and review again');
  return second;
}

/**
 * Lists the owner's projects under the credential. A null node is a project this login cannot see:
 * writes refuse (they must not resolve against a partial list), while the picker (`tolerateHidden`)
 * gets the visible projects and the count of hidden ones.
 */
async function listOwnerProjects(api: Api, guard: () => Promise<void>, owner: string, tolerateHidden = false): Promise<{ owner: OwnerRef; projects: ProjectRef[]; hidden: number }> {
  const projects: ProjectRef[] = [];
  let hidden = 0;
  let after: string | null = null;
  for (let page = 0; page < PROJECT_LIMITS.pagesMax; page++) {
    const data = await query(api, guard, PROJECT_QUERIES.list, { owner, after }, owner);
    const ownerRef = ownerOf(data.repositoryOwner, owner);
    const connection = data.repositoryOwner.projectsV2;
    if (!connection || !Array.isArray(connection.nodes) || connection.nodes.length > 100) throw new Error('invalid GitHub project list');
    const nullNodes = connection.nodes.filter((node: unknown) => node === null).length;
    if (nullNodes && !tolerateHidden) throw new Error("some projects are not visible to gh-gate's login");
    hidden += nullNodes;
    for (const node of connection.nodes) if (node !== null) projects.push(projectRef(node));
    if (!connection.pageInfo?.hasNextPage) return { owner: ownerRef, projects, hidden };
    after = connection.pageInfo.endCursor ?? null;
  }
  throw new Error('project list is incomplete: more than 5 pages of projects');
}

/** Issue or PR membership, read under the credential. Only items of projects in the repository's owner matter to callers. */
async function content(api: Api, guard: () => Promise<void>, repo: string, number: number): Promise<Content> {
  const [owner, name] = repo.split('/') as [string, string];
  const data = await query(api, guard, PROJECT_QUERIES.content, { owner, name, number }, owner);
  const repository = data.repository;
  if (!repository || typeof repository.nameWithOwner !== 'string' || repository.nameWithOwner.toLowerCase() !== repo) throw new Error(`repository ${repo} not found or not visible to gh-gate's login`);
  const issue = repository.issueOrPullRequest;
  if (!issue || (issue.__typename !== 'Issue' && issue.__typename !== 'PullRequest') || !isNodeId(issue.id) || issue.number !== number) throw new Error(`issue or pull request #${number} not found in ${repo}`);
  const items = issue.projectItems;
  if (!items || !Array.isArray(items.nodes) || !Number.isSafeInteger(items.totalCount) || items.totalCount > 50 || items.nodes.length > 50) throw new Error('too many project memberships to check (limit 50)');
  const memberships: Membership[] = items.nodes.map((n: any) => {
    if (!isNodeId(n?.id) || typeof n.isArchived !== 'boolean' || !n.project || typeof n.project.owner?.login !== 'string') throw new Error('invalid project membership');
    const values = n.fieldValues;
    if (!values || !Array.isArray(values.nodes) || !Number.isSafeInteger(values.totalCount) || values.totalCount > 50 || values.nodes.length > 50) throw new Error('too many field values on a project item to check (limit 50)');
    return { item: { id: n.id, isArchived: n.isArchived }, project: { ...projectRef(n.project), owner: n.project.owner.login }, values: values.nodes };
  });
  return { id: issue.id, type: issue.__typename, number, memberships };
}

/** One project item by node ID; null when GitHub does not return it (deleted, or not visible to this login). */
async function itemNode(api: Api, guard: () => Promise<void>, owner: string, id: string): Promise<any> {
  await guard();
  const response = await api('graphql', 'POST', { query: PROJECT_QUERIES.item, variables: { id } }, guard);
  // GitHub answers a deleted or unknown node ID with node: null plus a NOT_FOUND error on that path.
  const errors = Array.isArray(response?.errors) ? response.errors : [];
  const missing = (e: any) => e?.type === 'NOT_FOUND' && Array.isArray(e.path) && e.path.length === 1 && e.path[0] === 'node';
  if (response?.data?.node === null && errors.every(missing)) return null;
  const data = checked(response, owner);
  if (data.node?.__typename !== 'ProjectV2Item' || data.node.id !== id) throw new Error('invalid GitHub project item read');
  return data.node;
}

/** Read-only membership for recovery. */
export function memberships(repo: string, number: number, beforeRead: () => Promise<void>): Promise<Content> {
  return github.withCredential((api) => content(api, beforeRead, repo, number), beforeRead);
}

/** Snapshot of a project.item-* request: the anchor issue or PR, its membership, and the edited value. */
export async function itemSnapshot(type: string, repo: string, target: string, raw: OperationFields, rawBeforeRead: () => Promise<void> = async () => {}): Promise<Record<string, any>> {
  const beforeRead = () => refuseNow(rawBeforeRead);
  const { fields } = validateProjectOperation(type, target, raw);
  const owner = repo.split('/')[0]!;
  if (String(fields.owner).toLowerCase() !== owner.toLowerCase()) throw new Error(`project owner must be the repository owner (${owner}) in this build`);
  const number = Number(target), login = String(fields.owner), projectNumber = Number(fields.project);
  await requireProjectScope(beforeRead);
  return projectRead(() => stable(() => github.withCredential(async (api) => {
    const issue = await refuseNow(() => api(`repos/${repo}/issues/${number}`, 'GET', undefined, beforeRead));
    await refuseNow(async () => identity.issueIdentity(issue, repo, number, issue.pull_request ? 'pr' : 'issue'));
    const data = await query(api, beforeRead, PROJECT_QUERIES.owner, { owner: login, number: projectNumber }, login, projectNumber);
    const ownerRef = ownerOf(data.repositoryOwner, login);
    const project = data.repositoryOwner.projectV2;
    if (!project) throw new Error(`project ${login} #${projectNumber} not found or not visible to gh-gate's login`);
    const ref = projectRef(project, projectNumber);
    const settable = () => { try { return settableFields(project); } catch { return []; } };
    try {
      if (ref.closed) throw new Error(`project is closed: ${ref.title}`);
      requireWritable(ref);
      const found = await content(api, beforeRead, repo, number);
      const membership = found.memberships.find((m) => m.project.id === ref.id);
      const snapshot: Record<string, any> = {
        project: { version: 1, owner: ownerRef, project: ref, content: { type: found.type, id: found.id, number, repository: repo }, item: membership ? membership.item : null },
        issue: { id: issue.id, node_id: issue.node_id, number: issue.number, title: issue.title, state: issue.state, html_url: issue.html_url },
      };
      if (type === 'project.item-edit') {
        const field = fieldsOf(project).find((f) => f.name === fields.field);
        if (!field) throw new Error(`field not found: ${String(fields.field)}`);
        if (!EDITABLE[field.dataType]) throw new Error(`field ${field.name} cannot be set (type ${field.dataType})`);
        const flag = EDITABLE[field.dataType]!;
        const given = fields.clear === true ? 'clear' : VALUE_FLAGS.find((key) => fields[key] !== undefined)!;
        if (given !== 'clear' && given !== flag) throw new Error(`field ${field.name} is a ${flag} field; use --${flag}`);
        snapshot.project.field = { id: field.id, name: field.name, dataType: field.dataType };
        snapshot.project.value = valueFor(given, fields, field);
        snapshot.project.current = membership ? valueOf(membership.values, field.id) : null;
      }
      if (type === 'project.item-archive') snapshot.project.undo = fields.undo === true;
      // Page-only choices for the approval UI; withoutProjectDisplay keeps them out of the revision.
      snapshot.project.display = { fields: settableFields(project) };
      return snapshot;
    } catch (e) {
      throw withDisplay(e, { project: { title: ref.title, number: ref.number, url: ref.url, closed: ref.closed }, fields: settable() });
    }
  }, beforeRead)));
}

/**
 * Project associations for issue.create (add) and issue.edit (add and remove). Titles resolve to
 * open projects of the repository owner; removals match the issue's current memberships.
 */
export async function issueSnapshot(type: string, repo: string, target: string, fields: OperationFields, rawBeforeRead: () => Promise<void> = async () => {}): Promise<{ project: Record<string, any> }> {
  const beforeRead = () => refuseNow(rawBeforeRead);
  const owner = repo.split('/')[0]!;
  const addTitles = ((type === 'issue.create' ? fields.project : fields['add-project']) as string[] | undefined) ?? [];
  const removeTitles = (fields['remove-project'] as string[] | undefined) ?? [];
  for (const list of [addTitles, removeTitles]) if (new Set(list).size !== list.length) throw new Error('a project is listed more than once');
  const number = type === 'issue.edit' ? Number(target) : null;
  if (addTitles.length || removeTitles.length) await requireProjectScope(beforeRead);
  return projectRead(() => stable(() => github.withCredential(async (api) => {
    const listed = await listOwnerProjects(api, beforeRead, owner);
    const open = listed.projects.filter((p) => !p.closed);
    const found = number === null ? null : await content(api, beforeRead, repo, number);
    const current = found?.memberships ?? [];
    const add = addTitles.map((title) => {
      const matches = open.filter((p) => p.title === title);
      // A closed project is named as closed: only the human sees this (a prepare error), never the agent.
      if (!matches.length && listed.projects.some((p) => p.closed && p.title === title)) throw new Error(`project is closed: ${title}`);
      if (!matches.length) throw new Error(`project not found: ${title}`);
      if (matches.length > 1) throw new Error(`project title is ambiguous: ${title}; use gh-gate project item-add <number>`);
      requireWritable(matches[0]!);
      return { project: refOf(matches[0]!), member: current.some((m) => m.project.id === matches[0]!.id) };
    });
    const remove = removeTitles.map((title) => {
      const matches = current.filter((m) => m.project.owner.toLowerCase() === owner.toLowerCase() && m.project.title === title);
      if (matches.length > 1) throw new Error(`project title is ambiguous: ${title}`);
      if (matches[0]) requireWritable(matches[0].project);
      return matches[0] ? { title, project: refOf(matches[0].project), item: matches[0].item } : { title, project: null, item: null };
    });
    const project: Record<string, any> = { version: 1, owner: listed.owner, display: { projects: open.map(({ number: n, title, url }) => ({ number: n, title, url })) } };
    if (addTitles.length) project.add = add;
    if (removeTitles.length) project.remove = remove;
    if (found) {
      project.content = { type: found.type, id: found.id, number: found.number, repository: repo };
      project.display.items = current.map((m) => ({ projectTitle: m.project.title, projectNumber: m.project.number, isArchived: m.item.isArchived }));
      // Display-only, like the list above; recovery matches removals by project ID against these.
      project.display.memberships = current.map((m) => ({ project: refOf(m.project), item: { id: m.item.id } }));
    }
    return { project };
  }, beforeRead))) as Promise<{ project: Record<string, any> }>;
}

export interface ProjectMeta { owner: string; projects: { number: number; title: string; url: string }[]; warnings: string[] }
const metaCache = new Map<string, { at: number; value: ProjectMeta }>();

/**
 * Open projects of the repository owner for the approval UI's Projects picker. Cached for five
 * minutes like repoMeta. A missing "project" scope is reported as a warning, not an error.
 */
export async function projectMeta(repo: string): Promise<ProjectMeta> {
  const hit = metaCache.get(repo);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  const owner = repo.split('/')[0]!;
  const noGuard = async () => {};
  let value: ProjectMeta;
  try {
    await requireProjectScope(noGuard);
    const listed = await github.withCredential((api) => listOwnerProjects(api, noGuard, owner, true), noGuard);
    const warnings = listed.hidden ? [`${listed.hidden} ${listed.hidden === 1 ? 'project is' : 'projects are'} not visible to gh-gate's login`] : [];
    value = { owner: listed.owner.login, projects: listed.projects.filter((p) => !p.closed).map(({ number, title, url }) => ({ number, title, url })), warnings };
  } catch (e) {
    if (!(e instanceof ProjectScopeError)) throw e;
    value = { owner, projects: [], warnings: [e.message] };
  }
  metaCache.set(repo, { at: Date.now(), value });
  return value;
}

const unchanged = (p: any): boolean => p.value.kind === 'clear' ? p.current === null : sameValue(p.value, p.current ?? null);

/** Refusals shown before approval: no change, or the item is absent. */
export function prepareErrors(type: string, snapshot: any): string[] {
  const p = snapshot?.project;
  if (!p) return [];
  if (p.error) return [String(p.message)];
  if (isProject(type)) {
    const title = p.project.title;
    if (type === 'project.item-add') return p.item ? [`no change: issue is already in project ${title}`] : [];
    if (!p.item) return [`issue is not in project ${title}; add it first with gh-gate project item-add ${p.project.number}`];
    if (type === 'project.item-edit') return unchanged(p) ? [`no change: ${p.field.name} already has that value`] : [];
    if (type === 'project.item-archive') return p.item.isArchived === !p.undo ? [p.undo ? 'no change: item is not archived' : 'no change: item is already archived'] : [];
    return [];
  }
  const errors: string[] = [];
  for (const entry of p.add ?? []) if (entry.member) errors.push(`no change: issue is already in project ${entry.project.title}`);
  for (const entry of p.remove ?? []) if (!entry.item) errors.push(`no change: issue is not in project ${entry.title}`);
  return errors;
}

/** Recovery view of a project.item-* request against the live state. */
export function recoveryState(type: string, snapshot: any): 'complete' | 'remaining' | 'blocked' {
  const p = snapshot.project;
  if (p.error) return 'blocked';
  if (type === 'project.item-add') return p.item ? 'complete' : 'remaining';
  if (type === 'project.item-delete') return p.item ? 'remaining' : 'complete';
  if (!p.item) return 'blocked';
  if (type === 'project.item-edit') return unchanged(p) ? 'complete' : 'remaining';
  return p.item.isArchived === !p.undo ? 'complete' : 'remaining';
}

/**
 * Executes one approved project.item-* request. Live state must equal the reviewed snapshot.
 * Once a mutation is sent, any error (including a lost response or failed verification) is uncertain.
 */
export async function executeItem(r: GateRequest, beforeWrite: () => Promise<void>, beforeRead: () => Promise<void>): Promise<string> {
  if (r.status !== 'approved') throw new Error('project change requires normal Gate human approval');
  const op = r.operation!;
  const live = await itemSnapshot(r.type, r.repo, op.target, op.draft, beforeRead);
  if (!isDeepStrictEqual(withoutDisplay(live), withoutDisplay(op.snapshot))) throw new Error('project item changed; refresh and review again before approving');
  const p = live.project;
  const number = Number(op.target);
  let sent = false;
  try {
    return await github.withCredential(async (api) => {
      const send = async (document: string, variables: Record<string, unknown>, rootField: string) => {
        const response = await api('graphql', 'POST', { query: document, variables }, async () => { await beforeWrite(); sent = true; });
        const refusal = mutationRefusal(response, String(live.project.owner.login), rootField);
        if (refusal) throw refusal;
        if (!response || typeof response !== 'object' || (Array.isArray(response.errors) && response.errors.length) || !response.data || typeof response.data !== 'object') {
          throw new Error('GitHub returned an error or no data for the project mutation');
        }
        return response.data;
      };
      if (r.type === 'project.item-add') {
        const d = await send(PROJECT_MUTATIONS.add, { projectId: p.project.id, contentId: p.content.id }, 'addProjectV2ItemById');
        const item = d.addProjectV2ItemById?.item;
        if (!isNodeId(item?.id) || item.project?.id !== p.project.id || item.content?.id !== p.content.id) throw new Error('add response does not match the reviewed project and issue');
        await confirmed(async (guard) => {
          const seen = await itemNode(api, guard, live.project.owner.login, item.id);
          if (seen?.project?.id !== p.project.id || seen?.content?.id !== p.content.id) throw new Error('item is not in the project after add');
        }, beforeRead);
      } else if (r.type === 'project.item-edit') {
        const { field, value } = p;
        const clear = value.kind === 'clear';
        const d = clear
          ? await send(PROJECT_MUTATIONS.clear, { projectId: p.project.id, itemId: p.item.id, fieldId: field.id }, 'clearProjectV2ItemFieldValue')
          : await send(PROJECT_MUTATIONS.update, { projectId: p.project.id, itemId: p.item.id, fieldId: field.id, value: valueInput(value) }, 'updateProjectV2ItemFieldValue');
        const payload = d.clearProjectV2ItemFieldValue ?? d.updateProjectV2ItemFieldValue;
        if (payload?.projectV2Item?.id !== p.item.id) throw new Error('mutation response does not match the reviewed item');
        await confirmed(async (guard) => {
          const after = await content(api, guard, r.repo, number);
          const member = after.memberships.find((m) => m.item.id === p.item.id);
          const actual = member ? valueOf(member.values, field.id) : null;
          if (clear ? actual !== null : !sameValue(value, actual)) throw new Error('field value does not match the reviewed value after the change');
        }, beforeRead);
      } else if (r.type === 'project.item-archive') {
        const undo = p.undo === true;
        const d = undo
          ? await send(PROJECT_MUTATIONS.unarchive, { projectId: p.project.id, itemId: p.item.id }, 'unarchiveProjectV2Item')
          : await send(PROJECT_MUTATIONS.archive, { projectId: p.project.id, itemId: p.item.id }, 'archiveProjectV2Item');
        const payload = d.archiveProjectV2Item ?? d.unarchiveProjectV2Item;
        if (payload?.item?.id !== p.item.id || payload.item.isArchived !== !undo) throw new Error('mutation response does not match the reviewed item');
        await confirmed(async (guard) => {
          const after = await content(api, guard, r.repo, number);
          if (after.memberships.find((m) => m.item.id === p.item.id)?.item.isArchived !== !undo) throw new Error('archive state does not match after the change');
        }, beforeRead);
      } else if (r.type === 'project.item-delete') {
        const d = await send(PROJECT_MUTATIONS.delete, { projectId: p.project.id, itemId: p.item.id }, 'deleteProjectV2Item');
        if (d.deleteProjectV2Item?.deletedItemId !== p.item.id) throw new Error('mutation response does not match the reviewed item');
        await confirmed(async (guard) => {
          if (await itemNode(api, guard, live.project.owner.login, p.item.id)) throw new Error('item is still in the project after delete');
        }, beforeRead);
      } else {
        throw new Error(`unsupported project operation: ${r.type}`);
      }
      return p.project.url;
    }, beforeRead);
  } catch (e) {
    if (sent && !definite.has(e as object)) throw uncertain(e);
    throw e;
  }
}

/** Adds the issue or PR to one project. Used by the issue.create and issue.edit steps. */
export async function addMembership(repo: string, number: number, contentId: string, project: ProjectRef, beforeWrite: () => Promise<void>): Promise<void> {
  if (!isNodeId(contentId)) throw new Error('invalid issue identity for project association');
  requireWritable(project);
  await requireProjectScope(beforeWrite);
  let sent = false;
  try {
    await github.withCredential(async (api) => {
      const response = await api('graphql', 'POST', { query: PROJECT_MUTATIONS.add, variables: { projectId: project.id, contentId } }, async () => { await beforeWrite(); sent = true; });
      const refusal = mutationRefusal(response, repo.split('/')[0]!, 'addProjectV2ItemById');
      if (refusal) throw refusal;
      const item = response?.data?.addProjectV2ItemById?.item;
      if (response?.errors?.length || !isNodeId(item?.id) || item.project?.id !== project.id || item.content?.id !== contentId) throw new Error('add response does not match the requested project and issue');
      await confirmed(async (guard) => {
        const seen = await itemNode(api, guard, repo.split('/')[0]!, item.id);
        if (seen?.project?.id !== project.id || seen?.content?.id !== contentId) throw new Error('item is not in the project after add');
      }, beforeWrite);
    }, beforeWrite);
  } catch (e) {
    if (sent && !definite.has(e as object)) throw uncertain(e);
    throw e;
  }
}

/** Removes the issue's item from one project. Used by the issue.edit step. */
export async function removeMembership(repo: string, number: number, project: ProjectRef, item: ItemRef, beforeWrite: () => Promise<void>): Promise<void> {
  requireWritable(project);
  await requireProjectScope(beforeWrite);
  let sent = false;
  try {
    await github.withCredential(async (api) => {
      const response = await api('graphql', 'POST', { query: PROJECT_MUTATIONS.delete, variables: { projectId: project.id, itemId: item.id } }, async () => { await beforeWrite(); sent = true; });
      const refusal = mutationRefusal(response, repo.split('/')[0]!, 'deleteProjectV2Item');
      if (refusal) throw refusal;
      if (response?.errors?.length || response?.data?.deleteProjectV2Item?.deletedItemId !== item.id) throw new Error('delete response does not match the requested item');
      await confirmed(async (guard) => {
        if (await itemNode(api, guard, repo.split('/')[0]!, item.id)) throw new Error('item is still in the project after delete');
      }, beforeWrite);
    }, beforeWrite);
  } catch (e) {
    if (sent && !definite.has(e as object)) throw uncertain(e);
    throw e;
  }
}
