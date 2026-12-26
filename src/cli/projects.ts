// gh-gate project commands: argument handling only. main.ts performs repository resolution,
// submission and output. Projects are addressed by number (or title for issue create/edit),
// and items by issue or pull request URL. Node IDs are rejected with a name-based hint.
import { projectUrl, validOwner, validateProjectOperation } from '../shared/projects.ts';
import type { OperationFields } from '../shared/operations.ts';

export class ProjectUsageError extends Error {}

export const PROJECT_SUBCOMMANDS: Record<string, string> = {
  'item-add': 'project.item-add', 'item-edit': 'project.item-edit', 'item-archive': 'project.item-archive', 'item-delete': 'project.item-delete',
  list: 'project.read', view: 'project.read', 'field-list': 'project.read', 'item-list': 'project.read',
};

const ID_FLAGS: Record<string, string> = {
  id: 'use --url to name the issue or pull request',
  'project-id': 'use the project number with gh-gate project <command> <number>',
  'field-id': 'use --field with the field name',
  'single-select-option-id': 'use --single-select with the option name',
  'iteration-id': 'use --iteration with the iteration title',
};

export const PROJECT_HELP = `gh-gate project: GitHub Projects (v2) for issues and pull requests in one owner's projects.

Every change needs human approval. Items are named by --url (issue or pull request URL);
projects by number, fields, options and iterations by name. Node IDs are not accepted.
The project owner must be the repository owner. Reads try your own GitHub access first and
ask for approval only when it is denied. -R/--repo is accepted everywhere; item commands must
name the --url repository (case-insensitive) and reads are checked against -R or the origin remote.

USAGE
  gh-gate project item-add <number> --url <url> [--owner login]
  gh-gate project item-edit <number> --url <url> --field <name> (--text s | --number n | --date YYYY-MM-DD | --single-select name | --iteration title | --clear) [--owner login]
  gh-gate project item-archive <number> --url <url> [--undo] [--owner login]
  gh-gate project item-delete <number> --url <url> [--owner login]
  gh-gate project list [--owner login] [-R owner/repo] [--linked] [--closed] [--limit n]
  gh-gate project view <number> [--owner login] [-R owner/repo]
  gh-gate project field-list <number> [--owner login] [-R owner/repo]
  gh-gate project item-list <number> [--owner login] [-R owner/repo] [--limit n]
  gh-gate project item-list --url <url>     Memberships and field values of the issue or PR

Create an issue in projects with: gh-gate issue create ... --project <title> (repeatable)
Change an issue's projects with: gh-gate issue edit <n> --add-project <title> --remove-project <title>
Pull requests: gh-gate pr create refuses --project; add the PR after creation with item-add.
--linked lists only the projects linked to the -R repository (default: the owner's projects).
Not supported: draft issues, creating or editing projects, fields, options, iterations or views.
`;

const ITEM_FLAGS = ['help', 'json', 'dry-run', 'no-wait'];

/** Flag specs for parsing and completion. `command` is the operation type or project.read. */
export function projectFlagSpecs(command: string): { long: string; short?: string; kind: 'string' | 'bool' | 'list' }[] {
  const bools = (...names: string[]) => names.map((long) => ({ long, kind: 'bool' as const }));
  if (command === 'project.read') return [{ long: 'owner', kind: 'string' }, { long: 'repo', short: 'R', kind: 'string' }, { long: 'url', kind: 'string' }, { long: 'limit', kind: 'string' }, ...bools('closed', 'linked', 'help', 'json', 'dry-run', 'no-wait')];
  const base = [{ long: 'owner', kind: 'string' as const }, { long: 'url', kind: 'string' as const }, { long: 'repo', short: 'R', kind: 'string' as const }, ...bools(...ITEM_FLAGS)];
  if (command === 'project.item-edit') return [...base, { long: 'field', kind: 'string' }, { long: 'text', kind: 'string' }, { long: 'number', kind: 'string' }, { long: 'date', kind: 'string' }, { long: 'single-select', kind: 'string' }, { long: 'iteration', kind: 'string' }, ...bools('clear')];
  if (command === 'project.item-archive') return [...base, ...bools('undo')];
  return base;
}

export interface ProjectPlan {
  type: string;
  /** Repository named by --url (lowercase owner/repo) for item operations; undefined for reads. */
  urlRepo?: string;
  target: string;
  fields: OperationFields;
  /** Project number argument, when given positionally. */
  projectNumber?: string;
}

/**
 * Builds the normalized request for one project subcommand. Throws ProjectUsageError for
 * argument problems. Parsing of the raw argv happens in the caller.
 */
export function projectPlan(sub: string, flags: Record<string, string | string[] | boolean>, positional: string[], anchorRepo: string): ProjectPlan {
  const type = Object.hasOwn(PROJECT_SUBCOMMANDS, sub) ? PROJECT_SUBCOMMANDS[sub] : undefined;
  if (!type) throw new ProjectUsageError(`unknown project command: ${sub}`);
  for (const [name, hint] of Object.entries(ID_FLAGS)) if (flags[name] !== undefined) throw new ProjectUsageError(`--${name} is not accepted; ${hint}`);
  if (type === 'project.read') return readPlan(sub, flags, positional, anchorRepo);
  if (positional.length !== 1) throw new ProjectUsageError(`gh-gate project ${sub} needs the project number; see gh-gate project --help`);
  if (typeof flags.url !== 'string') throw new ProjectUsageError('--url with the issue or pull request URL is required');
  const url = projectUrl(flags.url);
  if (typeof flags.owner === 'string' && flags.owner.toLowerCase() !== url.owner.toLowerCase()) throw new ProjectUsageError(`--owner must be the URL owner ${url.owner}`);
  const owner = typeof flags.owner === 'string' ? flags.owner : url.owner;
  if (!/^[1-9]\d{0,9}$/.test(positional[0]!)) throw new ProjectUsageError('project number must be a positive integer');
  const value: Record<string, unknown> = { owner, project: Number(positional[0]) };
  if (type === 'project.item-edit') {
    for (const key of ['field', 'text', 'number', 'date', 'single-select', 'iteration', 'clear']) if (flags[key] !== undefined) value[key] = flags[key];
  } else if (type === 'project.item-archive') {
    value.undo = flags.undo === true;
  }
  const valid = validateProjectOperation(type, url.target, value);
  return { type, urlRepo: url.repo, target: valid.target, fields: valid.fields, projectNumber: positional[0] };
}

/** Reads default --owner to the owner of the anchor repository (-R, or the --url repository). */
function readPlan(sub: string, flags: Record<string, string | string[] | boolean>, positional: string[], anchorRepo: string): ProjectPlan {
  const value: Record<string, unknown> = { kind: sub, owner: anchorRepo.split('/')[0] };
  let urlRepo: string | undefined;
  if (typeof flags.url === 'string') {
    if (sub !== 'item-list') throw new ProjectUsageError('--url is only used with gh-gate project item-list');
    if (positional.length) throw new ProjectUsageError('use either a project number or --url with item-list, not both');
    const url = projectUrl(flags.url);
    urlRepo = url.repo;
    value.owner = url.owner;
    value.item = `${url.kind === 'Issue' ? 'issue' : 'pr'}:${url.target}`;
  }
  if (positional.length > 1) throw new ProjectUsageError(`gh-gate project ${sub} takes at most one project number`);
  if (positional.length) value.project = Number(positional[0]);
  if (typeof flags.owner === 'string') value.owner = validOwner(flags.owner);
  if (flags.limit !== undefined) value.limit = Number(flags.limit);
  if (flags.closed === true) value.closed = true;
  if (flags.linked === true) {
    if (sub !== 'list') throw new ProjectUsageError('--linked is only used with gh-gate project list');
    value.linked = true;
  }
  if (sub === 'list' && positional.length) throw new ProjectUsageError('project list takes no project number');
  const valid = validateProjectOperation('project.read', '', value);
  return { type: 'project.read', ...(urlRepo ? { urlRepo } : {}), target: valid.target, fields: valid.fields };
}
