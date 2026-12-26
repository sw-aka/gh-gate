import { hasDeceptiveCharacters, hasHiddenInText } from './hidden-text.ts';
import type { OperationFields, OperationSpec } from './operations.ts';

// Repository creation. The request repo is the destination owner/name, which does not
// exist yet. Owner and name are draft fields, so the gate keeps request.repo equal to them.

export const REPO_CREATE_VISIBILITIES = ['public', 'private', 'internal'] as const;
export type RepoCreateVisibility = typeof REPO_CREATE_VISIBILITIES[number];

export const REPO_CREATE_OPERATIONS: Record<string, OperationSpec> = {
  'repo.create': { title: 'Create repository', group: 'Code', target: 'none', fields: [
    { key: 'owner', label: 'Owner', kind: 'text', required: true, hint: 'Your account or an organization. The CLI leaves it out to use the approving account.' },
    { key: 'name', label: 'Repository name', kind: 'text', required: true, hint: 'Up to 100 letters, digits, ".", "-" and "_". Other characters become "-".' },
    { key: 'description', label: 'Description', kind: 'text' },
    { key: 'homepage', label: 'Homepage URL', kind: 'text' },
    { key: 'visibility', label: 'Visibility', kind: 'choice', choices: [...REPO_CREATE_VISIBILITIES], required: true },
    { key: 'add-readme', label: 'Add a README file', kind: 'boolean' },
    { key: 'gitignore', label: '.gitignore template', kind: 'text' },
    { key: 'license', label: 'License', kind: 'text' },
    { key: 'disable-issues', label: 'Disable issues', kind: 'boolean' },
    { key: 'disable-wiki', label: 'Disable wiki', kind: 'boolean' },
    { key: 'template', label: 'Template repository (owner/repo)', kind: 'text' },
    { key: 'include-all-branches', label: 'Include all branches from the template', kind: 'boolean' },
  ] },
};
export const isRepoCreate = (type: string): boolean => type === 'repo.create';

export const REPO_NAME_MAX = 100;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GITIGNORE_RE = /^[A-Za-z0-9][A-Za-z0-9_.+ -]{0,99}$/;
const LICENSE_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const TEMPLATE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

/** GitHub replaces each run of characters other than letters, digits, ".", "-" and "_" with "-". */
export function normalizeRepoName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** Problems with an already normalized name, or null when GitHub accepts it as is. */
export function repoNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !name) return 'repository name is required';
  if (name.length > REPO_NAME_MAX) return `repository name is longer than ${REPO_NAME_MAX} characters`;
  if (name === '.' || name === '..') return 'repository name cannot be "." or ".."';
  if (/\.git$/i.test(name)) return 'repository name cannot end with .git (GitHub removes the suffix, so the created name would differ)';
  if (!NAME_RE.test(name)) return `repository name may only contain letters, digits, ".", "-" and "_" (GitHub would create it as ${normalizeRepoName(name)})`;
  return null;
}

export function isRepoOwner(value: unknown): value is string {
  return typeof value === 'string' && OWNER_RE.test(value);
}

export function repoCreateDestination(fields: OperationFields): string {
  return `${fields.owner}/${fields.name}`;
}

/** Field rules beyond the generic catalog checks. Catalog membership (gitignore, license) is checked by the daemon. */
export function validateRepoCreate(type: string, fields: OperationFields): void {
  if (!isRepoCreate(type)) return;
  if (!isRepoOwner(fields.owner)) throw new Error('owner must be a GitHub user or organization login');
  const problem = repoNameProblem(fields.name);
  if (problem) throw new Error(problem);
  if (fields.description !== undefined && CONTROL_RE.test(String(fields.description))) throw new Error('description cannot contain control characters or line breaks');
  if (fields.description !== undefined && hasDeceptiveCharacters(String(fields.description))) throw new Error('description cannot contain bidirectional controls, zero-width or other invisible characters');
  if (fields.description !== undefined && String(fields.description).length > 350) throw new Error('description is longer than 350 characters');
  if (fields.homepage !== undefined && fields.homepage !== '') {
    const raw = String(fields.homepage);
    let url: URL | null = null;
    try { url = new URL(raw); } catch { /* invalid */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || raw.length > 255 || CONTROL_RE.test(raw) || url.username || url.password) throw new Error('homepage must be an http or https URL');
    if (hasHiddenInText(raw)) throw new Error('homepage cannot contain bidirectional controls, zero-width or other invisible characters');
  }
  if (fields.gitignore !== undefined && !GITIGNORE_RE.test(String(fields.gitignore))) throw new Error('invalid .gitignore template name');
  if (fields.license !== undefined && !LICENSE_RE.test(String(fields.license))) throw new Error('invalid license key');
  if (fields.template !== undefined) {
    if (!TEMPLATE_RE.test(String(fields.template))) throw new Error('template must be owner/repository');
    const conflicts = ['add-readme', 'gitignore', 'license', 'homepage', 'disable-issues', 'disable-wiki'].filter((k) => fields[k] !== undefined && fields[k] !== false);
    if (conflicts.length) throw new Error(`a template repository cannot be combined with ${conflicts.map((k) => `--${k}`).join(', ')}`);
    if (fields.visibility === 'internal') throw new Error('repositories created from a template can be public or private only');
  } else if (fields['include-all-branches'] !== undefined) throw new Error('--include-all-branches requires --template');
}

/** Exactly what the daemon writes after approval; shared so the UI and docs agree. */
export function repoCreateRequestBody(fields: OperationFields, organization: boolean): { path: string; body: Record<string, unknown> } {
  if (fields.template !== undefined) {
    return { path: `repos/${fields.template}/generate`, body: {
      owner: fields.owner, name: fields.name, description: fields.description ?? '',
      include_all_branches: fields['include-all-branches'] === true, private: fields.visibility === 'private',
    } };
  }
  const body: Record<string, unknown> = {
    name: fields.name, description: fields.description ?? '',
    ...(fields.homepage ? { homepage: fields.homepage } : {}),
    ...(organization ? { visibility: fields.visibility } : { private: fields.visibility === 'private' }),
    has_issues: fields['disable-issues'] !== true, has_wiki: fields['disable-wiki'] !== true,
    auto_init: fields['add-readme'] === true,
    ...(fields.gitignore !== undefined ? { gitignore_template: fields.gitignore } : {}),
    ...(fields.license !== undefined ? { license_template: fields.license } : {}),
  };
  return { path: organization ? `orgs/${fields.owner}/repos` : 'user/repos', body };
}
