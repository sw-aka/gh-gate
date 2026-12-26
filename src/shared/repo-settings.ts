import type { FieldSpec, OperationFields } from './operations.ts';

/** Explicit gh flags to REST fields. Never forward arbitrary keys to GitHub. */
export const REPO_BOOLEAN_SETTINGS: Record<string, [string, string]> = {
  'allow-forking': ['allow_forking', 'Allow forking (organization repositories)'],
  'allow-update-branch': ['allow_update_branch', 'Offer pull request branch updates'],
  'delete-branch-on-merge': ['delete_branch_on_merge', 'Delete merged pull request head branches'],
  'enable-auto-merge': ['allow_auto_merge', 'Allow pull request auto-merge'],
  'enable-discussions': ['has_discussions', 'Enable discussions'],
  'enable-issues': ['has_issues', 'Enable issues'],
  'enable-merge-commit': ['allow_merge_commit', 'Allow merge commits'],
  'enable-projects': ['has_projects', 'Enable repository projects'],
  'enable-rebase-merge': ['allow_rebase_merge', 'Allow rebase merges'],
  'enable-squash-merge': ['allow_squash_merge', 'Allow squash merges'],
  'enable-wiki': ['has_wiki', 'Enable wiki'],
  template: ['is_template', 'Allow creating repositories from this template'],
};
export const REPO_SECURITY_SETTINGS: Record<string, [string, string]> = {
  'enable-advanced-security': ['advanced_security', 'Enable GitHub Advanced Security (may require a paid license)'],
  'enable-secret-scanning': ['secret_scanning', 'Enable secret scanning'],
  'enable-secret-scanning-push-protection': ['secret_scanning_push_protection', 'Block pushes containing detected secrets'],
};
export const SQUASH_SETTINGS: Record<string, [string, string]> = {
  default: ['COMMIT_OR_PR_TITLE', 'COMMIT_MESSAGES'],
  'pr-title': ['PR_TITLE', 'BLANK'],
  'pr-title-commits': ['PR_TITLE', 'COMMIT_MESSAGES'],
  'pr-title-description': ['PR_TITLE', 'PR_BODY'],
};
export const REPO_SETTING_FIELDS: FieldSpec[] = [
  { key: 'homepage', label: 'Homepage URL', kind: 'text', allowEmpty: true, refreshOnChange: true, hint: 'HTTP or HTTPS URL; an empty value clears it.' },
  ...Object.entries({ ...REPO_BOOLEAN_SETTINGS, ...REPO_SECURITY_SETTINGS }).map(([key, [, label]]): FieldSpec => ({ key, label, kind: 'boolean', refreshOnChange: true })),
  { key: 'squash-merge-commit-message', label: 'Default squash merge message', kind: 'choice', choices: Object.keys(SQUASH_SETTINGS), refreshOnChange: true, hint: 'default: commit title/message for one commit; otherwise PR title/commits. pr-title: PR title only. pr-title-commits: PR title/commits. pr-title-description: PR title/description. Requires enable-squash-merge=true.' },
  { key: 'visibility', label: 'Repository visibility', kind: 'choice', choices: ['public', 'private', 'internal'], refreshOnChange: true, hint: 'Public exposes repository contents and Actions history. Visibility changes may lose stars/watchers, detach forks and disable push rulesets. Internal requires an eligible enterprise organization.' },
  { key: 'accept-visibility-change-consequences', label: 'I understand the consequences of this visibility change', kind: 'boolean', hint: 'The human ticks this on the approval page. A value sent with the request is ignored.' },
];
export const REPO_SETTING_KEYS = REPO_SETTING_FIELDS.map(f => f.key).filter(k => k !== 'accept-visibility-change-consequences');

export function validateRepoSettings(fields: OperationFields): void {
  if (fields.homepage !== undefined) {
    const value = fields.homepage;
    if (typeof value !== 'string' || /\s|\p{Cc}/u.test(value)) throw new Error('homepage must be an HTTP(S) URL without whitespace, or empty to clear');
    if (value) {
      let u: URL; try { u = new URL(value); } catch { throw new Error('invalid homepage URL'); }
      if (!['https:', 'http:'].includes(u.protocol) || !u.hostname || u.username || u.password) throw new Error('homepage must be an HTTP(S) URL without credentials');
    }
  }
  for (const key of [...Object.keys(REPO_BOOLEAN_SETTINGS), ...Object.keys(REPO_SECURITY_SETTINGS), 'accept-visibility-change-consequences']) {
    if (fields[key] !== undefined && typeof fields[key] !== 'boolean') throw new Error(`${key} must be true or false`);
  }
  if (fields.visibility !== undefined && !['public', 'private', 'internal'].includes(String(fields.visibility))) throw new Error('invalid repository visibility');
  if (fields['accept-visibility-change-consequences'] !== undefined && fields.visibility === undefined) throw new Error('visibility acknowledgement requires --visibility');
  if (fields['squash-merge-commit-message'] !== undefined && (!Object.hasOwn(SQUASH_SETTINGS, String(fields['squash-merge-commit-message'])) || fields['enable-squash-merge'] !== true)) throw new Error('squash-merge-commit-message requires --enable-squash-merge=true and a supported message choice');
}

/** null means unavailable, never a fabricated false value. Bound only to requested settings. */
export function readRepoSetting(info: any, key: string): string | boolean | null {
  if (key === 'homepage') return info.homepage === null ? '' : typeof info.homepage === 'string' ? info.homepage : null;
  if (key === 'visibility') return ['public', 'private', 'internal'].includes(info.visibility) ? info.visibility : null;
  if (key === 'squash-merge-commit-message') {
    const title = info.squash_merge_commit_title, message = info.squash_merge_commit_message;
    if (typeof title !== 'string' || typeof message !== 'string') return null;
    return Object.entries(SQUASH_SETTINGS).find(([, pair]) => pair[0] === title && pair[1] === message)?.[0] ?? `Custom: ${title} / ${message}`;
  }
  if (Object.hasOwn(REPO_BOOLEAN_SETTINGS, key)) return typeof info[REPO_BOOLEAN_SETTINGS[key][0]] === 'boolean' ? info[REPO_BOOLEAN_SETTINGS[key][0]] : null;
  if (Object.hasOwn(REPO_SECURITY_SETTINGS, key)) {
    const status = info.security_and_analysis?.[REPO_SECURITY_SETTINGS[key][0]]?.status;
    return status === 'enabled' ? true : status === 'disabled' ? false : null;
  }
  throw new Error('unsupported repository setting');
}
export function repoSettingsSnapshot(info: any, fields: OperationFields): Record<string, string | boolean | null> {
  return Object.fromEntries(REPO_SETTING_KEYS.filter(k => fields[k] !== undefined).map(k => [k, readRepoSetting(info, k)]));
}
export function repoSettingsPayload(changes: Record<string, string | boolean>): Record<string, unknown> {
  const data: Record<string, unknown> = {}, security: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'homepage' || key === 'visibility') data[key] = value;
    else if (key === 'squash-merge-commit-message') [data.squash_merge_commit_title, data.squash_merge_commit_message] = SQUASH_SETTINGS[String(value)];
    else if (Object.hasOwn(REPO_BOOLEAN_SETTINGS, key)) data[REPO_BOOLEAN_SETTINGS[key][0]] = value;
    else if (Object.hasOwn(REPO_SECURITY_SETTINGS, key)) security[REPO_SECURITY_SETTINGS[key][0]] = { status: value ? 'enabled' : 'disabled' };
    else throw new Error('unsupported repository setting');
  }
  if (Object.keys(security).length) data.security_and_analysis = security;
  return data;
}
