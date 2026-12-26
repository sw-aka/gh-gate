// Deliberately not an OperationSpec: secret input must never enter OperationFields.
import { REPO_RE } from './validate.ts';

export const SECRET_MAX_BYTES = 48 * 1024;
export type SecretApp = 'actions' | 'codespaces' | 'dependabot';
export interface SecretIntent { repo: string; name: string; app: SecretApp; env?: string }

/** Strict metadata-only boundary. Unknown keys (including body/value) are rejected. */
export function secretIntent(input: unknown): Readonly<SecretIntent> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid secret selectors');
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some(key => !['repo', 'name', 'app', 'env'].includes(key))) throw new Error('unsupported secret selector');
  const { repo, name, env } = raw, app = raw.app ?? 'actions';
  if (typeof repo !== 'string' || repo.length > 200 || !REPO_RE.test(repo)) throw new Error('invalid secret repository');
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]{0,255}$/.test(name) || /^GITHUB_/i.test(name)) throw new Error('invalid secret name');
  if (app !== 'actions' && app !== 'codespaces' && app !== 'dependabot') throw new Error('unsupported secret consumer');
  if (env !== undefined && (app !== 'actions' || typeof env !== 'string' || !env.trim() || env !== env.trim() || env.length > 255 || /[\x00-\x1f\x7f]/.test(env) || env === '.' || env === '..')) throw new Error('invalid Actions environment selector');
  return Object.freeze({ repo, name, app, ...(env === undefined ? {} : { env }) });
}

export function secretCollection(intent: Readonly<SecretIntent>): string {
  return `repos/${intent.repo}/${intent.env === undefined ? intent.app : `environments/${encodeURIComponent(intent.env)}`}/secrets`;
}
