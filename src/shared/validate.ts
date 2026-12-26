import { hasHiddenInName, markedName } from './hidden-text.ts';
import type { PrFields } from './types.ts';

// Owner: GitHub logins start alphanumeric. Name: may start with '.' (e.g. .github) but is never '.' or '..'.
export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
export const SHA_RE = /^[0-9a-f]{40}$/;

const NOT_ALLOWED = " is not allowed: it is not in the human's allowed-repos list. Ask the human to add it.";
/** The refusal for a repository outside allowed-repos. Repeats only a plain owner/name, never other text. */
export function repositoryNotAllowed(repo: string): string {
  return `${repo.length <= 200 && REPO_RE.test(repo) ? repo : 'This repository'}${NOT_ALLOWED}`;
}
export const isRepositoryNotAllowed = (message: string): boolean => message === repositoryNotAllowed(message.slice(0, -NOT_ALLOWED.length));

/** A fork head selects a different repository in the same GitHub network. */
export function validatePrHeadRepo(repo: string, value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || !REPO_RE.test(value) || value.toLowerCase() === repo.toLowerCase()) {
    throw new Error('head repository must be a different owner/name');
  }
  return value.toLowerCase();
}
const LOGIN_RE = /^@?[A-Za-z0-9_.\/-]+$/; // users and org/team slugs, plus @me

/** Agent-controlled names (file paths) in plain-text messages: hidden characters become visible <U+XXXX> markers. */
export const revealHiddenText = markedName;

// Many keyboards put this character after an emoji. The page marks it.
const EMOJI_STYLE_RE = /(?<=\p{Extended_Pictographic})\uFE0F/gu;
/**
 * Branch names that are safe to pass to git as a ref and on a command line.
 * Stricter than git check-ref-format: also rules out leading '-' (option injection) and characters nobody can see,
 * except the one that gives an emoji its color.
 */
export function isSafeBranch(name: string): boolean {
  if (!name || name.length > 255) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name === '@') return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name) || hasHiddenInName(name.replace(EMOJI_STYLE_RE, ''))) return false;
  return name.split('/').every((part) => part.length > 0 && !part.startsWith('.'));
}

function strList(v: unknown, what: string, re?: RegExp): string[] {
  if (!Array.isArray(v)) throw new Error(`${what} must be a list`);
  if (v.length > 50) throw new Error(`too many ${what}`);
  return v.map((x) => {
    if (typeof x !== 'string' || !x.trim() || x.length > 200) throw new Error(`invalid ${what} entry`);
    const name = x.trim();
    if (name.startsWith('-') || (re && !re.test(name))) throw new Error(`invalid ${what} entry: ${x}`);
    return name;
  });
}

/**
 * For a new pull request and for a saved draft. Not part of validateFields, which also reads plans that an
 * older version saved: one with such a title must stay repairable.
 */
export function plainPrText(fields: PrFields): PrFields {
  if (/[\x00-\x1f\x7f]/.test(fields.title)) throw new Error('title must be one line without control characters');
  if (fields.body.includes('\0')) throw new Error('body must not contain a NUL character');
  return fields;
}

const PR_FIELDS = new Set(['title', 'body', 'base', 'draft', 'reviewers', 'assignees', 'labels', 'milestone', 'projects', 'maintainer-can-modify']);
/** Validate PR fields coming from the agent or the UI. Throws with a readable message. */
export function validateFields(f: any, opts: { allowEmptyBase: boolean }): PrFields {
  if (!f || typeof f !== 'object') throw new Error('fields missing');
  for (const key of Object.keys(f)) if (!PR_FIELDS.has(key)) throw new Error(`unsupported field: ${JSON.stringify(key.slice(0, 60))}`);
  if (typeof f.title !== 'string' || !f.title.trim()) throw new Error('title is required');
  if (f.title.length > 1024) throw new Error('title too long');
  if (typeof f.body !== 'string') throw new Error('body must be a string');
  if (f.body.length > 65536) throw new Error('body too long (GitHub limit is 65536)');
  if (typeof f.base !== 'string') throw new Error('base must be a string');
  if (f.draft !== undefined && typeof f.draft !== 'boolean') throw new Error('draft must be true or false');
  if (f['maintainer-can-modify'] !== undefined && typeof f['maintainer-can-modify'] !== 'boolean') throw new Error('maintainer-can-modify must be a boolean');
  if (!(opts.allowEmptyBase && f.base === '') && !isSafeBranch(f.base)) throw new Error(`invalid base branch: ${f.base}`);
  if (f.milestone !== null && (typeof f.milestone !== 'string' || f.milestone.trim().startsWith('-') || f.milestone.length > 200)) {
    throw new Error('invalid milestone');
  }
  return {
    title: f.title,
    body: f.body,
    base: f.base,
    draft: f.draft === true,
    reviewers: strList(f.reviewers, 'reviewers', LOGIN_RE),
    assignees: strList(f.assignees, 'assignees', LOGIN_RE),
    // gh parses --label/--project values as CSV, so commas and quotes would split or break them.
    labels: strList(f.labels, 'labels', /^[^,"]+$/),
    milestone: f.milestone && f.milestone.trim() ? f.milestone.trim() : null,
    projects: strList(f.projects, 'projects', /^[^,"]+$/),
    ...(f['maintainer-can-modify'] !== undefined ? { 'maintainer-can-modify': f['maintainer-can-modify'] } : {}),
  };
}
