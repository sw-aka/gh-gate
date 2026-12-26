import { OPERATIONS, type FieldSpec } from './operations.ts';
import { PENDING_REVIEW_COMMENT_LIMITS } from './pending-review-comments.ts';
import { nativeCommandCatalog } from './native-commands.ts';
import { SECRET_SET_ENABLED, SECRET_INPUT_TYPE } from './secret-input.ts';
import { SECRET_MAX_BYTES } from './secret-set.ts';
import { isHumanOnlyField } from './repo-admin.ts';

// Catalog documentation only; never an OperationSpec or generic request fields.
const protectedSecretInput = {
  transport: 'unix-socket', path: '/secret-input', contentType: SECRET_INPUT_TYPE,
  maxValueBytes: SECRET_MAX_BYTES, encoding: 'utf-8',
  selectors: ['repo', 'name', 'app', 'env'], editable: ['repo', 'name', 'app', 'env', 'value'],
  genericSubmission: false,
  description: 'Exact UTF-8 stdin or --body, including empty values and trailing newlines. Selectors and value are independently human-editable. Individual approval creates or irreversibly replaces one secret; no old-value readback, rollback or automatic replay. Repository resolution uses caller permissions; evidence, encryption and the approved write use daemon credentials.',
};

interface CatalogField extends FieldSpec { nullable?: boolean }
interface CatalogOperation {
  type: string;
  command: string[];
  usage: string;
  title: string;
  group: string;
  target: 'none' | 'number' | 'name';
  destructive: boolean;
  input: 'operation-fields' | 'pr-fields' | 'git-bundle' | 'asset-files' | 'stack-plan-file' | 'protected-binary';
  fields: CatalogField[];
  protectedInput?: typeof protectedSecretInput;
}
const special = {
  'issue.transfer': { command: ['issue', 'transfer'], usage: 'gh-gate issue transfer <number|url> <destination-repo> [-R owner/repo] [flags]', input: 'operation-fields' },
  ...Object.fromEntries(['run.cancel', 'run.delete', 'run.rerun', 'workflow.enable', 'workflow.disable', 'workflow.run', 'cache.delete'].map(type => [type, { command: type.split('.'), usage: `gh-gate ${type.replace('.', ' ')} ${type === 'run.rerun' ? '<run-id>... | --runs <id,id,...>' : type.startsWith('run.') ? '<run-id>' : type.startsWith('workflow.') ? '<workflow-id|filename|name>' : '[<cache-id|key> | --all]'} [flags]`, input: 'operation-fields' as const }])),
  'repo.read': { command: ['api'], usage: 'gh-gate api repos/owner/repository[/resource] [--paginate] [flags]', input: 'operation-fields' },
  'repo.fetch': { command: ['fetch'], usage: 'gh-gate fetch [<remote>] [<branch>|refs/heads/<b>|refs/tags/<t>...] [--tags|--no-tags] [--prune] [flags]', input: 'operation-fields' },
  'project.read': { command: ['project', 'list'], usage: 'gh-gate project list|view|field-list|item-list [--owner login] [-R owner/repo] [--linked] [flags]', input: 'operation-fields' },
  'project.item-add': { command: ['project', 'item-add'], usage: 'gh-gate project item-add <project-number> --url <issue-or-pr-url> [--owner login] [flags]', input: 'operation-fields' },
  'project.item-edit': { command: ['project', 'item-edit'], usage: 'gh-gate project item-edit <project-number> --url <url> --field <name> (--text|--number|--date|--single-select|--iteration|--clear) [--owner login]', input: 'operation-fields' },
  'project.item-archive': { command: ['project', 'item-archive'], usage: 'gh-gate project item-archive <project-number> --url <url> [--undo] [--owner login]', input: 'operation-fields' },
  'project.item-delete': { command: ['project', 'item-delete'], usage: 'gh-gate project item-delete <project-number> --url <url> [--owner login]', input: 'operation-fields' },
  'secret.delete': { command: ['secret', 'delete'], usage: 'gh-gate secret delete <name> [-a actions|codespaces|dependabot] [-e environment] [-R owner/repo]', input: 'operation-fields' },
  'variable.set': { command: ['variable', 'set'], usage: 'gh-gate variable set <name> [-b value | --body-file file|-] [-e environment] [-R owner/repo]', input: 'operation-fields' },
  'variable.delete': { command: ['variable', 'delete'], usage: 'gh-gate variable delete <name> [-e environment] [-R owner/repo]', input: 'operation-fields' },
  'repo.fork': { command: ['repo', 'fork'], usage: 'gh-gate repo fork [source] [--org owner] [--fork-name name] [--default-branch-only] [flags]', input: 'operation-fields' },
  'repo.sync': { command: ['repo', 'sync'], usage: 'gh-gate repo sync [destination] [-s owner/repo] [-b branch] [--force] [flags]', input: 'operation-fields' },
  'repo.rename': { command: ['repo', 'rename'], usage: 'gh-gate repo rename <new-name> [-R owner/repo] [--yes] [flags]', input: 'operation-fields' },
  'repo.archive': { command: ['repo', 'archive'], usage: 'gh-gate repo archive [owner/repo] [--yes] [flags]', input: 'operation-fields' },
  'repo.unarchive': { command: ['repo', 'unarchive'], usage: 'gh-gate repo unarchive [owner/repo] [--yes] [flags]', input: 'operation-fields' },
  'repo.delete': { command: ['repo', 'delete'], usage: 'gh-gate repo delete [owner/repo] [--yes] [flags]', input: 'operation-fields' },
  'repo.autolink.create': { command: ['repo', 'autolink', 'create'], usage: 'gh-gate repo autolink create <keyPrefix> <urlTemplate> [--numeric] [flags]', input: 'operation-fields' },
  'repo.autolink.delete': { command: ['repo', 'autolink', 'delete'], usage: 'gh-gate repo autolink delete <id> [--yes] [flags]', input: 'operation-fields' },
  'repo.deploy-key.add': { command: ['repo', 'deploy-key', 'add'], usage: 'gh-gate repo deploy-key add <public-key-file> [--title title] [--allow-write] [flags]', input: 'operation-fields' },
  'repo.deploy-key.delete': { command: ['repo', 'deploy-key', 'delete'], usage: 'gh-gate repo deploy-key delete <id> [flags]', input: 'operation-fields' },
  'repo.edit': { command: ['repo', 'edit'], usage: 'gh-gate repo edit [owner/repo] [-d|--description <text>] [--add-topic <t,...>] [--remove-topic <t,...>] [--default-branch <name>] [flags]', input: 'operation-fields' },
  'repo.create': { command: ['repo', 'create'], usage: 'gh-gate repo create <name|owner/name> --public|--private|--internal [flags]', input: 'operation-fields' },
  'git.push': { command: ['push'], usage: 'gh-gate push [branch] [-u|--set-upstream] [flags]', input: 'git-bundle' },
  'tag.push': { command: ['tag', 'push'], usage: 'gh-gate tag push <tag> [flags]', input: 'git-bundle' },
  'release.upload': { command: ['release', 'upload'], usage: 'gh-gate release upload <tag> <file[#label]>... [--clobber] [flags]', input: 'asset-files' },
  'stack.create': { command: ['stack', 'create'], usage: 'gh-gate stack create --file plan.json [flags]', input: 'stack-plan-file' },
  'stack.sync': { command: ['stack', 'sync'], usage: 'gh-gate stack sync --file plan.json [flags]', input: 'stack-plan-file' },
} as const;

/** Installed syntax only: no environment, repository, daemon or credential reads. */
export function capabilityCatalog() {
  const operations: CatalogOperation[] = Object.entries(OPERATIONS).map(([type, spec]) => {
    const override = special[type as keyof typeof special];
    const command = override ? [...override.command] : type.split('.');
    return { type, command: ['gh-gate', ...command], usage: override?.usage ?? `gh-gate ${command.join(' ')}${spec.target === 'none' ? '' : ' <target>'} [flags]`,
      title: spec.title, group: spec.group, target: spec.target, destructive: spec.destructive === true,
      // A field only the human fills in on the approval page is not something an agent can send.
      input: override?.input ?? 'operation-fields', fields: structuredClone(spec.fields.filter((field) => !isHumanOnlyField(type, field.key))) };
  });
  operations.push({ type: 'pr.create', command: ['gh-gate', 'pr', 'create'], usage: 'gh-gate pr create --title <title> --body-file <file> [--head branch|owner:branch] [--head-repo owner/name] [--no-maintainer-edit] [flags]',
    title: 'Create pull request', group: 'Pull requests', target: 'none', destructive: false, input: 'pr-fields', fields: [
      { key: 'title', label: 'Title', kind: 'text', required: true }, { key: 'body', label: 'Body', kind: 'markdown', required: true, allowEmpty: true },
      { key: 'base', label: 'Base branch', kind: 'text', required: true }, { key: 'draft', label: 'Draft pull request', kind: 'boolean' },
      { key: 'maintainer-can-modify', label: 'Allow maintainers to edit', kind: 'boolean', hint: 'For user-owned fork heads, defaults to true. Use --no-maintainer-edit to request false.' },
      { key: 'reviewers', label: 'Reviewers', kind: 'list' }, { key: 'assignees', label: 'Assignees', kind: 'list' },
      { key: 'labels', label: 'Labels', kind: 'list' }, { key: 'milestone', label: 'Milestone', kind: 'text', nullable: true },
      { key: 'projects', label: 'Project associations', kind: 'list', hint: 'Must be empty. Add this pull request to a project after creation with gh-gate project item-add.' },
    ] });
  if (SECRET_SET_ENABLED) operations.push({
    type: 'secret.set', command: ['gh-gate', 'secret', 'set'],
    usage: 'gh-gate secret set NAME [-b|--body VALUE] [-a|--app actions|codespaces|dependabot] [-e|--env EXISTING_ENVIRONMENT] [-R|--repo OWNER/REPO] [--dry-run] [--no-wait] [--json]',
    title: 'Create or replace one repository secret', group: 'Actions', target: 'name', destructive: true,
    input: 'protected-binary', fields: [], protectedInput: structuredClone(protectedSecretInput),
  });
  operations.sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : 0);
  return {
    version: 1, product: 'gh-gate', scope: 'installed-command-catalog', repositoryPermissions: 'not-checked',
    approval: { githubWritesRequireHumanApproval: true, submissionCreatesPendingRequest: true, uncertainWritesAutomaticallyRetried: false },
    fieldSemantics: 'Fields describe normalized request data. Protected-binary input has no generic fields; its selectors and separate value bytes use only the protected transport. CLI aliases and local file inputs are documented by each command --help. PR creation can derive required fields from --fill and repository defaults.',
    operations,
    nativeCommands: nativeCommandCatalog(),
    helpers: [
      { command: ['gh-gate', 'completion'], effect: 'local-shell-script', usage: 'gh-gate completion [-s|--shell bash|zsh]', note: 'Prints a static local syntax completion script (default bash; positional bash|zsh also accepted); never installs it or reads repositories, daemon state or credentials.' },
      { command: ['gh-gate', 'version'], effect: 'local-version', usage: 'gh-gate --version | gh-gate version', note: 'Prints the installed gh-gate package version locally; no daemon, repository or credential access.' },
      { command: ['gh-gate', 'capabilities'], effect: 'local-catalog', usage: 'gh-gate capabilities [--json] [--daemon]', note: '--daemon compares the running daemon catalog over its local socket; it does not check GitHub permissions.' },
      { command: ['gh-gate', 'approvals'], effect: 'read-only', usage: 'gh-gate approvals --repo owner/repository [--json]', note: 'Reads current operations and push grants for one allowed repository from the daemon; cannot change rules. Advisory only, with no GitHub or credential access.' },
      { command: ['gh-gate', 'approvals', 'request'], effect: 'request-rule-change', usage: 'gh-gate approvals request --repo owner/repository [--allow TYPE] [--revoke TYPE] [--allow-push SPEC] [--revoke-push ID] --reason TEXT [--no-wait] [--dry-run] [--json]', note: 'Proposes a change to automatic approval rules. Always needs individual human approval; the human edits and saves the resulting rule. No GitHub access.' },
      { command: ['gh-gate', 'pull'], effect: 'gated-fetch-then-local-merge', usage: 'gh-gate pull [<remote>] [<branch>] [--rebase|--no-ff|--ff]', note: 'Direct git fetch first; only access failures request a repo.fetch. Integration is local git (fast-forward only by default).' },
      { command: ['gh-gate', 'clone'], effect: 'gated-fetch-new-local-repo', usage: 'gh-gate clone owner/repo [<dir>]', note: 'Direct git clone first; only access failures request a repo.fetch of all branches and tags, then check out the default branch.' },
      { command: ['gh-gate', 'templates'], effect: 'read-only', usage: 'gh-gate templates issue|pr -R owner/repo' },
      { command: ['gh-gate', 'list'], effect: 'read-only', usage: 'gh-gate list [-R owner/repo] [--json]', note: 'Lists requests still pending or executing in one repository from the daemon, without read and test requests; no GitHub or credential access. Resume one with status <id> --wait.' },
      { command: ['gh-gate', 'test'], effect: 'request-nothing', usage: 'gh-gate test [--no-wait] [--json]', note: 'Sends a harmless request to the human to check the connection; it has no effect, approved or not.' },
      { command: ['gh-gate', 'doctor'], effect: 'local-check', usage: 'gh-gate doctor [--json]', note: 'Checks that the service answers and is signed in to GitHub, and whether a program started here could change GitHub without gh-gate. Local only: no request, no GitHub access, and it never prints a login.' },
      { command: ['gh-gate', 'status'], effect: 'read-only', usage: 'gh-gate status <id> [--wait] [--json]' },
      { command: ['gh-gate', 'recover'], effect: 'inspect-or-prepare', usage: 'gh-gate recover <id> [--prepare <key>] [--json]', note: 'Inspection reads GitHub. Preparation creates a separate pending request; it does not approve it.' },
      { command: ['gh-gate', 'cancel'], effect: 'withdraw-pending-request', usage: 'gh-gate cancel <id>' },
      { command: ['gh-gate', 'open'], effect: 'human-only', usage: 'gh-gate open [request-id]' },
    ],
    limits: { privateReviewComments: { maxComments: PENDING_REVIEW_COMMENT_LIMITS.comments, maxJsonUtf8Bytes: PENDING_REVIEW_COMMENT_LIMITS.jsonBytes } },
    restrictions: [
      { feature: 'actions', reason: 'Reviewed run cancel/delete/rerun, workflow enable/disable/dispatch and cache deletion. Explicit selectors; at most 500 resources and 256 KiB workflow files. Permissions are checked by GitHub, not inferred from catalog support.' },
      { feature: 'issue.develop', reason: 'Explicit unused branch names only; reviewed base ref/commit, issue identity and both repository grants. Name/base/destination are editable; issue/account replacement requires a new request. Caller-only --list and conservative waiting checkout/worktree/gh-merge-base setup. No generated names, existing-branch reuse, implicit fetch without checkout, tracking setup or uncertain-write replay. At most 99 existing links.' },
      { feature: 'issue.transfer', reason: 'Reviewed open-issue transfer between distinct allowed github.com repositories with the same owner. Destination is editable; changing the source repository or issue number currently requires a new request. Labels match by name without creating missing labels; milestones match by name and due date; assignees are verified. Projects, issue types and other relationship effects are unknown. Complete metadata is bounded to 100 source labels/assignees and 500 destination labels/milestones. No enterprise-host routing, private-to-public transfer or uncertain-write replay/recovery.' },
      { feature: 'collaboration', reason: 'Issue deletion and discussion create/edit/top-level comment use fixed mutations with canonical identity and no uncertain-write replay. Discussion reply/edit/delete comment modes and privileged discussion reads are not implemented. Issue develop supports explicitly named, approved branch creation/linking; generated names and existing linked-branch reuse remain deferred. PR revert remains unsupported. Supported native PR mutations accept branch/current-branch selectors resolved with caller credentials; canonical github.com object URLs and numbers are supported. Custom ID-based mutations retain explicit selectors.' },
      { feature: 'repository-administration', reason: 'Archive/unarchive/delete, autolink create/delete and deploy-key add/delete require individual approval. Creation context is limited to 3000 existing keys or autolinks. Rename has an editable destination name, both-name allowlist checks and an identity/URL preview. Sync has a reviewed conditional branch-update operation. Fork has bounded reviewed creation with editable source/destination/scope and returned-ID confirmation; see the repo.fork restriction for unsupported variants.' },
      { feature: 'repository-variables', reason: 'Repository and existing-environment set/delete with editable name, scope and plaintext value (48 KiB UTF-8). Organization scope and bulk env-file are not implemented. Individual approval required; no automatic replay of uncertain writes.' },
      { feature: 'repository-secrets', reason: 'Delete supports repository Actions, Codespaces and Dependabot plus existing Actions environments, with metadata-only review. Account/organization scope is deferred.' },
      { feature: 'secret.set', reason: SECRET_SET_ENABLED
        ? 'Available through protected binary input only, never generic JSON or automatic rules. One repository Actions, Codespaces or Dependabot secret, or one existing Actions environment secret. No environment creation, env-file batches, caller-only --no-store, account/org administration, interactive prompting, body-file, enterprise hosts, readback, rollback or replay. This catalog does not say what your token is allowed to do.'
        : 'Unavailable: setting secrets is disabled in this version. Help shows a preview of the syntax; no input is consumed or request submitted. Env-file batches, caller-only --no-store, account/org administration and interactive prompting remain unsupported.' },
      { feature: 'projects', reason: 'Same-owner projects only, for issue and pull request items with text, number, date, single-select and iteration fields. Draft issues, field, option and iteration administration, project administration and cross-owner projects are unsupported. The owner must equal the repository owner. Item and field IDs are never accepted; names resolve under the daemon credential. Token scopes are checked by GitHub when dispatched.' },
      { feature: 'cross-repository-pr-heads-and-stacks', reason: 'PR creation supports published fork heads in the same fork network. Both repositories must be allowed and every fork PR requires individual approval. Cross-repository stacks and pr update-branch on fork PRs are unsupported.' },
      { feature: 'branch.rename', reason: 'Requires nondefault unprotected source, absent destination, no affected open PRs and canonical nonfork/zero-fork-network proof.' },
      { feature: 'issue.close-duplicate', reason: 'Requires distinct open unassociated issues in the same repository; PRs, chains, unmarking and cross-repository targets are unsupported.' },
      { feature: 'pr.review-comment-reactions', reason: 'Published non-minimized review comments only, pinned to the current PR head; removal affects only the captured account’s selected reaction.' },
      { feature: 'pr.file-viewed-and-unviewed', reason: 'Changes only the approving account’s viewing progress for a complete text patch at the pinned PR head. It does not submit a review or approve code; token permission is checked by GitHub when dispatched.' },
      { feature: 'comment.pin-and-unpin', reason: 'Issue comments only; requires complete pin-state and permission evidence. Pinning cannot deliberately replace another pinned comment.' },
      { feature: 'pr.review-edit', reason: 'A submitted review summary must remain nonblank.' },
      { feature: 'release.create', reason: 'Generated notes are prepared for human editing and sent as reviewed literal content. Explicit tag required; create-with-assets, discussion-category, notes-from-tag and fail-on-no-commits are unsupported. Gate request/status output differs from native gh.' },
      { feature: 'release.edit-asset', reason: 'Display labels must be nonempty; explicit clearing is unsupported.' },
      { feature: 'arbitrary-api-and-shell', reason: 'Only the closed supported operation catalog can be submitted. Repository read fallback accepts a validated GET route catalog only; no arbitrary API or shell execution.' },
      { feature: 'repo.create', reason: 'Always needs an individual human approval; automatic approval rules never match it. The destination owner/name must pass the allowlist, and the new repository is not added to any allowlist or rule. A template cannot be combined with README, .gitignore, license, homepage or disabled features, and is public or private only.' },
      { feature: 'repo.edit', reason: 'Explicit repository description, topics, default branch, homepage, feature/merge/security toggles, squash-message defaults and visibility changes (the human acknowledges a visibility change on the approval page; the agent sends no acknowledgement). Unreadable current settings block approval. Topics must already be lowercase letters, digits and hyphens (no normalisation), at most 20 in total. A default-branch change needs an existing branch, does not retarget open pull requests. Always needs an individual human approval; automatic approval rules never match repo.edit. Archived or disabled repositories and missing or renamed branches leave the request pending with a reason for the human, and it cannot be approved. A request that changes nothing can be approved and writes nothing.' },
      { feature: 'repo.fork', reason: 'Manual approval of a new allowlisted fork only. Editable source, owner, name and branch scope. Bounded exact refs, returned-ID asynchronous confirmation and read-only recovery; no POST replay or existing-fork adoption. Clone/remotes/git flags are unsupported; caller credentials remain local. Default-branch-only with tags, internal/archived/empty sources and server-default settings overrides are not supported.' },
      { feature: 'repo.sync', reason: 'Manual approval only. Existing same-named branches in distinct allowlisted github.com repositories within one fork network. Parent lookup uses caller credentials only. Exact before/after tree and content review; updateRefs enforces beforeOid even with force. Limits: 5000 tree entries, 100 commits per direction, 100 changed paths, 64 KiB per blob and 1 MiB total content. Cross-network object transfer, missing-branch creation, changed LFS pointers and uncertain-write recovery are not implemented.' },
      { feature: 'repo.fetch', reason: 'Read-only transfer of branches and tags into refs/remotes/<remote>/* and refs/tags/*. No arbitrary refspec destinations, refs/pull/*, or writes; bundles up to 4 GiB (8 GiB stored in total) stay downloadable for one hour.' },
    ],
  };
}

export type CapabilityCatalog = ReturnType<typeof capabilityCatalog>;
export const CAPABILITY_RESPONSE_LIMIT = 1024 * 1024;
const VERSION_NOTE = 'Schema versions describe these response formats, not an application release. No application build version is advertised.';
export function daemonCapabilityCatalog() {
  return { schemaVersion: 1, scope: 'running-daemon-command-catalog', applicationVersion: null,
    versionNote: VERSION_NOTE, catalog: capabilityCatalog() };
}
export type DaemonCapabilityCatalog = ReturnType<typeof daemonCapabilityCatalog>;

const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string' && v.length <= 8192;
const list = (v: unknown, max: number, check: (item: any) => boolean): v is any[] => Array.isArray(v) && v.length <= max && v.every(check);
const optional = (v: Record<string, any>, key: string, check: (item: any) => boolean) => !Object.hasOwn(v, key) || check(v[key]);
const boolean = (v: unknown) => typeof v === 'boolean';

/** Validate bounded JSON from the local socket before describing a catalog match. */
export function parseDaemonCapabilityCatalog(raw: unknown): DaemonCapabilityCatalog {
  const fail = () => { throw new Error('running daemon returned an invalid or unsupported capability catalog'); };
  const boundedJson = (v: any, depth = 0): boolean => depth <= 12 && (v === null || typeof v === 'boolean' || typeof v === 'number' ||
    (typeof v === 'string' && string(v)) || (Array.isArray(v) && v.length <= 1024 && v.every(x => boundedJson(x, depth + 1))) ||
    (record(v) && Object.keys(v).length <= 256 && Object.entries(v).every(([k, x]) => string(k) && boundedJson(x, depth + 1))));
  if (!boundedJson(raw)) return fail();
  if (!record(raw) || raw.schemaVersion !== 1 || raw.scope !== 'running-daemon-command-catalog' ||
    raw.applicationVersion !== null || !string(raw.versionNote)) return fail();
  const c = raw.catalog;
  if (!record(c) || c.version !== 1 || c.product !== 'gh-gate' || c.scope !== 'installed-command-catalog' || c.repositoryPermissions !== 'not-checked' || !string(c.fieldSemantics)) return fail();
  if (!record(c.approval) || c.approval.githubWritesRequireHumanApproval !== true || c.approval.submissionCreatesPendingRequest !== true || c.approval.uncertainWritesAutomaticallyRetried !== false) return fail();
  const fields = (v: any) => record(v) && string(v.key) && /^[a-z][a-z-]*$/.test(v.key) && string(v.label) &&
    ['text', 'markdown', 'list', 'boolean', 'number', 'choice', 'json'].includes(v.kind) &&
    ['required', 'allowEmpty', 'nullable', 'refreshOnChange'].every(k => optional(v, k, boolean)) && optional(v, 'hint', string) &&
    optional(v, 'choices', a => list(a, 64, string)) && (v.kind !== 'choice' || Array.isArray(v.choices));
  const operations = (v: any) => record(v) && string(v.type) && /^[a-z][a-z-]*(?:\.[a-z][a-z-]*){1,2}$/.test(v.type) &&
    list(v.command, 4, string) && v.command[0] === 'gh-gate' && string(v.usage) && string(v.title) &&
    ['Issues', 'Pull requests', 'Labels', 'Milestones', 'Releases', 'Code', 'Projects', 'Actions', 'Discussions'].includes(v.group) &&
    ['none', 'number', 'name'].includes(v.target) && boolean(v.destructive) &&
    ['operation-fields', 'pr-fields', 'git-bundle', 'asset-files', 'stack-plan-file', 'protected-binary'].includes(v.input) &&
    list(v.fields, 64, fields) && new Set(v.fields.map((f: any) => f.key)).size === v.fields.length &&
    (v.type === 'secret.set' || v.input === 'protected-binary'
      ? v.type === 'secret.set' && v.input === 'protected-binary' && v.fields.length === 0 &&
        canonical(v.protectedInput) === canonical(protectedSecretInput)
      : !Object.hasOwn(v, 'protectedInput'));
  if (!list(c.operations, 256, operations) || !c.operations.length || new Set(c.operations.map((v: any) => v.type)).size !== c.operations.length) return fail();
  if (!list(c.helpers, 64, v => record(v) && list(v.command, 4, string) && v.command[0] === 'gh-gate' && string(v.effect) && string(v.usage) && optional(v, 'note', string))) return fail();
  if (!optional(c, 'nativeCommands', v => record(v) && list(v.reads, 256, string) && list(v.localGroups, 32, string)
    && optional(v, 'localCommands', a => list(a, 256, string))
    && optional(v, 'conditionalReads', a => list(a, 32, string))
    && optional(v, 'conditionalLocalCommands', a => list(a, 32, string))
    && v.credential === 'caller-environment' && v.privilegedFallback === false && string(v.note))) return fail();
  if (!record(c.limits) || !record(c.limits.privateReviewComments) ||
    !['maxComments', 'maxJsonUtf8Bytes'].every(k => Number.isSafeInteger(c.limits.privateReviewComments[k]) && c.limits.privateReviewComments[k] > 0)) return fail();
  if (!list(c.restrictions, 64, v => record(v) && string(v.feature) && string(v.reason))) return fail();
  return raw as DaemonCapabilityCatalog;
}

function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function compareCapabilityCatalogs(cli: CapabilityCatalog, daemon: CapabilityCatalog) {
  const local = new Map(cli.operations.map(v => [v.type, v])), remote = new Map(daemon.operations.map(v => [v.type, v]));
  const onlyInCli = [...local.keys()].filter(k => !remote.has(k)).sort();
  const onlyInDaemon = [...remote.keys()].filter(k => !local.has(k)).sort();
  const changedOperations = [...local.keys()].filter(k => remote.has(k) && canonical(local.get(k)) !== canonical(remote.get(k))).sort();
  const otherCatalogDifferences = [...new Set([...Object.keys(cli), ...Object.keys(daemon)])].filter(k => k !== 'operations' && canonical((cli as any)[k]) !== canonical((daemon as any)[k])).sort();
  return { status: onlyInCli.length || onlyInDaemon.length || changedOperations.length || otherCatalogDifferences.length ? 'catalog-differs' : 'catalog-match',
    onlyInCli, onlyInDaemon, changedOperations, otherCatalogDifferences,
    limits: ['A catalog match does not prove matching application builds or execution behavior.', 'Repository permissions, token scopes and GitHub availability are not checked.'] };
}
