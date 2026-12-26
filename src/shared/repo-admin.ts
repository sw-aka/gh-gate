import type { OperationFields, OperationSpec, FieldSpec } from './operations.ts';
import { isRepoOwner, repoNameProblem } from './repo-create.ts';
const id: FieldSpec = { key: 'id', label: 'Resource ID', kind: 'number', required: true, refreshOnChange: true };
export const REPO_ADMIN_OPERATIONS: Record<string, OperationSpec> = {
  'repo.rename': { title: 'Rename repository', group: 'Code', target: 'none', destructive: true, fields: [
    { key: 'new-name', label: 'New repository name', kind: 'text', required: true, refreshOnChange: true, hint: 'Name only; the owner stays the same. Local Git remotes are not updated.' },
  ] },
  'repo.archive': { title: 'Archive repository', group: 'Code', target: 'none', destructive: true, fields: [] },
  'repo.unarchive': { title: 'Unarchive repository', group: 'Code', target: 'none', fields: [] },
  'repo.delete': { title: 'Delete repository permanently', group: 'Code', target: 'none', destructive: true, fields: [{ key: 'confirm', label: 'Type the full owner/repository name to confirm', kind: 'text', hint: 'Only a name typed on the approval page counts; a value sent with the request is ignored.' }] },
  'repo.autolink.create': { title: 'Create repository autolink', group: 'Code', target: 'none', fields: [
    { key: 'key-prefix', label: 'Reference prefix', kind: 'text', required: true },
    { key: 'url-template', label: 'Destination URL template', kind: 'text', required: true, hint: 'HTTP(S) URL containing <num>. Only the first <num> is replaced.' },
    { key: 'numeric', label: 'Match digits only', kind: 'boolean', hint: 'Off matches letters, digits and hyphens. On matches digits only.' },
  ] },
  'repo.autolink.delete': { title: 'Delete repository autolink', group: 'Code', target: 'none', destructive: true, fields: [id] },
  'repo.deploy-key.add': { title: 'Add repository deploy key', group: 'Code', target: 'none', destructive: true, fields: [
    { key: 'key', label: 'SSH public key', kind: 'markdown', required: true, hint: 'Public key only. Never submit a private key.' },
    { key: 'title', label: 'Deploy key title', kind: 'text' },
    { key: 'allow-write', label: 'Grant repository write access', kind: 'boolean', hint: 'Off grants read access. On grants Git write access outside this approval gate to whoever holds the matching private key.' },
  ] },
  'repo.deploy-key.delete': { title: 'Delete repository deploy key', group: 'Code', target: 'none', destructive: true, fields: [id] },
};
export const isRepoAdmin = (type: string) => Object.hasOwn(REPO_ADMIN_OPERATIONS, type);
/**
 * The repository deletion confirmation is the human's: it is typed on the approval page.
 * A value submitted with the request (older CLIs filled it with the repository name) is
 * accepted and dropped, so it never reaches the draft that approval checks.
 */
export function withoutSubmittedConfirmation(type: string, fields: OperationFields): OperationFields {
  if (type !== 'repo.delete' || !fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.hasOwn(fields, 'confirm')) return fields;
  const { confirm: _ignored, ...rest } = fields;
  return rest;
}
/**
 * Fields only the human sets on the approval page. They stay in the operation spec, which draws the
 * page, and are left out of the command catalog agents read (gh-gate capabilities).
 */
export const isHumanOnlyField = (type: string, key: string) => type === 'repo.delete' && key === 'confirm';
export function validateRepoAdmin(type: string, fields: OperationFields): void {
  if (!isRepoAdmin(type)) return;
  if (type === 'repo.rename') {
    const problem = repoNameProblem(fields['new-name']);
    if (problem) throw new Error(problem);
  }
  if (type === 'repo.autolink.create') {
    if (typeof fields['key-prefix'] !== 'string' || !fields['key-prefix'].trim() || /\s|\p{Cc}/u.test(fields['key-prefix'])) throw new Error('autolink prefix must be nonempty text without whitespace');
    const template = fields['url-template'];
    if (typeof template !== 'string' || !template.includes('<num>') || /\s|\p{Cc}/u.test(template)) throw new Error('autolink URL must contain <num> and no whitespace');
    let url: URL; try { url = new URL(template.replaceAll('<num>', '123')); } catch { throw new Error('invalid autolink URL'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('autolink URL must use HTTP(S) without credentials');
  }
  if (type === 'repo.deploy-key.add') {
    const key = fields.key;
    if (typeof key !== 'string' || !/^(ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh.com|sk-ecdsa-sha2-nistp256@openssh.com) [A-Za-z0-9+/]+={0,2}(?: [^\r\n\x00-\x1f\x7f]*)?$/.test(key) || key.length > 16384) throw new Error('provide a single OpenSSH public key line; private keys and authorized_keys options are not accepted');
  }
}

/** Rename never transfers ownership or silently normalizes the requested name. */
export function repoRenameDestination(repo: string, fields: OperationFields): string {
  validateRepoAdmin('repo.rename', fields);
  const parts = repo.split('/');
  if (parts.length !== 2 || !isRepoOwner(parts[0]) || repoNameProblem(parts[1])) throw new Error('invalid source repository');
  return `${parts[0]}/${fields['new-name']}`;
}
