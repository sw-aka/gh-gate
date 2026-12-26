import type { OperationFields, OperationSpec } from './operations.ts';
import { REPO_RE } from './validate.ts';

const selectors = [
  { key: 'name', label: 'Variable name', kind: 'text', required: true, refreshOnChange: true, hint: 'Letters, digits and underscores; cannot start with a digit or GITHUB_. Names are case-insensitive.' },
  { key: 'env', label: 'Environment (omit for repository scope)', kind: 'text', refreshOnChange: true, hint: 'An existing environment in this repository. This request never creates an environment.' },
] as const;
export const VARIABLE_OPERATIONS: Record<string, OperationSpec> = {
  'variable.set': { title: 'Set Actions variable', group: 'Code', target: 'none', fields: [...selectors, { key: 'body', label: 'Variable value (not a secret)', kind: 'markdown', required: true, allowEmpty: true, hint: 'Stored as plaintext by GitHub and this approval request. Maximum 48 KiB of UTF-8.' }] },
  'variable.delete': { title: 'Delete Actions variable', group: 'Code', target: 'none', destructive: true, fields: [...selectors] },
};
export const isVariable = (type: string) => Object.hasOwn(VARIABLE_OPERATIONS, type);
export function validateVariable(type: string, fields: OperationFields): void {
  if (!isVariable(type)) return;
  if (typeof fields.name !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]{0,255}$/.test(fields.name) || /^GITHUB_/i.test(fields.name)) throw new Error('invalid Actions variable name');
  if (fields.env !== undefined && (typeof fields.env !== 'string' || !fields.env.trim() || fields.env !== fields.env.trim() || fields.env.length > 255 || /[\x00-\x1f\x7f]/.test(fields.env) || fields.env === '.' || fields.env === '..')) throw new Error('invalid environment name');
  if (type === 'variable.set' && (typeof fields.body !== 'string' || fields.body.includes('\0') || new TextEncoder().encode(fields.body).length > 48 * 1024)) throw new Error('variable value must be UTF-8 text of at most 48 KiB');
}
export function variableCollection(repo: string, env?: string): string {
  if (!REPO_RE.test(repo)) throw new Error('invalid variable repository');
  return `repos/${repo}/${env === undefined ? 'actions' : `environments/${encodeURIComponent(env)}`}/variables`;
}
