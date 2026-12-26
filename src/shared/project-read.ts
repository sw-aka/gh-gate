import type { OperationFields } from './operations.ts';
import { PROJECT_LIMITS, PROJECT_QUERIES } from './projects.ts';

// The fixed project.read run, shared by the agent's direct attempt (CLI, own credential) and
// the daemon (human's credential). The caller supplies the GraphQL transport; validation,
// pagination, redaction and result shape are identical on both sides.

/** GraphQL errors that mean "not visible to this login": the only ones that allow a gated fallback. */
const ACCESS_ERROR_TYPES = new Set(['FORBIDDEN', 'NOT_FOUND', 'INSUFFICIENT_SCOPES']);
const NODE_ID = /^[A-Za-z0-9_=-]{1,200}$/;

/** Every GraphQL error is an access failure (FORBIDDEN, NOT_FOUND, INSUFFICIENT_SCOPES). */
export class ProjectAccessError extends Error {}

export type ProjectGraphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;
export interface ProjectReadOptions {
  /** Anchor repository (lowercase owner/name); required for item-list with --url. */
  repo?: string;
  /** Reads under the rule of one repository: items of other repositories, and draft items of none, are redacted. */
  only?: string;
  /** Gated reads only: items whose repository this returns false for are redacted. */
  allowed?: (repo: string) => boolean;
  /**
   * The agent's direct attempt (its own token). GitHub answers "not visible" with null data
   * rather than an error, so a null owner, a null project or a null list node throws
   * ProjectAccessError (the gated fallback), and messages name the agent's token.
   */
  agent?: boolean;
  /** Clock for grouping iterations into current, upcoming and completed (tests pin it). */
  now?: Date;
}
/** `hidden` counts projects or items GitHub returned as null (this login cannot see them). Agent reads throw instead, so it is 0 there. */
export type ProjectReadResult = Record<string, unknown> & { kind: string; owner: string };

type Obj = Record<string, any>;
const isObj = (value: unknown): value is Obj => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const nodeId = (value: unknown): string => {
  if (typeof value !== 'string' || !NODE_ID.test(value)) throw new Error('GitHub returned an invalid project identifier');
  return value;
};

const githubUrl = (value: unknown): string => {
  if (typeof value === 'string') {
    try { if (new URL(value).origin === 'https://github.com') return value; } catch { /* rejected below */ }
  }
  throw new Error('GitHub returned an invalid project URL');
};

/**
 * Checks a GraphQL response and returns its data. Any `errors` entry rejects the response.
 * When every entry is an access type the error is a ProjectAccessError (the only fallback case).
 */
export function projectGraphqlData(response: unknown): Obj {
  if (!isObj(response)) throw new Error('project GraphQL response is not an object');
  const errors = response.errors;
  if (errors !== undefined && errors !== null) {
    if (!Array.isArray(errors)) throw new Error('project GraphQL response has invalid errors');
    if (errors.length) {
      const types = errors.map((e) => (isObj(e) && typeof e.type === 'string' ? e.type : null));
      if (types.every((t) => t !== null && ACCESS_ERROR_TYPES.has(t))) throw new ProjectAccessError('project is not visible to this login');
      throw new Error('GitHub GraphQL returned an error for this project read');
    }
  }
  if (!isObj(response.data)) throw new Error('project GraphQL response has no data');
  return response.data;
}

function projectRef(node: unknown): Obj {
  if (!isObj(node) || !Number.isSafeInteger(node.number) || typeof node.title !== 'string' || typeof node.closed !== 'boolean') {
    throw new Error('GitHub returned an invalid project');
  }
  return { number: node.number, title: node.title, closed: node.closed, url: githubUrl(node.url) };
}

/** Names the token that could not see the project: the agent's own token on the direct attempt, gh-gate's login otherwise. */
const whose = (read: ProjectReadOptions): string => (read.agent ? "the agent's token" : "gh-gate's login");
/** GitHub's "not visible" answer (null data). On the agent's direct attempt it is an access failure (gated fallback). */
const notVisible = (what: string, read: ProjectReadOptions): Error => (read.agent
  ? new ProjectAccessError(`${what} not found or not visible to ${whose(read)}`)
  : new Error(`${what} not found or not visible to ${whose(read)}`));

function ownerNode(node: unknown, login: string, read: ProjectReadOptions): Obj {
  if (node === null || node === undefined) throw notVisible(`project owner ${login}`, read);
  if (!isObj(node) || (node.__typename !== 'User' && node.__typename !== 'Organization') || typeof node.login !== 'string') {
    throw new Error(`project owner ${login} not found or not visible to ${whose(read)}`);
  }
  if (node.login.toLowerCase() !== login.toLowerCase()) throw new Error('GitHub returned a different project owner');
  nodeId(node.id);
  return node;
}

/** The iteration's phase on `today` (YYYY-MM-DD, UTC): it runs from startDate for `duration` days. */
export function iterationPhase(startDate: unknown, duration: unknown, today: string): 'current' | 'upcoming' | 'completed' | null {
  if (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !Number.isSafeInteger(duration) || Number(duration) < 0) return null;
  const start = Date.parse(`${startDate}T00:00:00Z`);
  if (Number.isNaN(start)) return null;
  const endTime = start + Number(duration) * 86_400_000;
  if (!Number.isFinite(endTime) || Math.abs(endTime) > 8.64e15) return null; // past the Date range
  const end = new Date(endTime).toISOString().slice(0, 10);
  return today < startDate ? 'upcoming' : today < end ? 'current' : 'completed';
}

/**
 * GitHub's `iterations` holds both the running and the future iterations, so they are grouped by date: an
 * iteration is current from its start date until start + duration, upcoming before it, completed after it.
 * GitHub's `completedIterations` are always completed. Dates are compared as UTC calendar days.
 */
function fieldRef(node: unknown, now: Date): Obj | null {
  if (!isObj(node) || typeof node.name !== 'string' || typeof node.dataType !== 'string') return null;
  const field: Obj = { name: node.name, dataType: node.dataType };
  if (Array.isArray(node.options)) field.options = node.options.map((o: Obj) => ({ name: o.name, color: o.color }));
  if (isObj(node.configuration)) {
    const iteration = (i: Obj) => ({ title: i.title, startDate: i.startDate, duration: i.duration });
    const list = (value: unknown): Obj[] => Array.isArray(value) ? value.filter(isObj) : [];
    const today = now.toISOString().slice(0, 10);
    const groups: Record<'current' | 'upcoming' | 'completed', Obj[]> = { current: [], upcoming: [], completed: [] };
    for (const i of list(node.configuration.iterations)) groups[iterationPhase(i.startDate, i.duration, today) ?? 'current'].push(iteration(i));
    groups.completed.push(...list(node.configuration.completedIterations).map(iteration));
    field.iterations = groups;
  }
  return field;
}

function fieldValue(node: unknown): Obj | null {
  if (!isObj(node) || !isObj(node.field) || typeof node.field.name !== 'string') return null;
  const field = node.field.name;
  switch (node.__typename) {
    case 'ProjectV2ItemFieldTextValue': return { field, type: 'text', value: node.text };
    case 'ProjectV2ItemFieldNumberValue': return { field, type: 'number', value: node.number };
    case 'ProjectV2ItemFieldDateValue': return { field, type: 'date', value: node.date };
    case 'ProjectV2ItemFieldSingleSelectValue': return { field, type: 'single-select', value: node.name };
    case 'ProjectV2ItemFieldIterationValue': return { field, type: 'iteration', value: node.title, startDate: node.startDate, duration: node.duration };
    default: return null;
  }
}

function itemValues(conn: unknown): Obj[] {
  if (!isObj(conn) || !Array.isArray(conn.nodes)) throw new Error('GitHub returned invalid field values');
  return conn.nodes.map(fieldValue).filter((v): v is Obj => v !== null);
}

function listItem(node: unknown, read: ProjectReadOptions): Obj {
  if (!isObj(node) || typeof node.isArchived !== 'boolean') throw new Error('GitHub returned an invalid project item');
  const content = isObj(node.content) ? node.content : null;
  if (!content) return { isArchived: node.isArchived, type: 'Unavailable', fields: [] };
  if (content.__typename === 'DraftIssue' && read.only !== undefined) return { redacted: true, type: 'DraftIssue', isArchived: node.isArchived };
  if (content.__typename === 'DraftIssue') return { isArchived: node.isArchived, type: 'DraftIssue', title: content.title ?? null, fields: itemValues(node.fieldValues) };
  const type = content.__typename === 'PullRequest' ? 'PullRequest' : 'Issue';
  const repository = typeof content.repository?.nameWithOwner === 'string' ? content.repository.nameWithOwner.toLowerCase() : '';
  if ((read.allowed && !read.allowed(repository)) || (read.only !== undefined && repository !== read.only.toLowerCase())) return { redacted: true, type, isArchived: node.isArchived };
  return { isArchived: node.isArchived, type, number: content.number, title: content.title, url: githubUrl(content.url), repository, fields: itemValues(node.fieldValues) };
}

/** The anchor repository's projects (`--linked`). A repository this login cannot see is null: a fallback for the agent, a refusal for the human. */
function linkedProjects(data: Obj, repo: string, read: ProjectReadOptions): Obj {
  const node = data.repository;
  if (node === null || node === undefined) throw notVisible(`repository ${repo}`, read);
  if (!isObj(node) || typeof node.nameWithOwner !== 'string' || node.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw new Error('GitHub returned a different repository');
  return node.projectsV2;
}

/** Runs one fixed project read. Throws ProjectAccessError only for access-type GraphQL errors. */
export async function runProjectRead(fields: OperationFields, gql: ProjectGraphql, read: ProjectReadOptions = {}): Promise<ProjectReadResult> {
  const owner = String(fields.owner);
  const kind = String(fields.kind);
  const limit = Number(fields.limit ?? PROJECT_LIMITS.limitDefault);
  const query = async (text: string, variables: Record<string, unknown>): Promise<Obj> => {
    const response = await gql(text, variables);
    if (Buffer.byteLength(JSON.stringify(response) ?? '') > PROJECT_LIMITS.pageBytesMax) throw new Error('project GraphQL page exceeds 1 MiB');
    return projectGraphqlData(response);
  };
  const projectOf = async (number: number): Promise<{ project: Obj; node: Obj }> => {
    const data = await query(PROJECT_QUERIES.owner, { owner, number });
    const node = ownerNode(data.repositoryOwner, owner, read).projectV2;
    if (!isObj(node)) throw notVisible(`project ${owner} #${number}`, read);
    nodeId(node.id);
    return { project: projectRef(node), node };
  };
  const cursor = (conn: Obj): string | null => {
    if (!conn.pageInfo?.hasNextPage) return null;
    if (typeof conn.pageInfo.endCursor !== 'string') throw new Error('GitHub returned an invalid page cursor');
    return conn.pageInfo.endCursor;
  };

  if (kind === 'list') {
    // --linked: the projects linked to the anchor repository (same owner), instead of every project the owner has.
    const linked = fields.linked === true;
    if (linked && !read.repo) throw new Error('project list --linked needs the repository (-R owner/repo)');
    if (linked && read.repo!.split('/')[0]!.toLowerCase() !== owner.toLowerCase()) throw new Error('--linked lists the projects of the repository owner; --owner must match it');
    const projects: Obj[] = [];
    let after: string | null = null, pages = 0, more = false, hidden = 0;
    do {
      const [repoOwner, repoName] = (read.repo ?? '').split('/');
      const data = linked ? await query(PROJECT_QUERIES.linked, { owner: repoOwner, name: repoName, after }) : await query(PROJECT_QUERIES.list, { owner, after });
      const conn = linked ? linkedProjects(data, read.repo!, read) : ownerNode(data.repositoryOwner, owner, read).projectsV2;
      if (conn === null && read.agent) throw notVisible(`project list for ${owner}`, read);
      if (!isObj(conn) || !Array.isArray(conn.nodes)) throw new Error('GitHub returned an invalid project list');
      for (const node of conn.nodes) {
        // A null node is a project this login cannot see: skipped for the human, a fallback for the agent.
        if (node === null) {
          if (read.agent) throw notVisible('a project in this list', read);
          hidden++;
          continue;
        }
        if (fields.closed === true || node?.closed !== true) projects.push(projectRef(node));
      }
      pages++;
      after = cursor(conn);
      if (after !== null && pages >= PROJECT_LIMITS.pagesMax) { more = true; after = null; }
    } while (after !== null);
    return { kind, owner, projects: projects.slice(0, limit), truncated: more || projects.length > limit, hidden };
  }

  if (kind === 'item-list' && fields.item !== undefined) {
    // --url form: the issue or pull request's memberships in this owner's projects.
    if (!read.repo) throw new Error('item-list with --url needs the item repository');
    const [kindTag, number] = String(fields.item).split(':');
    const [repoOwner, name] = read.repo.split('/');
    const data = await query(PROJECT_QUERIES.content, { owner: repoOwner, name, number: Number(number) });
    const repository = data.repository;
    if (!isObj(repository) || !isObj(repository.issueOrPullRequest)) throw new Error(`${kindTag === 'issue' ? 'issue' : 'pull request'} ${number} not found in ${read.repo}`);
    const conn = repository.issueOrPullRequest.projectItems;
    if (!isObj(conn) || !Array.isArray(conn.nodes) || Number(conn.totalCount) > PROJECT_LIMITS.projectItemsMax) throw new Error(`item is in more than ${PROJECT_LIMITS.projectItemsMax} projects`);
    const memberships: Obj[] = [];
    let hidden = 0;
    for (const node of conn.nodes) {
      // A null membership or a null project is a project this login cannot see: a fallback for the agent, hidden for the human.
      if (node === null || node === undefined || (isObj(node) && node.project === null)) {
        if (read.agent) throw notVisible('a project of this item', read);
        hidden++;
        continue;
      }
      if (!isObj(node.project?.owner) || String(node.project.owner.login).toLowerCase() !== owner.toLowerCase()) continue;
      memberships.push({ project: projectRef(node.project), isArchived: node.isArchived === true, fields: itemValues(node.fieldValues) });
    }
    return { kind, owner, item: fields.item, memberships, truncated: false, hidden };
  }

  const number = Number(fields.project);
  if (kind === 'view') return { kind, owner, project: (await projectOf(number)).project };

  if (kind === 'field-list') {
    const { project, node } = await projectOf(number);
    if (!isObj(node.fields) || !Array.isArray(node.fields.nodes) || Number(node.fields.totalCount) > PROJECT_LIMITS.fieldsMax) throw new Error(`project has more than ${PROJECT_LIMITS.fieldsMax} fields`);
    return { kind, owner, project, fields: node.fields.nodes.map((n: unknown) => fieldRef(n, read.now ?? new Date())).filter((f: Obj | null): f is Obj => f !== null) };
  }

  if (kind === 'item-list') {
    const { project, node } = await projectOf(number);
    const items: Obj[] = [];
    let after: string | null = null, pages = 0, more = false, hidden = 0;
    do {
      const data = await query(PROJECT_QUERIES.items, { id: nodeId(node.id), after });
      const conn = isObj(data.node) ? data.node.items : null;
      if (!isObj(conn) || !Array.isArray(conn.nodes)) throw new Error('GitHub returned an invalid item list');
      for (const n of conn.nodes) {
        // A null item is an item this login cannot see: a fallback for the agent, hidden for the human.
        if (n === null) {
          if (read.agent) throw notVisible('an item in this project', read);
          hidden++;
          continue;
        }
        items.push(listItem(n, read));
      }
      pages++;
      after = items.length > limit ? null : cursor(conn);
      if (after !== null && pages >= PROJECT_LIMITS.pagesMax) { more = true; after = null; }
    } while (after !== null);
    return { kind, owner, project, items: items.slice(0, limit), truncated: more || items.length > limit, hidden };
  }

  throw new Error(`unsupported project read: ${kind}`);
}
