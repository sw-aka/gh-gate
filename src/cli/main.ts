import { RELEASE_DELETE_HELP, prepareDeleteLocal, finishDeleteLocal } from './release-delete.ts';
import { deleteTagName } from '../shared/release-delete.ts';
import { uploadFileArgument, canonicalUploadName } from '../shared/release-upload.ts';
import { ISSUE_DEVELOP_HELP, developFlags, prepareDevelopLocal, finishDevelopLocal } from './issue-develop.ts';
import { developRepository, isDevelopList } from '../shared/issue-develop.ts';
import { parseSecretSet, secretInput, submitSecret } from './secret-set.ts';
import { SECRET_SET_ENABLED, SECRET_SET_UNAVAILABLE } from '../shared/secret-input.ts';
import { secretIntent } from '../shared/secret-set.ts';
import { REPO_FORK_HELP, repoForkFields, assertForkLocalFlags } from './repo-fork.ts';
import { REPO_SYNC_HELP, repoSyncFields, syncParent } from './repo-sync.ts';
import { isActions } from '../shared/actions.ts';
import { actionFields, actionHelp } from './actions.ts';
import { collaborationSelector } from './collaboration.ts';
import { resolveCallerPr, supportsPrSelector } from './pr-selector.ts';
import { isRepoAdmin } from '../shared/repo-admin.ts';
// gh-gate CLI. Runs inside the agent sandbox. Subcommands and flags mirror `gh`, but every
// write is only a request: a human reviews, may edit, and approves or rejects it.

import { request, get } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { existsSync, readdirSync, realpathSync, readFileSync } from 'node:fs';
import { join, basename, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { normalizeAnswers, renderTemplateBody, templateErrors, validTemplatePath } from '../shared/templates.ts';
import type { TemplateCatalog, TemplateKind, TemplateSelection } from '../shared/templates.ts';
import { parseNewStack } from '../shared/stack.ts';
import { isSafeBranch, REPO_RE, SHA_RE, validatePrHeadRepo } from '../shared/validate.ts';
import { spawn, spawnSync } from 'node:child_process';
import { OPERATIONS, validateOperation, type OperationFields } from '../shared/operations.ts';
import { paths } from '../shared/paths.ts';
import { unreachable } from './unreachable.ts';
import { run } from '../shared/exec.ts';
import type { PrCreateSubmission, PrFields, WaitResult } from '../shared/types.ts';
import { prepareUpstream, finishUpstream, type UpstreamPlan } from './upstream.ts';
import { receiveLfs, stageLfs } from './lfs.ts';
import { helloResponse, mintLoginToken, safeEqual, writeLaunchFile } from '../shared/auth.ts';
import { readBoundedUtf8Input } from './input-file.ts';
import { capabilityCatalog, capabilityText } from './capabilities.ts';
import { cliFlagSpecs, completionScript, type FlagSpec } from './completion.ts';
import { CAPABILITY_RESPONSE_LIMIT, compareCapabilityCatalogs, parseDaemonCapabilityCatalog } from '../shared/capabilities.ts';
import { APPROVAL_RESPONSE_LIMIT, PUBLIC_READS, approvalRepository, approvedWithoutAsking, parseRepositoryApprovals } from '../shared/approvals.ts';
import { describeGrant, type PushGrant } from '../shared/push-grants.ts';
import { APPROVALS_UPDATE } from '../shared/approvals-update.ts';
import { TEST_REQUEST } from '../shared/test-request.ts';
import { APPROVALS_REQUEST_HELP, parsePushSpec } from './approvals-request.ts';
import { directRepositoryRead } from './repository-read.ts';
import { HIDDEN_CHARACTERS_RE, mayHaveApplied } from '../shared/github-errors.ts';
import { directProjectRead } from './project-read.ts';
import { readPrLinks } from './pr-links.ts';
import { linkedIssuesPath } from '../shared/linked-issues.ts';
import { hasNoLogin } from './own-login.ts';
import { withoutLoginHint } from './native-hint.ts';
import { assertReadOptions, isJobLogRead, repositoryRead, readOutput } from '../shared/repository-read.ts';
import { UsageError, applyFetch, directGit, fetchPayload, gitPass, localHaves, normalizeRepo, planFetch, repoFromRemoteUrl, unknownRemote, type FetchPlan } from './repository-fetch.ts';
import { describeFetchRef } from '../shared/repository-fetch.ts';
import { normalizeRepoName, isRepoOwner } from '../shared/repo-create.ts';
import { PROJECT_HELP, PROJECT_SUBCOMMANDS, projectFlagSpecs, projectPlan, ProjectUsageError } from './projects.ts';
import { projectUrl } from '../shared/projects.ts';
import { changeLines, mergeCommitLine } from './edit-display.ts';
import { nativeCommand, NATIVE_LOCAL_GROUPS, NATIVE_READ_COMMANDS, NATIVE_LOCAL_COMMANDS } from '../shared/native-commands.ts';
import { isSkillValidation } from '../shared/skill-native.ts';
import { runNativeCommand } from './native-commands.ts';
import { CI_HELP, ciCommand, gatedCiCommand } from './ci-read.ts';
import { VISIBILITY_ACK, withoutSubmittedVisibilityAcknowledgement } from '../shared/repo-edit.ts';

export { repoFromRemoteUrl } from './repository-fetch.ts';

const NAME = 'gh-gate';
const EXIT_PENDING = 8;

const HELP = `gh-gate: human-approved GitHub writes for sandboxed agents.

This is NOT the real gh CLI, but it takes most options of gh. You need no GitHub login:
gh-gate reads for you and asks the human before it changes anything.
Read with \`gh-gate api repos/owner/repository[/resource]\`, and get code with
\`gh-gate fetch\`, \`gh-gate pull\` and \`gh-gate clone\`. Public repositories need no
approval; private ones ask the human, unless the human allowed them.
Other reads such as \`gh-gate pr view\` only pass on to gh and its own login; without
one they stop and name the read to use instead. Auth, config, alias and extension
commands, \`repo clone\`, \`pr checkout\` and \`repo set-default\` also run gh locally.
Use gh-gate for GitHub writes. Each GitHub write becomes a request. By default a human reviews it
in the gh-gate app; repository rules can automatically approve selected new requests.
Humans may edit, approve or reject requests. Commands block until decided.

USAGE
  gh-gate pr create [flags]      Request a pull request (flags mirror \`gh pr create\`)
  gh-gate fetch [remote] [ref...]  git fetch, through the gate when needed
  gh-gate pull [remote] [branch]  Such a fetch, then local fast-forward (--rebase, --no-ff)
  gh-gate clone owner/repo [dir]  git clone, through the gate when needed
  gh-gate stack create|sync --file plan.json   Publish/update ordered PR stacks
  gh-gate stack merge --pulls 90,91,92        Merge in order (comma-separated, bottom first); a GitHub stack merges as one
  gh-gate stack link --pulls 90,91,92         Link chained PRs as a GitHub stack, or add PRs on top of one
  gh-gate stack unstack <stack-or-pr-number>  Remove the open PRs from a GitHub stack (PRs and branches stay)
  gh-gate stack view <pr-or-stack-number>     Show the GitHub stack holding a PR: number, base and PRs (read only)
  gh-gate repo create <name|owner/name> --public|--private|--internal  Create a repository after review
  gh-gate repo edit [owner/repo] [flags]  Review repository settings, feature/security toggles and visibility
  gh-gate repo rename <new-name> [-R owner/repo]  Review repository name and URL changes
  gh-gate repo archive|unarchive|delete [owner/repo]  Review repository lifecycle changes
  gh-gate repo autolink create|delete  Review repository reference rules
  gh-gate repo deploy-key add|delete  Review repository SSH access
  gh-gate variable set|delete <name> [-e environment]  Review plaintext Actions variables
  gh-gate secret set NAME [--body value]  ${SECRET_SET_ENABLED ? 'Review creation or replacement of one secret (protected input)' : 'Not available in this version; use gh yourself'}
  gh-gate secret delete <name> [-a app] [-e environment]  Review secret deletion (metadata only)
  gh-gate push [branch] [-u]    Publish or update a branch after review
  gh-gate branch delete <name>  Delete a remote branch after review
  gh-gate branch rename <name> --new-name <name>  Rename an unused development branch
  gh-gate tag push|delete <tag>  Publish or delete a remote tag
  gh-gate issue <command>       Create/edit/delete/close/reopen/comment/lock/pin; sub-add, sub-remove, sub-reorder, block-add, block-remove
  gh-gate discussion <command>  Create/edit/comment with reviewed category and labels
  gh-gate pr <command>          Edit/comment/review/ready/draft/merge/update-branch
  gh-gate pr links <number>     Issues GitHub links to a PR, manual and keyword (read only)
  gh-gate pr review-file-comment  Publish a public whole-file comment at --commit/--path
  gh-gate pr file-viewed|file-unviewed  Review your file-viewing progress at --commit/--path
  gh-gate pr review-comment     Comment on exact --path/--line/--side at --commit
  gh-gate pr review-reply       Reply with --comment <root-comment-id> at --commit
  gh-gate pr review-comment-edit|review-comment-delete  Manage inline comments
  gh-gate pr review-comment-react|review-comment-unreact  React on a published review comment
  gh-gate pr thread-resolve|thread-unresolve  Review a thread resolution change
  gh-gate pr review-edit|review-dismiss      Manage submitted review summaries/decisions
  gh-gate pr review-start|review-submit|review-discard  Manage private pending reviews
  gh-gate issue sub-reorder     Move a child before/after a sibling after review
  gh-gate project <command>     Add, edit, archive or delete items in GitHub Projects (see project --help)
  gh-gate issue|pr|comment react|unreact     Add or remove your own reaction
  gh-gate comment edit|delete   Manage issue and PR conversation comments by ID
  gh-gate comment pin|unpin     Review an issue-comment pin slot change
  gh-gate run cancel|delete|rerun <id>  Review Actions run changes
  gh-gate workflow enable|disable|run <workflow>  Review workflow state or dispatch
  gh-gate cache delete <id|key>|--all  Review exact cache deletions
  gh-gate label <command>       Create/edit/delete/clone labels
  gh-gate milestone <command>   Create/edit/close/reopen/delete milestones
  gh-gate release <command>     Create/edit/delete releases and edit asset metadata
  gh-gate agent-task list|view  Caller-only session reads; create remains unsupported
  gh-gate skill <command>       Caller-only skills; search can interactively install local files
  gh-gate templates issue|pr -R owner/repo   List repository templates and revisions
  gh-gate companion serve      Human-only SSH bridge for the companion Mac app
  gh-gate completion [-s bash|zsh]  Print local shell completion (default bash)
  gh-gate capabilities [--json]  List installed commands without daemon or credential access
  gh-gate capabilities --daemon  Compare the running daemon's catalog over the local socket
  gh-gate approvals -R owner/repo [--json]  Inspect repository automatic approvals (read-only)
  gh-gate approvals request -R owner/repo ...  Propose a rule change (needs human approval)
  gh-gate list [-R owner/repo] [--json]  List open requests in a repository (resume with status <id> --wait)
  gh-gate test                   Send a harmless request to try gh-gate out; it changes nothing
  gh-gate doctor                 Check that gh-gate works here and that a sandbox keeps the GitHub login away
  gh-gate guard status|preview|install|uninstall|check  Guardrail for agents without a sandbox (for the human)
  gh-gate status <id> [--wait]   Show (or wait for) the decision on a request
  gh-gate recover <id>          Check a failed request; --prepare <key> queues remaining work
  gh-gate cancel <id>            Withdraw a pending request
  gh-gate open [request-id]      (human only) open the review app, or one request
  gh-gate --version              Print the gh-gate version (also: gh-gate version)

Exit codes: 0 approved and done, 1 rejected/failed/error, ${EXIT_PENDING} still pending (timed out waiting).
`;

/** Help for one command group, listing its catalog operations (the same source as gh-gate capabilities). */
export function groupHelp(group: string): string | null {
  if (group === 'skills') return groupHelp('skill')?.replaceAll('gh-gate skill ', 'gh-gate skills ') ?? null;
  // project keeps its own help, which also documents its flags and item addressing.
  if (group === 'project') return null;
  const rows = capabilityCatalog().operations
    .filter((op) => op.command[1] === group && op.command.length >= 3)
    .map((op) => ({ name: op.command.slice(2).join(' '), title: op.title }));
  if (group === 'secret' && !SECRET_SET_ENABLED) rows.push({ name: 'set', title: 'Not available in this version; use gh yourself' });
  if (group === 'pr') rows.push({ name: 'links', title: 'Issues GitHub links to a pull request (read only)' });
  rows.push(...NATIVE_READ_COMMANDS.filter(command => command.startsWith(`${group} `))
    .map(command => ({ name: command.slice(group.length + 1), title: ciCommand(command.split(' ')) ? 'Read; through gh-gate when gh has no login here' : 'Native gh read (your credentials; no privileged fallback)' })));
  rows.push(...NATIVE_LOCAL_COMMANDS.filter(command => command.startsWith(`${group} `))
    .map(command => ({ name: command.slice(group.length + 1), title: group === 'skill'
      ? command === 'skill search' ? 'Search; can interactively install local files (caller permissions)' : 'Install/update local skill files (caller permissions)'
      : 'Local Git state (your credentials; no privileged fallback)' })));
  if (group === 'skill') rows.push({ name: 'publish --dry-run|--fix', title: 'Conditional local validation/metadata fixes only; publication unsupported' });
  if (!rows.length) return null;
  const width = Math.max(...rows.map((row) => row.name.length)) + 2;
  const note = group === 'skill' ? '\nBuilt-in aliases: skills; add=install, ls=list, show=preview. All use caller credentials with no privileged fallback. Search can interactively install local files. Publish accepts one true --dry-run or --fix, optional directory and --help; no --tag, false/duplicate/unknown flags or --. Bare publish is unsupported.\n'
    : group === 'agent-task' ? '\nList reads caller sessions across repositories (no repository filter). View supports native JSON/log/follow flags. Successful Copilot access is unverified; native errors are preserved. Create starts remote autonomous work and remains unsupported.\n' : '';
  return `gh-gate ${group} <command> [flags]\n\nCommands:\n${rows.map((row) => `  ${row.name.padEnd(width)}${row.title}`).join('\n')}\n\nRun gh-gate ${group} <command> --help for that command's flags. GitHub writes require human approval.\n${note}`;
}

const PR_CREATE_HELP = `gh-gate pr create: request a pull request (needs human approval).

Same flags as \`gh pr create\`. Non-interactive: pass --title and --body/--body-file, or --fill.
Publish the head branch first with gh-gate push. PR creation checks that GitHub still has
the same commit as your local branch. Push and PR creation are separate reviewed operations.
For a fork head, gh-gate pins the published fork branch and the target base branch.

FLAGS
  -t, --title string        Title
  -b, --body string         Body
  -F, --body-file file      Read body from file ("-" for stdin)
  -B, --base branch         Base branch (default: repo default branch)
  -H, --head branch         Head branch or owner:branch from a fork (default: current branch)
      --head-repo owner/repo  Fork repository when its name differs from the base repository
      --no-maintainer-edit  Disallow edits to a fork head branch by upstream maintainers
  -d, --draft               Draft pull request
  -r, --reviewer handle     Request reviews (repeatable or comma-separated)
  -a, --assignee login      Assign people ("@me" allowed)
  -l, --label name          Add labels
  -m, --milestone name      Add to milestone
  -p, --project title       Not supported here; add the PR afterwards with gh-gate project item-add
  -R, --repo owner/repo     Repository (default: from the origin remote)
  -f, --fill                Title and body from commits
      --fill-first          Title and body from the first commit
      --fill-verbose        Body from full commit messages
  -T, --template path       Explicit repository template (see gh-gate templates pr)
      --template-values json  Form answers by field ID (issue forms)
      --template-values-file file  Read answers JSON ("-" for stdin)
      --no-wait             Submit and exit with code ${EXIT_PENDING} without waiting
      --dry-run             Print the request that would be sent, do not send it

Not supported: --web, --editor, --recover.
`;

// ---------- argument parsing (gh/pflag style) ----------

const UNSUPPORTED: Record<string, string> = {
  web: 'opens a browser; gh-gate is non-interactive',
  w: 'opens a browser; gh-gate is non-interactive',
  editor: 'gh-gate is non-interactive',
  e: 'gh-gate is non-interactive',
  recover: 'not supported',
  'dry-run-json': 'not supported',
};

type Parsed = { flags: Record<string, string | string[] | boolean>; positional: string[] };

export function parseFlags(argv: string[], specs: FlagSpec[], command = ''): Parsed {
  const flags: Parsed['flags'] = {};
  const positional: string[] = [];
  const byLong = new Map(specs.map((s) => [s.long, s]));
  const byShort = new Map(specs.filter((s) => s.short).map((s) => [s.short!, s]));
  const set = (spec: FlagSpec, value: string | true) => {
    if (spec.kind === 'bool') {
      if (value !== true && !['true', 'false', 'True', 'False', 'TRUE', 'FALSE', 't', 'f', 'T', 'F', '1', '0'].includes(value)) throw new UsageError(`invalid boolean value for --${spec.long}`);
      flags[spec.long] = value === true ? true : !['false', 'f', '0'].includes(value.toLowerCase());
    } else if (value === true) {
      throw new UsageError(`flag needs an argument: --${spec.long}`);
    } else if (spec.kind === 'array') {
      ((flags[spec.long] ??= []) as string[]).push(value);
    } else if (spec.kind === 'list') {
      const list = (flags[spec.long] ??= []) as string[];
      for (const s of value.split(',')) if (s.trim()) list.push(s.trim());
    } else {
      flags[spec.long] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { for (const rest of argv.slice(i + 1)) positional.push(rest); break; }
    let spec: FlagSpec | undefined;
    let inline: string | undefined;
    let name: string;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      inline = eq >= 0 ? a.slice(eq + 1) : undefined;
      spec = byLong.get(name);
    } else if (a.startsWith('-') && a.length > 1) {
      // pflag-style bundles (-df, -dt value): the bools before the last letter are set here.
      let at = 1;
      if (/^-[A-Za-z]+$/.test(a)) for (let s; at < a.length - 1 && (s = byShort.get(a[at]))?.kind === 'bool'; at++) set(s, true);
      name = a[at];
      inline = a.length > at + 1 ? a.slice(at + 1).replace(/^=/, '') : undefined;
      spec = byShort.get(name);
    } else {
      positional.push(a);
      continue;
    }
    if (!spec) {
      if (Object.hasOwn(UNSUPPORTED, name)) throw new UsageError(`${a} is not available in gh-gate: ${UNSUPPORTED[name]}`);
      throw new UsageError(command === 'push' && ['force', 'f'].includes(name) ? `unknown flag: ${a}. Use --force-with-lease` : `unknown flag: ${a} (see \`gh-gate${command ? ' ' + command : ''} --help\`)`);
    }
    if (spec.kind === 'bool') {
      if (inline !== undefined && !a.includes('=')) throw new UsageError(`unknown shorthand flag: ${inline[0]} in ${a}`);
      set(spec, inline ?? true); continue;
    }
    if (inline !== undefined) { set(spec, inline); continue; }
    if (i + 1 >= argv.length) throw new UsageError(`flag needs an argument: ${a}`);
    set(spec, argv[++i]);
  }
  return { flags, positional };
}

// ---------- git helpers (run in the agent's repo, inside the sandbox) ----------

async function gitOut(args: string[]): Promise<string | null> {
  const r = await run('git', args);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function resolveRepo(flag: string | undefined, missing?: string): Promise<string> {
  const v = flag ?? process.env.GH_REPO;
  if (v) {
    const repo = v.replace(/^https?:\/\/github\.com\//, '').replace(/^github\.com\//, '').replace(/\.git$/, '');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError(`invalid --repo: ${v} (want owner/repo)`);
    return repo.toLowerCase();
  }
  const url = await gitOut(['remote', 'get-url', 'origin']);
  const repo = url && repoFromRemoteUrl(url);
  if (!repo) {
    const other = url ? unknownRemote('origin', url, '--repo owner/repo') : 'could not tell the GitHub repo from the origin remote; pass --repo owner/repo';
    throw new UsageError(missing === undefined || /^origin is not/.test(other) ? other : missing);
  }
  return repo.toLowerCase();
}

async function fillFromCommits(base: string, headSha: string, mode: 'fill' | 'first' | 'verbose', head: string, baseSha?: string) {
  const baseRef = baseSha ?? (base ? `refs/remotes/origin/${base}` : 'refs/remotes/origin/HEAD');
  const range = baseSha || await gitOut(['rev-parse', '--verify', '--quiet', baseRef]) ? `${baseRef}..${headSha}` : `${headSha}~1..${headSha}`;
  const log = await gitOut(['log', '--reverse', '--format=%s%x1f%b%x1e', range]);
  if (baseSha && log === null) throw new UsageError('fork PR --fill needs both pinned commits locally; fetch them or pass --title and --body');
  const commits = (log ?? '').split('\x1e').map((s) => s.trim()).filter(Boolean).map((c) => {
    const [subject, body] = c.split('\x1f');
    return { subject: subject.trim(), body: (body ?? '').trim() };
  });
  if (!commits.length) throw new UsageError(`no commits found for --fill in ${range}`);
  if (mode === 'first' || commits.length === 1) return { title: commits[0].subject, body: commits[0].body };
  const title = head.replace(/[-_/]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  const body = mode === 'verbose'
    ? commits.map((c) => `- **${c.subject}**${c.body ? `\n\n${c.body.replace(/^/gm, '  ')}` : ''}`).join('\n\n')
    : commits.map((c) => `- ${c.subject}`).join('\n');
  return { title, body };
}

async function readStdin(limit = Infinity): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin) { size += Buffer.byteLength(c); if (size > limit) throw new UsageError('stdin exceeds size limit'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------- daemon client ----------

function call(method: string, path: string, body?: unknown, bounds?: { maxBytes: number; timeoutMs: number; label?: string }): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request({
      socketPath: paths.socket,
      method,
      path,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bounds && bytes > bounds.maxBytes) { req.destroy(new Error(`running daemon ${bounds.label ?? 'capability'} response exceeds the size limit`)); return; }
        chunks.push(c);
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('running daemon response was interrupted')));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }); }
        catch {
          if (bounds && res.statusCode === 200) reject(new Error(`running daemon returned an invalid ${bounds.label ?? 'capability'} response (expected JSON)`));
          else resolve({ status: res.statusCode ?? 0, json: { error: text } });
        }
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => reject(unreachable(e)));
    if (bounds) {
      const deadline = setTimeout(() => req.destroy(new Error(`running daemon ${bounds.label ?? 'capability'} request timed out`)), bounds.timeoutMs);
      req.once('close', () => clearTimeout(deadline));
    }
    req.end(data);
  });
}

// The daemon refuses these 429s before it stores anything (src/daemon/gate.ts checks the in-flight
// submit cap before any request id, record or GitHub write exists), so re-sending cannot duplicate a request.
// Any other 429 (for example "too many requests waiting for approval") is not retried.
const BUSY_PREPARING = new Set([
  'busy preparing requests; retry later',
  'gh-gate is busy preparing other requests; retry in a minute',
  'busy preparing feedback requests; retry later',
  'busy reading public repositories; retry later',
  'busy with other reads; retry later',
  // src/daemon/agent-server.ts: thrown before the body is read, so nothing is stored.
  'gh-gate is busy receiving other requests; retry in a minute',
]);
const BUSY_RETRY_TOTAL_MS = 5 * 60 * 1000;
const BUSY_RETRY_BASE_MS = 1000;
const BUSY_RETRY_CAP_MS = 10000;

export interface BusyRetryOptions {
  totalMs?: number;
  baseMs?: number;
  capMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  note?: (text: string) => void;
}

/** Submits a request, retrying only the "busy preparing" 429 with jittered, capped backoff. Gives up with the original response. */
export async function postRequestWithRetry(submission: unknown, opts: BusyRetryOptions = {}): Promise<{ status: number; json: any }> {
  const totalMs = opts.totalMs ?? BUSY_RETRY_TOTAL_MS;
  const capMs = opts.capMs ?? BUSY_RETRY_CAP_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const note = opts.note ?? ((text: string) => process.stderr.write(text));
  const started = now();
  let delay = opts.baseMs ?? BUSY_RETRY_BASE_MS;
  let noted = false;
  for (;;) {
    const response = await call('POST', '/requests', submission);
    if (response.status !== 429 || !BUSY_PREPARING.has(response.json?.error)) return response;
    const left = totalMs - (now() - started);
    if (left <= 0) return response;
    if (!noted) {
      note(`${NAME}: gh-gate is busy preparing other requests; retrying (nothing was stored; giving up after 5 minutes)...\n`);
      noted = true;
    }
    await sleep(Math.min(left, delay * (0.5 + random())));
    delay = Math.min(delay * 2, capMs);
  }
}

async function daemonCapabilities(jsonOutput: boolean): Promise<number> {
  const response = await call('GET', '/capabilities', undefined, { maxBytes: CAPABILITY_RESPONSE_LIMIT, timeoutMs: 5000 });
  if (response.status === 404) {
    const result = { schemaVersion: 1, scope: 'running-daemon-command-catalog', applicationVersion: null, catalog: null,
      comparison: { status: 'unknown', reason: 'Running daemon does not advertise its catalog; compatibility is unknown.' } };
    process.stdout.write(jsonOutput ? JSON.stringify(result, null, 2) + '\n' : result.comparison.reason + '\nNo application was installed or restarted.\n');
    return 0;
  }
  if (response.status !== 200) throw new Error(`cannot read running daemon capability catalog (HTTP ${response.status}); compatibility is unknown`);
  const daemon = parseDaemonCapabilityCatalog(response.json);
  const comparison = compareCapabilityCatalogs(capabilityCatalog(), daemon.catalog);
  if (jsonOutput) process.stdout.write(JSON.stringify({ ...daemon, comparison }, null, 2) + '\n');
  else {
    process.stdout.write(`Running daemon command catalog: ${comparison.status}.\n${daemon.versionNote}\n`);
    for (const [label, values] of [['Only in this CLI', comparison.onlyInCli], ['Only in the running daemon', comparison.onlyInDaemon], ['Different operation definitions (including fields)', comparison.changedOperations], ['Other catalog differences', comparison.otherCatalogDifferences]] as const) {
      if (values.length) process.stdout.write(`${label}: ${values.join(', ')}\n`);
    }
    process.stdout.write(comparison.limits.join('\n') + '\nUse --json to inspect the running daemon\'s complete catalog. Existing write commands are unchanged.\n');
  }
  return 0;
}

/** One repository's rule as text: operation types, then each push grant in words with its id. */
function ruleText(operations: readonly string[], pushGrants: readonly PushGrant[]): string {
  const listed = [...operations.filter(type => type !== 'git.push' || pushGrants.length).map(type => `  ${type}`),
    ...(pushGrants.length ? ['', 'Push grants:', ...pushGrants.map(grant => `  ${grant.id}: ${describeGrant(grant)}`)] : [])];
  return listed.length ? listed.join('\n') : '  No automatic approval rule. New requests require individual approval.';
}

/** `gh-gate approvals request`: proposes a rule change and waits for the human like any write. */
async function approvalsRequestCommand(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, cliFlagSpecs('approvals.request'), 'approvals request');
  if (flags.help) { process.stdout.write(APPROVALS_REQUEST_HELP); return 0; }
  if (positional.length) throw new UsageError('gh-gate approvals request takes only flags; see --help');
  let repo: string, allowPush;
  try {
    repo = approvalRepository(flags.repo);
    allowPush = ((flags['allow-push'] as string[] | undefined) ?? []).map(parsePushSpec);
  } catch (e) { throw new UsageError((e as Error).message); }
  const list = (name: string) => [...new Set((flags[name] as string[] | undefined) ?? [])];
  const fields = { allow: list('allow'), revoke: list('revoke'), allowPush, revokePush: list('revoke-push'), reason: String(flags.reason ?? '') };
  if (!fields.reason.trim()) throw new UsageError('--reason is required: say why the rules should change');
  if (!fields.allow.length && !fields.revoke.length && !fields.allowPush.length && !fields.revokePush.length) throw new UsageError('give at least one of --allow, --revoke, --allow-push or --revoke-push');
  const submission = { type: APPROVALS_UPDATE, repo, fields, agent: context(['approvals', 'request', ...args]) };
  if (flags['dry-run']) { process.stdout.write(`${JSON.stringify(submission, null, 2)}\n`); return 0; }
  const { status: st, json } = await postRequestWithRetry(submission);
  if (st !== 201) throw new Error(`request refused: ${json.error ?? `HTTP ${st}`}`);
  process.stderr.write(`${NAME}: request ${json.id} sent for human approval.\n`);
  if (flags['no-wait']) return report(json as WaitResult, Boolean(flags.json));
  sayWaiting(json.id);
  return waitFor(json.id, waitSeconds(), Boolean(flags.json));
}

/** `gh-gate test`: a request that changes nothing, to check the way to the human and back. */
async function testCommand(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, cliFlagSpecs('test'), 'test');
  if (flags.help) {
    process.stdout.write('gh-gate test [--no-wait] [--json]\nSend a harmless request to the human and wait for the decision. It names no repository, contacts nothing\nand changes nothing, approved or not. Use it to check that gh-gate is reachable from here.\n');
    return 0;
  }
  if (positional.length) throw new UsageError('gh-gate test takes only --no-wait and --json');
  const { status: st, json } = await postRequestWithRetry({ type: TEST_REQUEST, agent: context(['test', ...args]) });
  if (st !== 201) throw new Error(`request refused: ${json.error ?? `HTTP ${st}`}`);
  process.stderr.write(`${NAME}: test request ${json.id} sent. Nothing changes on GitHub, whatever the human decides.\n`);
  if (flags['no-wait']) return report(json as WaitResult, Boolean(flags.json));
  sayWaiting(json.id);
  return waitFor(json.id, waitSeconds(), Boolean(flags.json));
}

/** `gh-gate doctor`: local checks only, no request and no GitHub access. */
async function doctorCommand(args: string[]): Promise<number> {
  const { flags, positional } = parseFlags(args, cliFlagSpecs('doctor'), 'doctor');
  if (flags.help) {
    process.stdout.write('gh-gate doctor [--json]\nCheck that gh-gate can be reached from here and is signed in to GitHub, and whether a program started\nhere could change GitHub without it. Run it inside an agent\'s sandbox to check the sandbox. It sends no\nrequest, changes nothing, contacts only the gh-gate service on this Mac and never prints a login.\nExit code 1 when gh-gate does not work.\n');
    return 0;
  }
  if (positional.length) throw new UsageError('gh-gate doctor takes only --json');
  const { describe, doctorEnvironment, examine } = await import('./doctor.ts');
  const result = await examine(doctorEnvironment(async () => {
    const response = await call('GET', '/capabilities', undefined, { maxBytes: 4 * 1024 * 1024, timeoutMs: 5000 });
    if (response.status !== 200) throw new Error(`The gh-gate service answered with an error (HTTP ${response.status}). Ask the human to restart it: in the gh-gate app, open the page of this Mac and turn its switch off and on.`);
  }, async () => {
    // A service from before this question answers 404, which is no answer either way.
    const response = await call('GET', '/signed-in', undefined, { maxBytes: 1024, timeoutMs: 15_000 });
    return response.status === 200 && typeof response.json?.signedIn === 'boolean' ? response.json.signedIn : null;
  }));
  process.stdout.write(flags.json ? `${JSON.stringify(result, null, 2)}\n` : describe(result));
  return result.findings.some((finding) => finding.state === 'problem') ? 1 : 0;
}

async function approvalsCommand(args: string[]): Promise<number> {
  if (args[0] === 'request') return approvalsRequestCommand(args.slice(1));
  const { flags, positional } = parseFlags(args, cliFlagSpecs('approvals'), 'approvals');
  if (positional.length) throw new UsageError('gh-gate approvals accepts only --repo owner/repository and --json');
  if (flags.help) {
    process.stdout.write('gh-gate approvals --repo owner/repository [--json]\nRead current automatic approval operations for one repository from the running daemon.\nRead-only; does not submit, approve or change requests or rules. No GitHub or credential access.\nRules are advisory and may change. Push grants are listed with their ids. Stack rewrites and recovery still require individual approval.\nTo propose a change: gh-gate approvals request --help\n');
    return 0;
  }
  let repo: string;
  try { repo = approvalRepository(flags.repo); }
  catch (e) { throw new UsageError((e as Error).message); }
  const response = await call('GET', `/approvals?repo=${encodeURIComponent(repo)}`, undefined,
    { maxBytes: APPROVAL_RESPONSE_LIMIT, timeoutMs: 5000, label: 'automatic approval' });
  if (response.status === 404) throw new Error('running daemon does not support automatic approval inspection; update the installed app. Rules are unknown.');
  if (response.status !== 200) throw new Error(`cannot inspect automatic approvals (HTTP ${response.status}); rules are unknown. Check repository access and human settings.`);
  const result = parseRepositoryApprovals(response.json, repo);
  process.stdout.write(flags.json ? JSON.stringify(result, null, 2) + '\n'
    : `Automatic approvals for ${repo} (current daemon settings):\n${ruleText(result.operations, result.pushGrants)}\n\n${result.limitations.join('\n')}\n`);
  return 0;
}

/** Requests still open for an agent in one repository; `status <id> --wait` resumes one. Daemon-only, no GitHub. */
async function listCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('list'), 'list');
  if (flags.help) {
    process.stdout.write('gh-gate list [-R owner/repo] [--json]\nList requests still waiting for approval or executing in one repository, newest first (at most 100).\nWithout -R that is the repository of the current folder. Read requests are left out, and so is a waiting\ntest request: sending the same one again names its ID.\nResume one with: gh-gate status <id> --wait. Read-only; no GitHub or credential access.\n');
    return 0;
  }
  if (positional.length) throw new UsageError('usage: gh-gate list [-R owner/repo] [--json]');
  const repo = await resolveRepo(flags.repo as string | undefined);
  const { status, json } = await call('GET', `/requests?repo=${encodeURIComponent(repo)}`);
  if (status === 404) throw new Error('running daemon does not support request listing; update the installed app.');
  if (status !== 200) throw new Error(json.error ?? `HTTP ${status}`);
  if (flags.json) { process.stdout.write(`${JSON.stringify(json, null, 2)}\n`); return 0; }
  const age = (iso: string) => { const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000)); return s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`; };
  const lines = (json.requests as any[]).map((r) => `${r.id}  ${r.status}  ${r.type}  ${r.summary || '(no summary)'}  ${age(r.createdAt)}`);
  process.stdout.write(lines.length ? `${lines.join('\n')}\n` : `No open requests for ${repo}.\n`);
  if (json.truncated) process.stdout.write(`Showing the newest ${lines.length}; older open requests exist.\n`);
  if (lines.length) process.stdout.write('Resume one with: gh-gate status <id> --wait\n');
  return 0;
}

function fetchSummary(w: WaitResult): string {
  const f = w.fetchResult;
  return f ? `${f.refs?.length ?? f.refCount ?? 0} ref(s), ${f.bundle ? `${f.bundle.size} byte bundle` : 'no new objects'}` : 'no result';
}

/** Tells the agent exactly which fields the human changed before approving. */
function reportEdits(w: WaitResult, heading: string): void {
  if (!w.edits?.length) {
    if (w.edited) process.stderr.write(`${NAME}: ${heading}, but the changed fields are not listed. Re-read GitHub for the final state.\n`);
    return;
  }
  const lines = [`${NAME}: ${heading}. Changed fields:`];
  for (const edit of w.edits) lines.push(...changeLines(edit.field, edit.from, edit.to, edit.missing));
  if (w.editsTruncated) lines.push('  (more than 50 fields changed; re-read GitHub for the final state)');
  lines.push('Use the approved values for dependent work.');
  process.stderr.write(`${lines.join('\n')}\n`);
}

/**
 * api --jq: filters JSON locally with the jq binary from PATH, like gh api --jq (raw strings).
 * The expression is an argument, never run through a shell, and nothing about it leaves this process.
 */
export function jqCheck(expression: string): void {
  // Syntax only: the filter is compiled but never run, so filters that need input (.[].x, keys) pass.
  const probe = spawnSync('jq', ['-n', '-r', `if false then (\n${expression}\n) else empty end`], { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10_000 });
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw new UsageError('--jq needs jq on PATH (for example: brew install jq); nothing was submitted');
  if (probe.error) throw new UsageError(`cannot run jq: ${probe.error.message}; nothing was submitted`);
  if (probe.status !== 0) throw new UsageError(`invalid --jq expression: ${probe.stderr.trim() || `jq exited ${probe.status}`}`);
}

export function applyJq(json: string, expression: string): string {
  const result = spawnSync('jq', ['-r', expression], { input: json, encoding: 'utf8', maxBuffer: Infinity });
  if (result.error) throw new Error(`cannot run jq: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`jq failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout;
}

function report(w: WaitResult, jsonOutput = false, jq?: string): number {
  if (w.readResultExpired && !jsonOutput) throw new Error(`the content of read ${w.id} is no longer available (it was deleted an hour after the read, or an older gh-gate saved it); run the command again`);
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(w)}\n`);
    return w.status === 'done' ? 0 : ['pending', 'approved'].includes(w.status) ? EXIT_PENDING : 1;
  }
  switch (w.status) {
    case 'done':
      if (w.type === TEST_REQUEST) { process.stdout.write('Approved. gh-gate works; nothing was sent to GitHub.\n'); return 0; }
      if (w.type === APPROVALS_UPDATE) {
        if (!w.result?.rules) throw new Error('running daemon did not return the saved rules; read them with gh-gate approvals');
        process.stdout.write(`Automatic approval rules for ${w.repo} saved${w.edited ? '; the human changed the proposal' : ''}:\n${ruleText(w.result.rules.operations, w.result.rules.pushGrants)}\n`);
        return 0;
      }
      if (w.type === 'repo.read') {
        if (!Object.hasOwn(w, 'readResult')) throw new Error('running daemon did not return the approved read result; update the installed app');
        const text = readOutput(w.readResult, w.readResultPaginated === true);
        if (jq === undefined) { process.stdout.write(text); return 0; }
        try { process.stdout.write(applyJq(text, jq)); } catch (e) { throw new Error(`${(e as Error).message}; the approved read is kept: run gh-gate status ${w.id} for the unfiltered JSON`); }
        return 0;
      }
      if (w.type === 'project.read') {
        if (!Object.hasOwn(w, 'readResult')) throw new Error('running daemon did not return the approved project read result; update the installed app');
        process.stdout.write(`${JSON.stringify(w.readResult, null, 2)}\n`);
        return 0;
      }
      if (w.type === 'repo.fetch') {
        process.stdout.write(`Fetch request ${w.id} completed for ${w.repo}: ${fetchSummary(w)}.\nApply it in the repository with the same arguments: gh-gate fetch [<remote>] [<ref>...] --apply ${w.id}\n`);
        return 0;
      }
      reportEdits(w, 'approved with human edits');
      if (w.result?.mergeCommit) process.stderr.write(`${NAME}: merged with ${mergeCommitLine(w.result.mergeCommit)}\n`);
      process.stdout.write(`${w.result?.urls?.join('\n') || w.url}\n`);
      return 0;
    case 'rejected':
      process.stderr.write(`${NAME}: request ${w.id} was REJECTED by the human.\nReason: ${w.rejectReason}\nDo not resubmit the same request. Address the reason, or ask the human.\n`);
      return 1;
    case 'failed':
      if (!['repo.read', 'repo.fetch', 'project.read'].includes(w.type ?? '') && mayHaveApplied(String(w.error ?? ''))) {
        process.stderr.write(`${NAME}: request ${w.id} was approved, but it is not known whether the change was made: ${w.error}\nCheck GitHub first. Request it again only if the change is missing there.\n`);
      } else process.stderr.write(w.automaticApproval?.ruleId === PUBLIC_READS ? `${NAME}: read ${w.id} failed: ${w.error}\n` : `${NAME}: request ${w.id} was approved but failed to execute: ${w.error}\n`);
      reportEdits(w, 'approved with human edits, but execution failed');
      if (w.url) process.stderr.write(`${NAME}: a remote result was already created: ${w.url}\nInspect it before requesting any remaining work; do not repeat creation.\n`);
      // The created object's URL goes to stdout, like a success, so scripts can capture it. The error stays on stderr.
      const remote = w.result?.urls?.join('\n') || w.url;
      if (remote) process.stdout.write(`${remote}\n`);
      return 1;
    case 'cancelled':
      process.stderr.write(`${NAME}: request ${w.id} was cancelled.\n`);
      return 1;
    default:
      process.stderr.write(`${NAME}: request ${w.id} is still ${w.status === 'approved' ? 'executing (approved)' : 'waiting for human approval'}.\nCheck later with: gh-gate status ${w.id} --wait\n`);
      return EXIT_PENDING;
  }
}

async function waitFor(id: string, totalSeconds: number, jsonOutput = false, upstream?: UpstreamPlan, jq?: string): Promise<number> {
  const last = await awaitDecision(id, totalSeconds);
  if (upstream && last.status === 'done') {
    try {
      if (last.type !== 'git.push' || last.repo !== upstream.repo) throw new Error('completed result does not identify the expected push repository');
      await finishUpstream(upstream);
      process.stderr.write(`${NAME}: local upstream configured: ${upstream.branch} -> origin/${upstream.branch}.\n`);
    } catch (error) {
      // Preserve the daemon's JSON and remote-success exit code. A local error must never
      // invite callers to retry a GitHub write that has already completed.
      process.stderr.write(`${NAME}: GitHub push already completed (request ${last.id}); local upstream setup failed: ${(error as Error).message}. Do not repeat the push. Inspect local state and configure tracking separately.\n`);
    }
  }
  return report(last, jsonOutput, jq);
}

/** Long-poll until the request leaves pending/approved or the deadline passes. */
async function awaitDecision(id: string, totalSeconds: number): Promise<WaitResult> {
  const deadline = Date.now() + totalSeconds * 1000;
  let last: WaitResult | null = null;
  do {
    const left = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)));
    let resp: { status: number; json: any };
    try {
      resp = await call('GET', `/requests/${id}/wait?timeout=${left}`);
    } catch (e) {
      // The app may be restarting; the request survives on disk. Keep waiting.
      if (Date.now() + 5000 >= deadline) throw e;
      process.stderr.write(`${NAME}: lost contact with the gh-gate app, retrying (request ${id} is not lost)...\n`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const { status, json } = resp;
    if (status !== 200) throw new Error(json.error ?? `HTTP ${status}`);
    last = json as WaitResult;
    if (last.status === 'pending') sayLimited(last);
    if (!['pending', 'approved'].includes(last.status)) break;
  } while (Date.now() < deadline);
  if (!last) {
    const { status, json } = await call('GET', `/requests/${id}`);
    if (status !== 200) throw new Error(json.error ?? `HTTP ${status}`);
    last = json as WaitResult;
  }
  return last;
}

/** Agent tools often stop a command long before a human has decided, so say first how to go on. */
function sayWaiting(id: string, resume = `Go on waiting with: gh-gate status ${id} --wait`): void {
  process.stderr.write(`${NAME}: waiting for the human's decision (up to ${Math.round(waitSeconds() / 60)} min)...\n${NAME}: if this command is cut off, the request stays. Do not send it again. ${resume}\n`);
}

function waitSeconds(): number {
  const v = Number(process.env.GH_GATE_TIMEOUT);
  return Number.isFinite(v) && v > 0 ? v : 30 * 60;
}

async function selectedTemplate(flags: Record<string, any>, repo: string, kind: TemplateKind, headRepo?: string) {
  if (flags.template === undefined) {
    if (flags['template-values'] !== undefined || flags['template-values-file'] !== undefined) throw new UsageError('template values require --template');
    return null;
  }
  if (!validTemplatePath(flags.template, kind)) throw new UsageError('--template must be a repository template path from gh-gate templates; local paths and URLs are not supported');
  if (['body', 'body-file', 'fill', 'fill-first', 'fill-verbose'].some((k) => flags[k] !== undefined && flags[k] !== false)) throw new UsageError('--template replaces the body; choose either --template or --body/--body-file/--fill');
  if (flags['template-values'] !== undefined && flags['template-values-file'] !== undefined) throw new UsageError('use one template values source');
  const { status, json } = await call('GET', `/templates?repo=${encodeURIComponent(repo)}&kind=${kind}${headRepo ? `&headRepo=${encodeURIComponent(headRepo)}` : ''}`);
  if (status !== 200) throw new Error(json.error ?? `HTTP ${status}`);
  const t = (json as TemplateCatalog).templates.find((t) => t.path === flags.template);
  if (!t) throw new UsageError('template not found; run gh-gate templates to see repository paths');
  let text = flags['template-values'] ?? '{}';
  const file = flags['template-values-file'];
  if (file !== undefined) {
    if (file !== '-' && (await stat(file)).size > 65536) throw new UsageError('template values exceed 64 KiB');
    text = file === '-' ? await readStdin(65536) : await readFile(file, 'utf8');
  }
  if (text.length > 65536) throw new UsageError('template values exceed 64 KiB');
  let raw;
  try { raw = JSON.parse(text); } catch { throw new UsageError('template values must be valid JSON'); }
  const answers = normalizeAnswers(t, raw), errors = templateErrors(t, answers);
  if (errors.length) throw new UsageError(`template needs attention: ${errors.join('; ')}`);
  const body = renderTemplateBody(t, answers);
  if (body.length > 65536) throw new UsageError('rendered template body exceeds 64 KiB');
  const selection: TemplateSelection = { path: t.path, revision: t.revision, answers };
  return { selection, body, definition: t };
}

async function templatesCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('templates'), 'templates');
  if (flags.help) { process.stdout.write('gh-gate templates issue|pr -R owner/repo\nRead repository-local definitions, field IDs, required fields and pinned revisions as JSON.\n'); return 0; }
  if (positional.length !== 1 || !['issue', 'pr'].includes(positional[0])) throw new UsageError('usage: gh-gate templates issue|pr -R owner/repo');
  const repo = await resolveRepo(flags.repo as string | undefined);
  const { status, json } = await call('GET', `/templates?repo=${encodeURIComponent(repo)}&kind=${positional[0]}`);
  if (status !== 200) throw new Error(json.error ?? `HTTP ${status}`);
  process.stdout.write(`${JSON.stringify(json, null, 2)}\n`); return 0;
}

// ---------- commands ----------

async function prCreate(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('pr.create'), 'pr create');
  if (flags.help) { process.stdout.write(PR_CREATE_HELP); return 0; }
  if (positional.length) throw new UsageError(`unexpected arguments: ${positional.join(' ')}`);

  const repo = await resolveRepo(flags.repo as string | undefined);
  let head = flags.head as string | undefined;
  let headRepo: string | undefined;
  if (head?.includes(':')) {
    const [owner, branch, extra] = head.split(':');
    const defaultRepo = `${owner}/${repo.split('/')[1]}`;
    if (extra !== undefined || !isSafeBranch(branch) || !REPO_RE.test(defaultRepo)) throw new UsageError('invalid --head: use owner:branch with a valid GitHub owner and branch');
    try { headRepo = validatePrHeadRepo(repo, flags['head-repo'] ?? defaultRepo); }
    catch (e) { throw new UsageError((e as Error).message); }
    if (headRepo.split('/')[0] !== owner.toLowerCase()) throw new UsageError('--head-repo owner must match the owner in --head');
    head = branch;
  } else if (flags['head-repo'] !== undefined) throw new UsageError('--head-repo requires --head owner:branch');
  if (flags['no-maintainer-edit'] && !headRepo) throw new UsageError('--no-maintainer-edit only applies to fork heads');
  if (!head) {
    head = (await gitOut(['symbolic-ref', '--quiet', '--short', 'HEAD'])) ?? undefined;
    if (!head) throw new UsageError('not on a branch (detached HEAD); pass --head <branch>');
  }
  let base = (flags.base as string | undefined) ?? '', headSha: string, baseSha: string | undefined;
  if (headRepo) {
    if (base && !isSafeBranch(base)) throw new UsageError('invalid base branch');
    const query = new URLSearchParams({ repo, headRepo, head, base });
    const { status, json } = await call('GET', `/pr-fork-pins?${query}`, undefined, { maxBytes: 8192, timeoutMs: 180_000, label: 'fork branch preflight' });
    if (status !== 200) throw new Error(`could not pin the fork PR branches: ${json.error ?? `HTTP ${status}`}`);
    if (typeof json?.base !== 'string' || !isSafeBranch(json.base) || (base && json.base !== base) || !SHA_RE.test(json.headSha ?? '') || !SHA_RE.test(json.baseSha ?? '')) {
      throw new Error('daemon returned invalid fork PR branch pins');
    }
    ({ headSha, baseSha, base } = json);
  } else {
    const localHead = await gitOut(['rev-parse', '--verify', '--quiet', `refs/heads/${head}^{commit}`]);
    if (!localHead) throw new UsageError(`no local branch "${head}"; create and commit on it first`);
    headSha = localHead;
  }

  const selected = await selectedTemplate(flags, repo, 'pr', headRepo);
  let title = (flags.title as string | undefined) ?? (selected?.definition.title || undefined);
  let body = selected?.body ?? (flags.body as string | undefined);
  if (flags['body-file'] !== undefined) {
    if (body !== undefined) throw new UsageError('specify only one of --body or --body-file');
    const f = flags['body-file'] as string;
    body = f === '-' ? await readStdin() : await readFile(f, 'utf8');
  }
  const fillMode = flags['fill-verbose'] ? 'verbose' : flags['fill-first'] ? 'first' : flags.fill ? 'fill' : null;
  if (fillMode) {
    const filled = await fillFromCommits(base, headSha, fillMode, head, baseSha);
    title ??= filled.title;
    body ??= filled.body;
  }
  if (!title || body === undefined) {
    throw new UsageError('gh-gate is non-interactive: pass --title and --body (or --body-file), or use --fill');
  }

  const fields: PrFields = {
    title,
    body,
    base,
    draft: Boolean(flags.draft),
    ...(flags['no-maintainer-edit'] ? { 'maintainer-can-modify': false } : {}),
    reviewers: (flags.reviewer as string[]) ?? [],
    assignees: (flags.assignee as string[]) ?? selected?.definition.assignees ?? [],
    labels: (flags.label as string[]) ?? selected?.definition.labels ?? [],
    milestone: (flags.milestone as string) ?? null,
    projects: (flags.project as string[]) ?? [],
  };
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => /^(NONO_|GH_GATE_AGENT|CLAUDE_CODE_ENTRYPOINT$|TERM_PROGRAM$|USER$)/.test(k)) as [string, string][]);
  const submission: PrCreateSubmission = {
    type: 'pr.create', repo, head, headSha, ...(headRepo ? { headRepo, baseSha } : {}), fields, ...(selected ? { template: selected.selection } : {}),
    agent: { cwd: process.cwd(), argv: ['gh-gate', 'pr', 'create', ...argv], pid: process.ppid, env },
  };

  if (flags['dry-run']) {
    process.stdout.write(`${JSON.stringify(submission, null, 2)}\n`);
    return 0;
  }

  const { status, json } = await postRequestWithRetry(submission);
  if (status !== 201) throw new Error(`request refused: ${json.error ?? `HTTP ${status}`}`);
  const id = json.id as string;
  const rule = await approvalRule(id, json);
  const target = `pull request ${repo}: ${headRepo ? `${headRepo}:` : ''}${head} -> ${json.base ?? (base || 'default branch')}`;
  process.stderr.write(rule ? `${NAME}: request ${id} ${approvedWithoutAsking(rule)} (${target}).\n` : `${NAME}: request ${id} sent for human approval (${target}).\n`);
  if (flags['no-wait']) return report(await submittedState(id, json, rule), Boolean(flags.json));
  if (!rule) sayWaiting(id);
  return waitFor(id, waitSeconds(), Boolean(flags.json));
}

function context(argv: string[]) {
  return { cwd: process.cwd(), argv: ['gh-gate', ...argv], pid: process.ppid, env: {} };
}

/**
 * The standing repository rule that approved a submitted request, from the submit response or
 * the first status read; null when the human must decide. A rule approval is announced instead of "sent".
 */
export async function approvalRule(id: string, submitted: { automaticApproval?: { ruleId: string } }): Promise<string | null> {
  if (submitted.automaticApproval?.ruleId) return submitted.automaticApproval.ruleId;
  // The daemon approves a matching rule right after it accepts the submission, so a few short
  // status reads cover that gap. Any other status ends the check at once.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const status = (await call('GET', `/requests/${id}`)).json;
      if (status?.automaticApproval?.ruleId) return status.automaticApproval.ruleId;
      if (status?.status !== 'pending') return null;
    } catch { return null; }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

/**
 * What --no-wait reports. The submit response can predate a rule's approval and still say pending,
 * which reads as waiting for a human: after a rule approval the state is read again.
 */
async function submittedState(id: string, submitted: any, rule: string | null): Promise<WaitResult> {
  if (!rule) return submitted;
  try {
    const { status, json } = await call('GET', `/requests/${id}`);
    if (status === 200) return json;
  } catch { /* the rule approval is known; the outcome is not yet */ }
  return { ...submitted, status: 'approved', automaticApproval: { ruleId: rule } };
}

async function secretSetCommand(argv: string[]): Promise<number> {
  const { name, options } = parseSecretSet(argv);
  if (options.help) {
    process.stdout.write(`gh-gate secret set NAME [-b|--body VALUE] [-a|--app actions|codespaces|dependabot] [-e|--env EXISTING_ENVIRONMENT] [-R|--repo OWNER/REPO] [--dry-run] [--no-wait] [--json]
${SECRET_SET_ENABLED ? 'Protected input; individual human approval required.' : `${SECRET_SET_UNAVAILABLE} The syntax below is a preview.`}
One explicit name. App defaults to actions; --env requires actions and an existing environment.
Without --body, read exact noninteractive UTF-8 stdin (48 KiB maximum), including empty values, NUL and trailing newlines.
--body exposes input in caller argv/shell history; prefer stdin. No file or shell evaluation.
Repository selection: --repo, GH_REPO, then origin remote, using caller permissions only.
The protected daemon gathers evidence, encrypts and performs the approved write with its own credentials.
The human can edit repository, name, app, environment and value independently before approval.
Approval creates or irreversibly replaces one secret. No environment creation, old-value readback, value diff, rollback or automatic replay.
--dry-run prints a fixed redacted description without reading stdin or submitting; while disabled it refuses the command.
--no-wait returns pending (exit ${EXIT_PENDING}); default waits for a decision. --json reports only redacted status, never input or human edits.
Unsupported: --env-file/-f batches, caller-only --no-store, --org/-o, --user/-u, --repos/-r, --visibility/-v, --no-repos-selected, --body-file, enterprise hosts and interactive prompting.
`);
    return 0;
  }
  // Disabled before input consumption and credential/network access until parent integration acceptance.
  if (!SECRET_SET_ENABLED) throw new UsageError(SECRET_SET_UNAVAILABLE);
  let repo: string;
  try { repo = await resolveRepo(options.repo as string | undefined); }
  catch { throw new UsageError('invalid or unavailable secret repository; supply owner/repo'); }
  const intent = secretIntent({ repo, name, app: options.app ?? 'actions', ...(options.env === undefined ? {} : { env: options.env }) });
  if (options['dry-run']) {
    delete options.body;
    process.stdout.write('Protected single-secret request; value omitted; GitHub evidence and effect require human review. Nothing submitted.\n'); return 0;
  }
  let bytes: Buffer | undefined;
  try {
    bytes = await secretInput(options.body as string | undefined, process.stdin, !!process.stdin.isTTY);
    delete options.body;
    const result = await submitSecret(intent, bytes);
    process.stderr.write(`${NAME}: request ${result.id} sent for individual human approval.\n`);
    if (options['no-wait']) return report(result, !!options.json);
    return waitFor(result.id, waitSeconds(), !!options.json);
  } finally { delete options.body; bytes?.fill(0); }
}

async function submitOperation(submission: unknown, flags: Record<string, any>, upstream?: UpstreamPlan): Promise<number> {
  if (flags['dry-run']) { process.stdout.write(`${JSON.stringify(submission, null, 2)}\n`); return 0; }
  const { status: st, json } = await postRequestWithRetry(submission);
  const twin = ['repo.read', 'project.read'].includes((submission as { type: string }).type) ? waitingTwin(st, json) : null;
  if (twin) {
    process.stderr.write(`${NAME}: the same read already waits for the human as ${twin}; waiting for it.\n`);
    return waitFor(twin, flags['no-wait'] ? 0 : waitSeconds(), Boolean(flags.json), undefined, typeof flags.jq === 'string' ? flags.jq : undefined);
  }
  if (st !== 201) {
    // GitHub answers 404 for a wrong number as well as for a repository it hides.
    const wrongNumber = /^[1-9]\d*$/.test(String((submission as { target?: unknown }).target)) && /\(HTTP 404\)/.test(String(json.error));
    throw new Error(`request refused: ${json.error ?? `HTTP ${st}`}${wrongNumber ? '. Check the number and the repository' : ''}`);
  }
  const rule = await approvalRule(json.id, json);
  if (!rule) sayLimited(json);
  process.stderr.write(rule ? `${NAME}: request ${json.id} ${approvedWithoutAsking(rule)}.\n` : `${NAME}: request ${json.id} sent for human approval.\n`);
  // Only api accepts --jq; it is applied to the approved read result locally.
  const jq = typeof flags.jq === 'string' ? flags.jq : undefined;
  if (flags['no-wait']) return report(await submittedState(json.id, json, rule), Boolean(flags.json), jq);
  if (!rule) sayWaiting(json.id);
  return waitFor(json.id, waitSeconds(), Boolean(flags.json), upstream, jq);
}

/** Bundle the pushed refs and, unless this is a dry run, stage the Git LFS objects they name. */
async function createPublication(repo: string, refs: string[], flags: Record<string, any>): Promise<{ bundle: string; prerequisite?: string }> {
  const bundle = await createBundle(refs);
  if (!flags['dry-run']) await stageLfs(repo, refs, bundle.prerequisite ? [bundle.prerequisite] : [], (text) => process.stderr.write(text));
  return bundle;
}

async function createBundle(refs: string[]): Promise<{ bundle: string; prerequisite?: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'gh-gate-bundle-'));
  try {
    const file = join(dir, 'objects.bundle');
    const args = ['bundle', 'create', file, ...refs];
    const base = await gitOut(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}']);
    let prerequisite: string | undefined;
    if (base) {
      let use = true;
      for (const ref of refs) {
        if (await gitOut(['rev-parse', `${ref}^{commit}`]) === base || (await run('git', ['merge-base', '--is-ancestor', base, ref])).code !== 0) use = false;
      }
      if (use) { args.push(`^${base}`); prerequisite = base; }
    }
    const result = await run('git', args);
    if (result.code !== 0) throw new Error(`cannot bundle commits: ${result.stderr}`);
    if ((await stat(file)).size > 32 * 1024 * 1024) throw new Error('git bundle exceeds 32 MiB; use a clone with an up-to-date origin/HEAD to send an incremental bundle');
    return { bundle: (await readFile(file)).toString('base64'), ...(prerequisite ? { prerequisite } : {}) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function pushCommand(type: 'git.push' | 'tag.push', argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs(type), type === 'tag.push' ? 'tag push' : 'push');
  if (flags.help) { process.stdout.write(`gh-gate ${type === 'git.push' ? 'push [branch] [-u|--set-upstream]' : 'tag push <tag>'} [-R owner/repo] [--force-with-lease] [--no-wait] [--dry-run] [--json]\nPublishes only the reviewed, pinned commit. Remote changes invalidate approval.\n${type === 'git.push' ? '--set-upstream configures local origin tracking only after completion; requires waiting and an exactly matching origin.\n' : ''}`); return 0; }
  if (flags['set-upstream'] && flags['no-wait']) throw new UsageError('--set-upstream cannot be combined with --no-wait; local setup requires this CLI to wait for a completed push');
  if (positional.length === 2 && isSafeBranch(positional[1]) && await gitOut(['config', '--get', `remote.${positional[0]}.url`]) !== null) {
    const exists = async (kind: 'heads' | 'tags') => await gitOut(['rev-parse', '--verify', '--quiet', `refs/${kind}/${positional[1]}`]) !== null;
    const tag = type === 'tag.push' || !await exists('heads') && await exists('tags');
    throw new UsageError(`Name only the ${tag ? 'tag' : 'branch'}, without the remote: gh-gate ${tag ? 'tag push' : 'push'} ${positional[1]}`);
  }
  if (positional.length > 1) throw new UsageError('supply one local branch or tag; arbitrary refspecs/remotes are not accepted');
  const target = positional[0] ?? (type === 'git.push' ? await gitOut(['symbolic-ref', '--quiet', '--short', 'HEAD']) : null);
  if (type === 'git.push' && !target) throw new UsageError('Run this inside a Git repository with a branch checked out, or name the branch: gh-gate push BRANCH');
  if (!target || !isSafeBranch(target)) throw new UsageError('a valid local branch or tag is required');
  if (await gitOut(['rev-parse', '--git-dir']) === null) throw new UsageError('Run this inside a Git repository');
  if (type === 'tag.push' && flags['force-with-lease']) throw new UsageError('tag replacement is not supported');
  const ref = `refs/${type === 'git.push' ? 'heads' : 'tags'}/${target}`;
  const headSha = await gitOut(['rev-parse', '--verify', '--quiet', `${ref}^{object}`]);
  if (!headSha) throw new UsageError(type === 'git.push' && await gitOut(['symbolic-ref', '--quiet', 'HEAD']) === ref ? `Branch ${target} has no commits yet`
    : `local ref does not exist: ${ref}${type === 'git.push' && await gitOut(['rev-parse', '--verify', '--quiet', `refs/tags/${target}`]) !== null ? `. For the tag use: gh-gate tag push ${target}` : ''}`);
  const fields = type === 'git.push' ? { 'force-with-lease': Boolean(flags['force-with-lease']) } : {};
  const repo = await resolveRepo(flags.repo as string | undefined);
  const upstream = flags['set-upstream'] ? await prepareUpstream(repo, target, headSha) : undefined;
  const bundle = await createPublication(repo, [ref], flags);
  return submitOperation({ type, repo, target, fields, headSha, ...bundle, agent: context([type === 'git.push' ? 'push' : 'tag', ...(type === 'tag.push' ? ['push'] : []), ...argv]) }, flags, upstream);
}

async function releaseUpload(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('release.upload'), 'release upload');
  if (flags.help) { process.stdout.write('gh-gate release upload <tag> <file[#label]>... [--clobber] [-R owner/repo] [--no-wait] [--json]\nUploads the pinned bytes you review. Up to 10 assets, 32 MiB total. Clobber deletes existing assets before upload; upload failure can lose originals. Every field and retained byte selection is editable in human review.\n'); return 0; }
  if (positional.length < 2 || positional.length > 11) throw new UsageError('provide a tag and 1-10 files');
  const [target, ...files] = positional; const assets: { name: string; label: string; data: string }[] = []; let total = 0;
  for (const argument of files) {
    const { path: file, label } = uploadFileArgument(argument);
    const info = await stat(file);
    if (!info.isFile()) throw new UsageError('release assets must be regular files');
    const size = info.size; total += size;
    if (total > 32 * 1024 * 1024) throw new UsageError('assets must total at most 32 MiB');
    const data = await readFile(file);
    if (data.length !== size) throw new UsageError('release asset changed while reading; retry with stable files');
    assets.push({ name: canonicalUploadName(basename(file)), label, data: data.toString('base64') });
  }
  const fields = flags.clobber === undefined ? {} : { clobber: flags.clobber };
  validateOperation('release.upload', target, fields);
  const repo = await resolveRepo(flags.repo as string | undefined);
  return submitOperation({ type: 'release.upload', repo, target, fields, assets, agent: context(['release', 'upload', ...argv]) }, flags);
}

async function stackCommand(type: 'stack.create' | 'stack.sync', argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs(type), type === 'stack.sync' ? 'stack sync' : 'stack create');
  if (flags.help) { process.stdout.write(`gh-gate ${type.replace('.', ' ')} --file plan.json [-R owner/repo] [--force-with-lease] [--no-wait] [--json]\nPlan: {"base":"main","branches":[{"head":"feature/one","title":"First","body":"Description","draft":true${type === 'stack.sync' ? ',"number":1' : ''}}]}\nLocal branches must contain each preceding layer. Review covers the push and each PR change.\n`); return 0; }
  if (positional.length || !flags.file) throw new UsageError('provide --file plan.json');
  const text = flags.file === '-' ? await readStdin() : await readFile(String(flags.file), 'utf8');
  const plan = parseNewStack(text, type === 'stack.sync');
  const refs: { ref: string; sha: string }[] = [];
  for (const b of plan.branches) {
    const ref = `refs/heads/${b.head}`; const sha = await gitOut(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!sha) throw new UsageError(`local branch is missing: ${b.head}`);
    refs.push({ ref, sha });
  }
  const repo = await resolveRepo(flags.repo as string | undefined);
  return submitOperation({ type, repo, target: '', fields: { plan: JSON.stringify(plan, null, 2), 'force-with-lease': Boolean(flags['force-with-lease']) }, refs, ...await createPublication(repo, refs.map((r) => r.ref), flags), agent: context([type.replace('.', ' '), ...argv]) }, flags);
}

/**
 * pr checks, run list and run view: plain gh when the agent's own login can read the
 * repository; otherwise the same command built from gated repository reads.
 */
const READS_THROUGH_GATE = 'reading through the gate. Public repositories need no approval; others ask the human, unless they are allowed';
const noLoginHere = (repo: string) => `${NAME}: no working GitHub login here; ${READS_THROUGH_GATE} (${repo}).\n`;
/** A limit that is why a read of a public repository has to ask. */
const limitSaid = new Set<string>();
function sayLimited(json: any): void {
  if (limitSaid.has(json?.id) || (json?.publicReadStopped === undefined && json?.publicReadLimitedUntil === undefined)) return;
  limitSaid.add(json.id);
  if (typeof json?.publicReadStopped === 'string') { process.stderr.write(`${NAME}: gh-gate does not read this public repository without asking: ${json.publicReadStopped}.\n`); return; }
  if (typeof json?.publicReadLimitedUntil !== 'string' || !Number.isFinite(Date.parse(json.publicReadLimitedUntil))) return;
  process.stderr.write(`${NAME}: GitHub allows gh-gate 60 API reads an hour without a login, and they are used up until ${new Date(json.publicReadLimitedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}, so this read asks the human. For files and history, gh-gate clone and gh-gate fetch have no such limit.\n`);
}

/** A command that only passes on to gh. Without a login it ends by naming the read gh-gate has instead. */
async function nativeWithHint(argv: string[]): Promise<number> {
  let code: number;
  try { code = await runNativeCommand(argv); }
  catch (e) {
    // Without gh the read gh-gate has instead still works.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || NATIVE_LOCAL_GROUPS.some((group) => argv[0] === group)) throw e;
    process.stderr.write(`${NAME}: gh is not installed here (ENOENT); ${withoutLoginHint(argv, await resolveRepo(undefined).catch(() => null))}\n`);
    return 1;
  }
  // gh auth, config, alias and extensions are the caller's own business.
  if (NATIVE_LOCAL_GROUPS.some((group) => argv[0] === group)) return code;
  // 4 is gh's "needs a login". A dead login fails with 1, like much else, so GitHub is asked: this call costs no rate limit.
  if (code !== 4) {
    if (code !== 1) return code;
    const asked = await run('gh', ['api', '--include', '--hostname', 'github.com', 'rate_limit'], { timeoutMs: 10_000, maxStdout: 64 * 1024 });
    // 60 an hour is what GitHub gives a request without a login: gh has one but cannot reach it.
    if (!hasNoLogin(asked) && !(asked.code === 0 && /^x-ratelimit-limit: 60\s*$/im.test(asked.stdout))) return code;
  }
  process.stderr.write(`${NAME}: ${withoutLoginHint(argv, await resolveRepo(undefined).catch(() => null))}\n`);
  return code;
}

async function ciReadCommand(command: Parameters<typeof gatedCiCommand>[0], argv: string[]): Promise<number> {
  const rest = argv.slice(2);
  if (rest.some(a => a === '--help' || a === '-h')) { await runNativeCommand(argv); process.stdout.write(`\n${CI_HELP}`); return 0; }
  // Only -R is read here, so plain gh still gets every flag it supports.
  const at = rest.findIndex(a => a === '-R' || a === '--repo' || a.startsWith('--repo=') || (a.startsWith('-R') && a.length > 2));
  const named = at < 0 ? undefined : rest[at].includes('=') ? rest[at].split('=').slice(1).join('=') : rest[at].length > 2 && !rest[at].startsWith('--') ? rest[at].slice(2) : rest[at + 1];
  let repo: string;
  try { repo = await resolveRepo(named); } catch { return runNativeCommand(argv); }
  // Only a 403/404 on the repository itself reads through the gate; any other probe failure
  // (offline, rate limit, an unexpected response) leaves the command to plain gh.
  let direct: Awaited<ReturnType<typeof directRepositoryRead>>;
  try { direct = await directRepositoryRead(`repos/${repo}`); } catch { return runNativeCommand(argv); }
  if (direct.accessible) return runNativeCommand(argv);
  process.stderr.write(direct.noLogin ? noLoginHere(repo) : `${NAME}: direct GitHub access unavailable for ${repo}; ${READS_THROUGH_GATE}.\n`);
  return gatedCiCommand(command, rest, {
    repo, parse: parseFlags, jq: applyJq,
    out: text => { process.stdout.write(text); }, err: text => { process.stderr.write(`${text}`); },
    branch: () => gitOut(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    read: path => gatedRead(repo, path),
  });
}

/** The request that already waits for exactly this read: another agent, or this one a moment ago, sent it. */
const waitingTwin = (status: number, json: any): string | null => status === 409 ? /identical request \(([0-9a-f]{12})\)/.exec(String(json?.error ?? ''))?.[1] ?? null : null;

/** One repository GET through the gate, waiting for approval; returns the result instead of printing it. */
async function gatedRead(repo: string, target: string): Promise<any> {
  const { path } = repositoryRead(target, repo);
  const { status, json } = await postRequestWithRetry({ type: 'repo.read', repo, target: path, fields: { paginate: false }, agent: context(['api', path]) });
  const twin = waitingTwin(status, json), id: string = twin ?? json.id;
  if (status !== 201 && !twin) throw new Error(`read request refused: ${json.error ?? `HTTP ${status}`}`);
  const rule = twin ? null : await approvalRule(id, json);
  if (!rule) sayLimited(json);
  process.stderr.write(rule ? `${NAME}: read ${id} (${path}) ${approvedWithoutAsking(rule)}.\n` : twin ? `${NAME}: the same read (${path}) already waits for the human as ${id}; waiting for it.\n` : `${NAME}: read ${id} (${path}) sent for human approval; waiting...\n`);
  const result = await awaitDecision(id, waitSeconds());
  if (result.status !== 'done') throw new Error(`read request ${id} ${result.status}${result.error ? `: ${result.error}` : ''}`);
  if (!Object.hasOwn(result, 'readResult')) throw new Error('running daemon did not return the approved read result; update the installed app');
  return result.readResult;
}

async function readCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('api'), 'api');
  if (flags.help) {
    process.stdout.write('gh-gate api repos/owner/repository[/resource] [--paginate] [--jq expr|-q expr] [--no-wait] [--dry-run]\nNeeds no GitHub login here. Public repositories are read without asking; private ones ask the human, unless the human allows them.\nReturns JSON; repos/O/R/actions/jobs/ID/logs returns the plain-text job log (its last 4 MiB when longer). No write methods, headers, GraphQL, arbitrary URLs or input files.\nThe human can approve once or always allow reading that repository; Settings also has a switch for all repositories.\nPagination follows GitHub next-page links until the last page, combining array pages and printing object pages separately like gh api. A read through gh-gate ends at 100 pages, 64 MiB or 10 minutes.\n--jq/-q filters the JSON result locally with the jq binary on PATH, printing raw strings like gh api --jq.\njq must be installed (brew install jq); a missing jq or bad expression fails before anything is submitted.\nThe filter never leaves this machine: it is not sent to the daemon or GitHub.\n');
    return 0;
  }
  if (positional.length !== 1) throw new UsageError('supply one repository API path; see gh-gate api --help');
  const jq = typeof flags.jq === 'string' ? flags.jq : undefined;
  if (jq !== undefined) jqCheck(jq);
  const { repo, path } = repositoryRead(positional[0]);
  assertReadOptions(path, Boolean(flags.paginate));
  if (jq !== undefined && isJobLogRead(path)) throw new UsageError('a job log is plain text; --jq applies only to JSON');
  const payload = { type: 'repo.read', repo, target: path, fields: { paginate: Boolean(flags.paginate) }, agent: context(['api', ...argv]) };
  if (flags['dry-run']) { process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`); return 0; }
  const direct = await directRepositoryRead(path, Boolean(flags.paginate));
  if (direct.accessible) {
    const text = readOutput(direct.data, Boolean(flags.paginate));
    process.stdout.write(jq === undefined ? text : applyJq(text, jq));
    return 0;
  }
  process.stderr.write(direct.noLogin ? noLoginHere(repo) : `${NAME}: direct GitHub access unavailable for ${repo}; requesting a read through the gate. A 404 may also mean the resource does not exist.\n`);
  return submitOperation(payload, flags);
}

const FETCH_HELP = `gh-gate fetch [<remote>] [<ref>...] [--tags|--no-tags] [--prune] [-R owner/repo] [--no-wait] [--dry-run] [--json]
gh-gate fetch [<remote>] [<ref>...] --apply <request-id>

Runs plain \`git fetch\` first with your own credentials and network. Only an access failure
(authentication refused, repository not found or unreadable, network blocked) requests a
read-only fetch through gh-gate, which the human approves once or always for the repository.
After approval the daemon transfers a git bundle over the gh-gate socket and this command
updates refs/remotes/<remote>/* (forced, like git's default refspec), tags and FETCH_HEAD.

Refs: branch names, refs/heads/<branch>, refs/tags/<tag> or "tag <name>", optional leading +.
No refs: all branches and all tags (--no-tags: branches only). --tags adds all tags.
--prune removes remote-tracking branches deleted on GitHub (tags are never pruned).
-R names the GitHub repository when the remote URL does not (default: from the remote URL).
--no-wait submits and exits ${EXIT_PENDING}; after approval rerun with the same arguments and --apply <id>.
Bundles up to 4 GiB (8 GiB stored in total); a completed bundle stays downloadable for one hour.
--apply needs the GitHub repository (remote URL or -R) and refuses another repository's result. Retrying is safe.
`;

const PULL_HELP = `gh-gate pull [<remote>] [<branch>] [--ff-only|--ff|--no-ff|--rebase] [-R owner/repo] [--dry-run] [--json]

Fetches one branch like \`gh-gate fetch <remote> <branch>\` (plain git first, gated read
fallback only on access failure), then integrates refs/remotes/<remote>/<branch> locally:
fast-forward only by default; --rebase rebases, --no-ff always merges, --ff merges when needed.
Without arguments the current branch's upstream is used. Integration is plain local git.
`;

const CLONE_HELP = `gh-gate clone owner/repo [<dir>] [--dry-run] [--json]

Runs plain \`git clone https://github.com/owner/repo.git\` first. Only an access failure
requests a read-only fetch of all branches and tags through gh-gate. The new repository has
origin set to the normal GitHub URL and the default branch checked out with tracking.
`;

/** Direct-first transfer with a gated repo.fetch fallback. Returns the decision when gated. */
async function gatedFetch(plan: FetchPlan, flags: Record<string, any>, argv: string[], opts: { skipDirect?: boolean; applyWith?: (command: string) => string } = {}): Promise<{ code: number; result?: WaitResult }> {
  if (!opts.skipDirect) {
    const direct = await directGit(plan.directArgs, plan.cwd);
    if (direct === 'ok') return { code: 0 };
    if (direct === 'timeout') return { code: 1 };
    if (direct === 'failed') { process.stderr.write(`${NAME}: git fetch failed for a reason other than access; no gate fallback was requested.\n`); return { code: 1 }; }
  }
  if (!plan.repo) throw new UsageError(plan.unknown);
  const payload = fetchPayload(plan, await localHaves(plan.cwd, plan.remote), argv);
  const { status, json } = await postRequestWithRetry(payload);
  const twin = waitingTwin(status, json);
  if (status !== 201 && !twin) throw new Error(`request refused: ${json.error ?? `HTTP ${status}`}`);
  const id: string = twin ?? json.id;
  const apply = (opts.applyWith ?? ((command) => command))(`gh-gate fetch ${plan.applyArgs.join(' ')} --apply ${id}`);
  const hint = `${NAME}: after approval apply it with: ${apply}\n`;
  const rule = twin ? null : await approvalRule(id, json);
  if (!rule) sayLimited(json);
  const target = `read-only fetch of ${plan.refs.map(describeFetchRef).join(', ')} from ${plan.repo}`;
  process.stderr.write(twin ? `${NAME}: an identical fetch request ${id} is already waiting; waiting for it.\n`
    : rule ? `${NAME}: request ${id} ${approvedWithoutAsking(rule)} (${target}).\n`
      : `${NAME}: request ${id} sent for human approval (${target}).\n`);
  if (flags['no-wait']) {
    const state = twin ? { id, status: 'pending' as const, url: null, edited: false, rejectReason: null, error: null } : await submittedState(id, json, rule);
    const code = report(state, Boolean(flags.json));
    // After a rule approval nothing waits for approval; a fetch that failed has nothing to apply.
    if (!rule || state.status === 'pending') process.stderr.write(hint);
    else if (state.status === 'done' || state.status === 'approved') process.stderr.write(`${NAME}: ${state.status === 'done' ? '' : 'once it has completed, '}apply it with: gh-gate fetch ${plan.applyArgs.join(' ')} --apply ${id}\n`);
    return { code };
  }
  if (!rule) sayWaiting(id, `After approval apply it with: ${apply}`);
  return finishFetch(plan, await awaitDecision(id, waitSeconds()), flags, hint);
}

async function finishFetch(plan: FetchPlan, w: WaitResult, flags: Record<string, any>, hint: string): Promise<{ code: number; result?: WaitResult }> {
  if (w.status !== 'done') {
    const code = report(w, Boolean(flags.json));
    if (code === EXIT_PENDING) process.stderr.write(hint);
    return { code, result: w };
  }
  const { code, result } = await applyFetch(plan, w);
  if (code === 0) await receiveLfs(plan.cwd, w.id, result.lfs, (text) => process.stderr.write(text));
  if (code === 0) {
    process.stderr.write(`${NAME}: applied gated fetch ${w.id} from ${w.repo} (${fetchSummary(w)}).\n`);
    const head = w.fetchResult?.head;
    if (flags.apply !== undefined && head && await gitOut(['-C', plan.cwd, 'rev-parse', '--verify', '--quiet', 'HEAD']) === null) process.stderr.write(`${NAME}: nothing is checked out yet. The default branch is ${head}: git switch ${shellWord(head)}\n`);
    if (flags.json) process.stdout.write(`${JSON.stringify(w)}\n`);
  }
  return { code, result: w };
}

async function fetchCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('fetch'), 'fetch');
  if (flags.help) { process.stdout.write(FETCH_HELP); return 0; }
  const [remote, ...refspecs] = positional;
  const plan = await planFetch({ cwd: process.cwd(), remote, refspecs, tags: Boolean(flags.tags), noTags: Boolean(flags['no-tags']), prune: Boolean(flags.prune), repo: flags.repo as string | undefined });
  if (flags.apply !== undefined) {
    const id = String(flags.apply);
    if (!/^[0-9a-f]{12}$/.test(id)) throw new UsageError(`invalid request ID: ${id}. An ID has 12 characters, such as 3f9a1c2b7d40; gh-gate list shows the open ones`);
    if (flags['no-wait'] || flags['dry-run']) throw new UsageError('--apply cannot be combined with --no-wait or --dry-run');
    if (!plan.repo) throw new UsageError(plan.unknown);
    return (await finishFetch(plan, await awaitDecision(id, waitSeconds()), flags, `${NAME}: apply it later with: gh-gate fetch ${plan.applyArgs.join(' ')} --apply ${id}\n`)).code;
  }
  if (flags['dry-run']) {
    if (!plan.repo) throw new UsageError(plan.unknown);
    process.stdout.write(`${JSON.stringify(fetchPayload(plan, await localHaves(plan.cwd, plan.remote), ['fetch', ...argv]), null, 2)}\n`);
    return 0;
  }
  return (await gatedFetch(plan, flags, ['fetch', ...argv])).code;
}

/** Local integration git arguments for the selected pull mode; shared by the run and its pending hint. */
export function pullIntegrationArgs(flags: Record<string, unknown>, target: string): string[] {
  return flags.rebase ? ['rebase', target] : flags['no-ff'] ? ['merge', '--no-ff', '--no-edit', target] : flags.ff ? ['merge', '--no-edit', target] : ['merge', '--ff-only', target];
}

async function pullCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('pull'), 'pull');
  if (flags.help) { process.stdout.write(PULL_HELP); return 0; }
  const modes = ['ff-only', 'ff', 'no-ff', 'rebase'].filter((k) => flags[k]);
  if (modes.length > 1) throw new UsageError('choose one of --ff-only, --ff, --no-ff and --rebase');
  if (positional.length > 2) throw new UsageError('usage: gh-gate pull [<remote>] [<branch>]; one branch only');
  const cwd = process.cwd();
  // Not --short: it prints heads/<name> when a tag of the same name exists.
  const head = await gitOut(['symbolic-ref', '--quiet', 'HEAD']);
  const current = head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null;
  if (!current) throw new UsageError('not on a branch (detached HEAD); check out the branch to update first');
  let remote = positional[0], branch = positional[1];
  if (branch === undefined) {
    const configured = await gitOut(['config', '--get', `branch.${current}.remote`]);
    const merge = await gitOut(['config', '--get', `branch.${current}.merge`]);
    remote ??= configured ?? 'origin';
    if (!merge?.startsWith('refs/heads/') || (configured ?? 'origin') !== remote) {
      throw new UsageError(`no tracking information for branch ${current} on remote ${remote}; use gh-gate pull <remote> <branch>`);
    }
    branch = merge.slice('refs/heads/'.length);
  }
  if (!isSafeBranch(branch) || branch.startsWith('refs/')) throw new UsageError(`invalid branch: ${branch}`);
  const plan = await planFetch({ cwd, remote, refspecs: [branch], repo: flags.repo as string | undefined });
  if (flags['dry-run']) {
    if (!plan.repo) throw new UsageError(plan.unknown);
    process.stdout.write(`${JSON.stringify(fetchPayload(plan, await localHaves(cwd, plan.remote), ['pull', ...argv]), null, 2)}\n`);
    return 0;
  }
  const target = `refs/remotes/${plan.remote}/${branch}`;
  const fetched = await gatedFetch(plan, { ...flags, 'no-wait': false }, ['pull', ...argv]);
  if (fetched.code !== 0) {
    if (fetched.code === EXIT_PENDING) process.stderr.write(`${NAME}: then integrate locally with: git ${pullIntegrationArgs(flags, target).join(' ')}\n`);
    return fetched.code;
  }
  if (!await gitOut(['rev-parse', '--verify', '--quiet', `${target}^{commit}`])) throw new Error(`${target} is missing after the fetch; check the remote's fetch refspec`);
  const args = pullIntegrationArgs(flags, target);
  const code = await gitPass(args, cwd);
  if (code !== 0 && args[1] === '--ff-only') process.stderr.write(`${NAME}: not a fast-forward. The fetch succeeded; integrate with gh-gate pull --rebase or --no-ff, or with git yourself.\n`);
  return code;
}

/** One word for a shell, quoted only when it has to be. */
const shellWord = (text: string) => /^[\w./@%+,:=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

async function cloneCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('clone'), 'clone');
  if (flags.help) { process.stdout.write(CLONE_HELP); return 0; }
  if (positional.length < 1 || positional.length > 2) throw new UsageError('usage: gh-gate clone owner/repo [<dir>]');
  const repo = normalizeRepo(positional[0]);
  // Like git clone, the default directory keeps the repository name as typed.
  const name = positional[1] ?? positional[0].trim().replace(/\/$/, '').replace(/\.git$/, '').split('/').at(-1)!;
  const dir = resolvePath(name);
  const existed = existsSync(dir);
  if (existed && readdirSync(dir).length) throw new UsageError(`destination path '${name}' already exists and is not an empty directory`);
  const url = `https://github.com/${repo}.git`;
  const refs = ['refs/heads/*', 'refs/tags/*'];
  if (flags['dry-run']) {
    process.stdout.write(`${JSON.stringify({ type: 'repo.fetch', repo, target: '', fields: { refs, haves: [] }, agent: { cwd: dir, argv: ['gh-gate', 'clone', ...argv], pid: process.ppid, env: {} } }, null, 2)}\n`);
    return 0;
  }
  const direct = await directGit(['clone', '--', url, dir], process.cwd());
  if (direct === 'ok') return 0;
  if (direct === 'timeout') return 1;
  if (direct === 'failed') { process.stderr.write(`${NAME}: git clone failed for a reason other than access; no gate fallback was requested.\n`); return 1; }
  await mkdir(dir, { recursive: true });
  let code = 1;
  try {
    if (await gitPass(['init', '--quiet', dir], process.cwd()) !== 0 || await gitPass(['remote', 'add', 'origin', url], dir) !== 0) throw new Error('could not initialize the new repository');
    const plan = await planFetch({ cwd: dir, refspecs: [] });
    const fetched = await gatedFetch(plan, { ...flags, 'no-wait': false }, ['clone', ...argv], { skipDirect: true, applyWith: (command) => `cd ${shellWord(name)} && ${command} && git switch BRANCH` });
    code = fetched.code;
    if (code === EXIT_PENDING) process.stderr.write(`${NAME}: the empty repository was kept at ${dir}. BRANCH is its default branch, such as main.\n`);
    if (code !== 0) return code;
    const head = fetched.result?.fetchResult?.head;
    if (!head) { process.stderr.write(`${NAME}: cloned ${repo}, but the remote default branch is unknown; check out a branch yourself.\n`); return 0; }
    if (!await gitOut(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${head}^{commit}`])
      || await gitPass(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${head}`], dir) !== 0) {
      process.stderr.write(`${NAME}: cloned ${repo}, but refs/remotes/origin/${head} could not be set up as the default branch; check out a branch yourself.\n`);
      return 0;
    }
    code = await gitPass(['checkout', '--quiet', '-b', head, '--track', `origin/${head}`], dir);
    return code;
  } finally {
    // Like git clone: a failed clone leaves no repository behind. A pending one is kept.
    if (code !== 0 && code !== EXIT_PENDING) await rm(existed ? join(dir, '.git') : dir, { recursive: true, force: true });
  }
}

const REPO_CREATE_HELP = `gh-gate repo create: request a new GitHub repository (needs human approval).

USAGE
  gh-gate repo create <name|owner/name> --public|--private|--internal [flags]

Flags mirror \`gh repo create\`. Without an owner the repository is created in the approving
human's account. The human can change the owner, name and settings before approving.
Names keep letters, digits, ".", "-" and "_"; GitHub turns other characters into "-".
Automatic approval rules never apply. The owner/name must be allowed by the human's repository
allowlist (an exact entry or owner/*); the new repository is not added to any list.

FLAGS
      --public                 Make the new repository public
      --private                Make the new repository private
      --internal               Make the new repository internal (organizations only)
  -d, --description string     Description of the repository
  -h, --homepage URL           Repository home page URL
      --add-readme             Add a README file
  -g, --gitignore string       .gitignore template (for example Node)
  -l, --license string         License key (for example mit)
      --disable-issues         Disable issues
      --disable-wiki           Disable the wiki
  -p, --template owner/repo    Create from a template repository
      --include-all-branches   Include all branches from the template
      --no-wait                Submit and exit with code ${EXIT_PENDING} without waiting
      --dry-run                Print the request that would be sent, do not send it
      --json                   Print the decision as JSON
      --help                   Show this help

Not supported: --clone, --source, --push, --remote, --team. Clone and push separately afterwards.
`;

const REPO_EDIT_HELP = `gh-gate repo edit: request a change to repository settings (needs human approval).

USAGE
  gh-gate repo edit [<owner/repo>] [flags]

Flags mirror \`gh repo edit\`. The repository is the positional argument, -R/--repo, or the origin remote.
Topics must already be lowercase letters, digits and hyphens (at most 50 characters, 20 per repository);
gh-gate rejects other values rather than changing them. Adding a topic the repository has, or removing one it
lacks, changes nothing. The human sees the current description and topics and can edit the request.
A default-branch change does not retarget open pull requests. Automatic approval rules never apply.

FLAGS
  -d, --description string     New description (single line; "" clears it)
      --add-topic topics       Add topics (repeatable or comma-separated)
      --remove-topic topics    Remove topics (repeatable or comma-separated)
      --default-branch name    Make an existing branch the default branch
  -R, --repo owner/repo        Repository (default: from the origin remote)
      --no-wait                Submit and exit with code ${EXIT_PENDING} without waiting
      --dry-run                Print the request that would be sent, do not send it
      --json                   Print the decision as JSON
      --help                   Show this help

Additional settings (booleans accept =false):
${OPERATIONS['repo.edit'].fields.filter(f => !['description', 'add-topic', 'remove-topic', 'default-branch', VISIBILITY_ACK].includes(f.key)).map(f => `  --${f.key}  ${f.label}${f.choices ? ': ' + f.choices.join(', ') : ''}`).join('\n')}
A visibility change needs no acknowledgement from you: the human ticks the visibility acknowledgement on the
approval page. --accept-visibility-change-consequences is accepted for gh compatibility and ignored. Squash message defaults require --enable-squash-merge.
-h is --homepage; use --help for help. Settings require a readable current value and individual approval. Read current values with gh-gate api repos/owner/repo
`;

/** gh repo edit settings that gh-gate does not offer; named here so the error says so instead of "unknown flag". */
const GH_REPO_EDIT_ONLY = new Set(['interactive']);

/** Parse gh repo edit style arguments into a validated submission. Exported for tests. */
export async function repoEditSubmission(argv: string[]): Promise<{ submission: Record<string, unknown>; flags: Record<string, any> }> {
  // Only flag positions are checked: the value of a value-taking flag (for example -d "--visibility") is text.
  const takesValue = new Set(cliFlagSpecs('repo.edit').filter((f) => f.kind !== 'bool').flatMap((f) => [`--${f.long}`, ...(f.short ? [`-${f.short}`] : [])]));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (takesValue.has(a)) { i++; continue; }
    const name = a.startsWith('--') ? a.slice(2).split('=')[0] : /^-[hi]/.test(a) ? ({ h: 'homepage', i: 'interactive' } as Record<string, string>)[a[1]] : null;
    if (name && GH_REPO_EDIT_ONLY.has(name)) throw new UsageError(`gh-gate repo edit does not support --${name}; use explicit setting flags (see gh-gate repo edit --help)`);
  }
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('repo.edit'), 'repo edit');
  if (positional.length > 1) throw new UsageError('provide at most one repository (owner/repo)');
  if (positional.length && flags.repo !== undefined && (await resolveRepo(positional[0])) !== (await resolveRepo(String(flags.repo)))) throw new UsageError('the repository argument and --repo name different repositories');
  const repo = await resolveRepo((positional[0] ?? flags.repo) as string | undefined);
  const fields: OperationFields = {};
  for (const { key } of OPERATIONS['repo.edit'].fields) if (flags[key] !== undefined) fields[key] = flags[key] as string | string[];
  // The acknowledgement is the human's: accepted for gh compatibility, dropped before validation, never sent.
  let valid;
  try { valid = validateOperation('repo.edit', '', withoutSubmittedVisibilityAcknowledgement('repo.edit', fields)); } catch (e) { throw new UsageError((e as Error).message); }
  return { submission: { type: 'repo.edit', repo, ...valid, agent: context(['repo', 'edit', ...argv]) }, flags };
}

async function repoAdminCommand(type: string, argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs(type), type.split('.').join(' '));
  if (flags.help) {
    process.stdout.write(`gh-gate ${type.split('.').join(' ')} ${type === 'repo.rename' ? '<new-name> [-R owner/repo]' : type === 'repo.autolink.create' ? '<keyPrefix> <urlTemplate>' : type === 'repo.deploy-key.add' ? '<public-key-file>' : type.includes('autolink') || type.includes('deploy-key') ? '<id>' : '[owner/repo]'} [flags]\n${OPERATIONS[type].title}. Every action requires human approval; --yes does not bypass it.\n${type === 'repo.rename' ? 'An explicit new name is required; edit it in the approval page. Local Git remotes stay unchanged.\n' : ''}${type === 'repo.delete' ? 'The human types the full owner/repository name on the approval page to confirm; nothing you send can fill it in.\n' : ''}${cliFlagSpecs(type).map(f => '  --' + f.long).join('\n')}\n`); return 0;
  }
  const fields: OperationFields = {};
  const lifecycle = ['repo.archive', 'repo.unarchive', 'repo.delete'].includes(type);
  if (positional.length !== (lifecycle ? Math.min(positional.length, 1) : type === 'repo.autolink.create' ? 2 : 1)) throw new UsageError('invalid positional arguments; see --help');
  const repo = await resolveRepo(lifecycle ? positional[0] ?? flags.repo as string | undefined : flags.repo as string | undefined);
  if (lifecycle && positional[0] && flags.repo !== undefined && repo !== await resolveRepo(String(flags.repo))) throw new UsageError('repository argument and --repo name different repositories');
  if (type === 'repo.rename') fields['new-name'] = positional[0];
  if (type === 'repo.autolink.create') Object.assign(fields, { 'key-prefix': positional[0], 'url-template': positional[1], numeric: flags.numeric ?? false });
  if (type === 'repo.deploy-key.add') {
    fields.key = (await readBoundedUtf8Input(positional[0], 16384)).replace(/\r?\n$/, '');
    if (flags.title !== undefined) fields.title = String(flags.title);
    fields['allow-write'] = flags['allow-write'] ?? false;
  }
  if (!lifecycle && type.endsWith('.delete')) {
    if (!/^[1-9]\d{0,9}$/.test(positional[0])) throw new UsageError('resource ID must be a positive integer');
    fields.id = Number(positional[0]);
  }
  const valid = validateOperation(type, '', fields);
  return submitOperation({ type, repo, ...valid, agent: context([...type.split('.'), ...argv]) }, flags);
}

async function variableCommand(type: string, argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs(type), type.replace('.', ' '));
  if (flags.help && type === 'secret.delete') { process.stdout.write('gh-gate secret delete <name> [-e environment] [-a actions|codespaces|dependabot] [-R owner/repo] [--dry-run] [--no-wait] [--json]\nReview secret name, app, scope and timestamps before deletion. Secret plaintext cannot be retrieved or restored. Organization/user scope is deferred.\n'); return 0; }
  if (flags.help) {
    process.stdout.write(`gh-gate ${type.replace('.', ' ')} <name> [-e|--env environment] [-R owner/repo]${type === 'variable.set' ? ' [-b|--body value | --body-file file|-]' : ''} [--dry-run] [--no-wait] [--json]\nRepository/environment Actions variables only. Name, environment and value are editable before approval. Values are plaintext, not secrets.\n${type === 'variable.set' ? 'Without --body or --body-file, read the value from stdin (noninteractive only). Bulk --env-file and organization scope are not implemented.\n' : ''}`);
    return 0;
  }
  if (positional.length !== 1) throw new UsageError(`provide one ${type === 'secret.delete' ? 'secret' : 'variable'} name`);
  const fields: OperationFields = { name: positional[0], ...(flags.env !== undefined ? { env: String(flags.env) } : {}) };
  if (type === 'variable.set') {
    if (flags.body !== undefined && flags['body-file'] !== undefined) throw new UsageError('use one of --body and --body-file');
    if (flags.body !== undefined) fields.body = String(flags.body);
    else {
      if (flags['body-file'] === undefined && process.stdin.isTTY) throw new UsageError('provide --body, --body-file or piped stdin');
      fields.body = await readBoundedUtf8Input(String(flags['body-file'] ?? '-'), 48 * 1024);
    }
  }
  if (type === 'secret.delete' && flags.app !== undefined) fields.app = String(flags.app);
  const valid = validateOperation(type, '', fields), repo = await resolveRepo(flags.repo as string | undefined);
  return submitOperation({ type, repo, ...valid, agent: context([...type.split('.'), ...argv]) }, flags);
}

async function repoEditCommand(argv: string[]): Promise<number> {
  if (argv.includes('--help')) { process.stdout.write(REPO_EDIT_HELP); return 0; }
  const { submission, flags } = await repoEditSubmission(argv);
  return submitOperation(submission, flags);
}

/** Parse gh repo create style arguments into a validated submission. Exported for tests. */
export function repoCreateSubmission(argv: string[]): { submission: Record<string, unknown>; normalizedFrom: string | null } {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('repo.create'), 'repo create');
  if (positional.length !== 1) throw new UsageError('provide one repository name or owner/name; gh-gate is non-interactive');
  const raw = positional[0].trim().replace(/^https?:\/\/github\.com\//, '');
  const parts = raw.split('/');
  if (parts.length > 2 || parts.some((p) => !p)) throw new UsageError(`invalid repository: ${positional[0]} (want name or owner/name)`);
  const owner = parts.length === 2 ? parts[0] : undefined, requested = parts.at(-1)!;
  if (owner !== undefined && !isRepoOwner(owner)) throw new UsageError(`invalid owner: ${owner}`);
  const visibility = (['public', 'private', 'internal'] as const).filter((v) => flags[v]);
  if (visibility.length !== 1) throw new UsageError('specify exactly one of --public, --private or --internal');
  const name = normalizeRepoName(requested);
  const fields: OperationFields = { ...(owner ? { owner } : {}), name, visibility: visibility[0] };
  for (const key of ['description', 'homepage', 'gitignore', 'license', 'template'] as const) if (flags[key] !== undefined) fields[key] = String(flags[key]);
  for (const key of ['add-readme', 'disable-issues', 'disable-wiki', 'include-all-branches'] as const) if (flags[key]) fields[key] = true;
  // Validate locally with a placeholder owner; the daemon resolves the real default owner.
  try { validateOperation('repo.create', '', { ...fields, owner: owner ?? 'placeholder' }); }
  catch (e) { throw new UsageError((e as Error).message); }
  const repo = owner ? `${owner}/${name}`.toLowerCase() : undefined;
  return { submission: { type: 'repo.create', ...(repo ? { repo } : {}), target: '', fields, agent: context(['repo', 'create', ...argv]) }, normalizedFrom: name !== requested ? requested : null };
}

async function repoCreateCommand(argv: string[]): Promise<number> {
  const { flags } = parseFlags(argv, cliFlagSpecs('repo.create'), 'repo create');
  if (flags.help) { process.stdout.write(REPO_CREATE_HELP); return 0; }
  const { submission, normalizedFrom } = repoCreateSubmission(argv);
  if (normalizedFrom !== null) process.stderr.write(`${NAME}: GitHub does not accept ${JSON.stringify(normalizedFrom)} as a repository name; requesting ${JSON.stringify((submission.fields as OperationFields).name)} instead.\n`);
  return submitOperation(submission, flags);
}

async function projectCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') { process.stdout.write(PROJECT_HELP); return sub ? 0 : 1; }
  const type = Object.hasOwn(PROJECT_SUBCOMMANDS, sub) ? PROJECT_SUBCOMMANDS[sub] : undefined;
  if (!type) throw new UsageError(`unknown project command: ${sub}; see gh-gate project --help`);
  const { flags, positional } = parseFlags(rest, projectFlagSpecs(type), `project ${sub}`);
  if (flags.help) { process.stdout.write(PROJECT_HELP); return 0; }
  // Item commands are anchored to the repository in --url; reads to -R or the origin remote.
  const urlRepo = typeof flags.url === 'string' ? (() => { try { return projectUrl(flags.url).repo; } catch (e) { throw new UsageError((e as Error).message); } })() : undefined;
  if (urlRepo !== undefined && typeof flags.repo === 'string' && flags.repo.toLowerCase() !== urlRepo) throw new UsageError('--repo must match the --url repository');
  // The daemon checks project reads against a repository, so --owner alone cannot name one.
  const owner = typeof flags.owner === 'string' && /^[A-Za-z0-9-]+$/.test(flags.owner) ? flags.owner : 'the project owner';
  const repo = urlRepo ?? await resolveRepo(flags.repo as string | undefined, `could not tell the GitHub repo from the origin remote; project reads are checked against a repository: pass -R owner/repo (a repository owned by ${owner})`);
  let plan;
  try { plan = projectPlan(sub, flags, positional, repo); } catch (e) {
    if (e instanceof ProjectUsageError || e instanceof Error) throw new UsageError((e as Error).message);
    throw e;
  }
  const payload = { type: plan.type, repo, target: plan.target, fields: plan.fields, agent: context(['project', sub, ...rest]) };
  if (plan.type === 'project.read') {
    if (flags['dry-run']) { process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`); return 0; }
    // Direct-first: the agent's own GitHub access. Only access denials request a gated read.
    const direct = await directProjectRead(plan.fields, plan.urlRepo ?? repo);
    if (direct.accessible) { process.stdout.write(`${JSON.stringify(direct.data, null, 2)}\n`); return 0; }
    process.stderr.write(direct.noLogin ? `${NAME}: no working GitHub login here; reading the projects of ${String(plan.fields.owner)} through the gate.\n` : `${NAME}: direct GitHub access unavailable for ${String(plan.fields.owner)} projects; requesting a read through the gate. A 404 may also mean the project does not exist.\n`);
  }
  return submitOperation(payload, flags);
}

const STACK_MERGE_HELP = `  --pulls takes a comma-separated list, bottom first: --pulls 90,91,92 (not space-separated)
  Every layer is merged with a merge commit (no squash or rebase).
  Plain PRs: each PR gets its own merge commit, bottom first; each PR above is retargeted to the
  root base before its merge.
  GitHub stacks (see gh-gate stack view): GitHub merges the listed PRs, which must be the stack's
  lowest open PRs, as ONE merge commit of the top PR, and then rebases the PRs above it.
  --messages json | --messages-file file (or - for stdin) sets merge commit messages:
    [{"pull":90,"subject":"Title (#90)","body":"Closes #12"}]
  subject is the commit title (one line); body is the description (default empty). A PR without
  an entry gets GitHub's default merge commit message (per the repository's settings, usually
  "Merge pull request #N from owner/branch" plus the PR title). A GitHub stack takes one entry, for its top PR; for a merge commit per PR, run
  gh-gate stack unstack first.
`;

async function stackView(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('stack.view'), 'stack view');
  if (flags.help) { process.stdout.write('gh-gate stack view <pr-or-stack-number> [-R owner/repo] [--json]\nShow the GitHub stack holding a PR, or a stack by number: its number, base, state and PRs, bottom first.\nRead only. Each read of a private repository asks the human.\n'); return 0; }
  if (positional.length !== 1 || !/^[1-9]\d{0,9}$/.test(positional[0])) throw new UsageError('usage: gh-gate stack view <pr-or-stack-number>');
  const repo = await resolveRepo(flags.repo as string | undefined), n = Number(positional[0]);
  // Reads with the caller's login until it turns out there is none; from then on through the gate.
  let gated = false;
  const through = (path: string) => gatedRead(repo, `repos/${repo}/${path}`);
  const read = async (path: string) => {
    if (gated) return through(path);
    const result = await directRepositoryRead(`repos/${repo}/${path}`);
    if (!result.accessible) throw new UsageError(`could not read ${path} with your gh login (stacks may be off for ${repo}); try gh-gate api repos/${repo}/${path}`);
    return result.data as any;
  };
  const byNumber = async (number: number): Promise<any> => {
    if (gated) return through(`stacks/${number}`).catch((e) => { if (/\(HTTP 404\)/.test((e as Error).message)) return undefined; throw e; });
    const result = await directRepositoryRead(`repos/${repo}/stacks/${number}`).catch(() => ({ accessible: false as const, noLogin: false }));
    if (!result.accessible && result.noLogin) { gated = true; process.stderr.write(noLoginHere(repo)); }
    return result.accessible ? result.data : undefined;
  };
  // A stack number and a PR number never coincide: try the number as a stack, then as a PR in one.
  let stack: any = await byNumber(n);
  if (!stack) {
    const listed = await read(`stacks?pull_request=${n}`);
    stack = Array.isArray(listed) ? listed.find((s: any) => s?.open) ?? listed[0] : undefined;
    // List entries carry fewer PR fields (no titles or bases): show the stack's own record.
    if (Number.isSafeInteger(stack?.number)) stack = await byNumber(stack.number) ?? stack;
    // Through the gate the number was not tried as a stack yet: most callers name a PR, and each read may ask.
    else if (gated) stack = await byNumber(n);
  }
  if (!stack) { process.stderr.write(`#${n} is not in a GitHub stack in ${repo}\n`); return 1; }
  // Apart from the layout newlines, hidden characters can only sit inside JSON strings, so \uXXXX escapes keep it valid JSON.
  if (flags.json) { process.stdout.write(`${JSON.stringify(stack, null, 2).replace(HIDDEN_CHARACTERS_RE, (c) => c === '\n' ? c : [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))}\n`); return 0; }
  const pulls = Array.isArray(stack.pull_requests) ? stack.pull_requests : [];
  // GitHub text goes to a terminal: control characters are shown, not interpreted.
  const t = (v: unknown) => String(v ?? '').replace(HIDDEN_CHARACTERS_RE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  process.stdout.write(`GitHub stack #${t(stack.number)} (${stack.open ? 'open' : 'closed'}) into ${t(stack.base?.ref)}, bottom first:\n${pulls.map((p: any) => `  #${t(p.number)}  ${p.merged_at ? 'merged' : t(p.state)}${p.draft ? ', draft' : ''}  ${t(p.head?.ref)} -> ${t(p.base?.ref)}  ${t(p.title)}`).join('\n')}\n`);
  return 0;
}

async function prLinks(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('pr.links'), 'pr links');
  if (flags.help) { process.stdout.write('gh-gate pr links <pr-number> [-R owner/repo] [--json]\nIssues GitHub links to a PR: manual links from the Development sidebar, and keyword links from a closing keyword (closes/fixes/resolves #N) in the PR body or a commit message.\nRead only. It asks the human, also for a public repository, because GitHub answers this only to a login.\n'); return 0; }
  if (positional.length !== 1 || !/^[1-9]\d{0,9}$/.test(positional[0])) throw new UsageError('usage: gh-gate pr links <pr-number>');
  const repo = await resolveRepo(flags.repo as string | undefined), n = Number(positional[0]);
  let read;
  try { read = await readPrLinks(repo, n); } catch (error) {
    process.stderr.write(`gh-gate: could not read linked issues for ${repo}#${n}: ${(error as Error).message}\n`); return 1;
  }
  if (read.kind === 'access') {
    process.stderr.write(`gh-gate: could not read linked issues for ${repo}#${n} with your gh login. If you cannot read this repository directly, use gh-gate api repos/${repo}/issues/${n}/timeline (connected/disconnected events show manual links) and check the PR body for closing keywords.\n`);
    return 1;
  }
  if (read.kind === 'no-login') { process.stderr.write(`${NAME}: no working GitHub login here; reading the linked issues through the gate.\n`); read = { kind: 'data' as const, gated: true, data: await gatedRead(repo, linkedIssuesPath(repo, n)) as any }; }
  const pr = read.data?.repository?.pullRequest;
  if (!pr || typeof pr !== 'object') { process.stderr.write(`#${n} is not a pull request in ${repo}\n`); return 1; }
  const valid = (x: any) => x && typeof x === 'object' && Number.isSafeInteger(x.number) && typeof x.repository?.nameWithOwner === 'string';
  const manual = new Set<string>((Array.isArray(pr.manual?.nodes) ? pr.manual.nodes : []).filter(valid)
    .map((x: any) => `${x.repository.nameWithOwner.toLowerCase()}#${x.number}`));
  const nodes: any[] = Array.isArray(pr.all?.nodes) ? pr.all.nodes.filter(valid) : [];
  const total = Number.isSafeInteger(pr.all?.totalCount) ? pr.all.totalCount : nodes.length;
  const issues = nodes.map((x) => ({
    repo: x.repository.nameWithOwner as string, number: x.number as number, title: String(x.title ?? ''), state: String(x.state ?? '').toLowerCase(),
    url: String(x.url ?? ''), link: manual.has(`${x.repository.nameWithOwner.toLowerCase()}#${x.number}`) ? 'manual' as const : 'keyword' as const,
  }));
  // Apart from the layout newlines, hidden characters can only sit inside JSON strings, so \uXXXX escapes keep it valid JSON.
  if (flags.json) { process.stdout.write(`${JSON.stringify({ pr: n, repo, issues, total }, null, 2).replace(HIDDEN_CHARACTERS_RE, (c) => c === '\n' ? c : [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))}\n`); return 0; }
  if (!issues.length && total === 0) { process.stdout.write(`PR #${n} has no linked issues. GitHub links an issue through a closing keyword (closes/fixes/resolves #N) in the PR body or a commit message, or manually in the Development sidebar.\n`); return 0; }
  // GitHub text goes to a terminal: control characters are shown, not interpreted.
  const t = (v: unknown) => String(v ?? '').replace(HIDDEN_CHARACTERS_RE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  const lines = issues.map((i) => `  ${i.repo.toLowerCase() === repo.toLowerCase() ? '' : t(i.repo)}#${i.number}  ${i.state.padEnd(6)}  ${i.link === 'manual' ? 'linked manually (Development sidebar)' : 'linked by closing keyword'}  ${t(i.title)}`);
  if (total > issues.length) lines.push(`  ... and ${total - issues.length} more${read.kind === 'data' && read.gated ? ', or in other repositories' : ''} (see the PR's Development section on GitHub)`);
  process.stdout.write(`Issues GitHub links to PR #${n} (closes them when it merges into the default branch):\n${lines.join('\n')}\n`);
  return 0;
}

async function operationCommand(type: string, argv: string[]): Promise<number> {
  const requestedType = type;
  if (type === 'repo.read') throw new UsageError('use gh-gate api repos/owner/repository[/resource] to read a repository');
  if (type.startsWith('project.')) throw new UsageError('use gh-gate project <command>; see gh-gate project --help');
  if (type === 'repo.fetch') throw new UsageError('use gh-gate fetch, gh-gate pull or gh-gate clone to get commits');
  const flagSpecs = cliFlagSpecs(type);
  const { flags, positional } = parseFlags(argv, flagSpecs, type.replace('.', ' '));
  if (type === 'release.delete') {
    if (flags.help) { process.stdout.write(RELEASE_DELETE_HELP); return 0; }
    if (positional.length !== 1) throw new UsageError('release delete requires exactly one tag');
    deleteTagName(positional[0]);
    const repo = await resolveRepo(flags.repo as string | undefined);
    const valid = validateOperation(type, positional[0], flags['cleanup-tag'] === undefined ? {} : { 'cleanup-tag': flags['cleanup-tag'] });
    const submission = { type, repo, ...valid, agent: context(['release', 'delete', ...argv]) };
    if (flags['no-wait']) process.stderr.write(`${NAME}: --no-wait has no automatic caller-local tag cleanup.\n`);
    if (flags['dry-run'] || flags['no-wait']) return submitOperation(submission, flags);
    let local;
    try { local = await prepareDeleteLocal(repo, valid.target, flags); }
    catch (e) { process.stderr.write(`${NAME}: caller-local cleanup unavailable: ${(e as Error).message}. Remote approval may proceed; local cleanup will be skipped.\n`); }
    const { status, json } = await postRequestWithRetry(submission);
    if (status !== 201) throw new Error(`request refused: ${json.error ?? `HTTP ${status}`}`);
    process.stderr.write(`${NAME}: request ${json.id} sent for human approval; waiting...\n`);
    const result = await awaitDecision(json.id, waitSeconds());
    if (result.status === 'done' && result.result?.releaseDelete?.cleanup) {
      if (local) {
        try { await finishDeleteLocal(local, result, json.id); process.stderr.write(`${NAME}: unchanged caller-local tag deleted.\n`); }
        catch (e) { process.stderr.write(`${NAME}: remote deletion completed; local cleanup skipped/failed: ${(e as Error).message}. Do not repeat remote deletion.\n`); }
      } else process.stderr.write(`${NAME}: remote deletion completed; no eligible caller-local context was reserved (explicit -R or cleanup not requested). Local tag preserved.\n`);
    }
    return report(result, Boolean(flags.json));
  }
  if (type === 'issue.develop') {
    if (flags.help) { process.stdout.write(ISSUE_DEVELOP_HELP); return 0; }
    developFlags(flags);
    if (positional.length !== 1) throw new UsageError('issue develop requires one issue number or URL');
    const selected = collaborationSelector(type, positional[0], flags.repo as string | undefined);
    const repo = await resolveRepo(selected.repo);
    const fields = { name: flags.name, ...(flags.base === undefined ? {} : { base: flags.base }), 'branch-repo': developRepository(flags['branch-repo'] ?? repo) };
    const valid = validateOperation(type, selected.target, fields);
    const submission = { type, repo, ...valid, agent: context(['issue', 'develop', ...argv]) };
    if (flags['dry-run'] || flags['no-wait']) return submitOperation(submission, flags);
    const local = await prepareDevelopLocal(flags);
    const { status, json } = await postRequestWithRetry(submission);
    if (status !== 201) throw new Error(`request refused: ${json.error ?? `HTTP ${status}`}`);
    process.stderr.write(`${NAME}: request ${json.id} sent for human approval; waiting...\n`);
    const result = await awaitDecision(json.id, waitSeconds());
    if (result.status === 'done' && !local && result.result?.issueDevelop?.configureBase) process.stderr.write(`${NAME}: remote branch creation succeeded; the reviewer added a base, but no caller Git context was reserved. Configure gh-merge-base locally if needed; do not repeat the remote mutation.\n`);
    if (result.status === 'done' && local) {
      try {
        if (result.id !== json.id || result.repo !== repo || result.result?.issueDevelop?.issue.toLowerCase() !== `https://github.com/${repo}/issues/${valid.target}`) throw new Error('completed result does not identify the submitted issue request');
        await finishDevelopLocal(local, result);
      }
      catch (error) { process.stderr.write(`${NAME}: remote issue development branch was created and linked (request ${result.id}); local follow-up failed: ${(error as Error).message}. Do not repeat the remote mutation. Inspect local state and finish setup separately.\n`); }
    }
    return report(result, Boolean(flags.json));
  }
  if (type === 'repo.fork') {
    if (flags.help) { process.stdout.write(REPO_FORK_HELP); return 0; }
    assertForkLocalFlags(flags, argv);
    if (positional.length > 1 || (positional.length && flags.repo !== undefined)) throw new UsageError('provide one fork source, positionally or with -R');
    const source = await resolveRepo(positional[0] ?? flags.repo as string | undefined);
    const fields = await repoForkFields(source, flags);
    // Without an owner the approving account is used, which only the service knows.
    return submitOperation({ type, repo: source, ...(fields.owner === undefined ? { target: '', fields } : validateOperation(type, '', fields)), agent: context(['repo', 'fork', ...argv]) }, flags);
  }
  if (type === 'repo.sync') {
    if (flags.help) { process.stdout.write(REPO_SYNC_HELP); return 0; }
    if (positional.length > 1 || (positional.length && flags.repo !== undefined)) throw new UsageError('provide one destination, positionally or with -R');
    const repo = await resolveRepo(positional[0] ?? flags.repo as string | undefined);
    const fields = await repoSyncFields(repo, flags, syncParent((name) => {
      if (flags['dry-run']) throw new UsageError('no working GitHub login here, and --dry-run sends no request to look up the parent; add --source owner/repo');
      return gatedRead(name, `repos/${name}`);
    }));
    return submitOperation({ type, repo, ...validateOperation(type, '', fields), agent: context(['repo', 'sync', ...argv]) }, flags);
  }
  if (type === 'issue.transfer') {
    if (flags.help) {
      process.stdout.write('gh-gate issue transfer <number|url> <destination-repo> [-R owner/repo] [flags]\n\nMove an open issue between distinct, allowed github.com repositories with the same owner.\nThe destination must be owner/repo (or use --destination owner/repo).\nSave destination edits in the approval page to rebuild the reviewed effects.\nGitHub assigns a destination number and changes the URL. Review labels, assignees, milestone and visibility.\nProject and relationship preservation is unknown; private-to-public transfers are rejected.\nNo automatic replay/recovery after an uncertain transfer. Human approval is required.\n  --dry-run   --no-wait   --json\n');
      return 0;
    }
    if (positional.length === 2) {
      if (flags.destination !== undefined) throw new UsageError('provide the destination positionally or with --destination, not both');
      flags.destination = positional.pop()!;
    }
  }
  if (type === 'label.clone') {
    if (flags.help) {
      process.stdout.write('gh-gate label clone <source-repository> -R owner/repo [--force]\n\nReview exact creates, updates and skips. Existing names are skipped unless -f/--force is set.\nSource and destination must be distinct github.com owner/repo selectors and both allowed.\nUp to 500 labels per repository. Source, force and per-label edits are editable before approval.\n  --source owner/repo  Alternative to the positional source\n  --edits JSON  Array of {source, name?, color?, description?}\n  --dry-run   --no-wait   --json\nNo automatic replay/recovery after partial or uncertain writes.\n');
      return 0;
    }
    if (positional.length > 1 || (positional.length && flags.source !== undefined)) throw new UsageError('provide one source repository, positionally or with --source');
    if (positional.length) flags.source = positional.shift()!;
  }
  if (isActions(type)) {
    if (flags.help) { process.stdout.write(actionHelp(type)); return 0; }
    const fields = await actionFields(type, positional, flags);
    const repo = await resolveRepo(flags.repo as string | undefined);
    const valid = validateOperation(type, '', fields);
    return submitOperation({ type, repo, ...valid, agent: context([type.split('.')[0], type.split('.')[1], ...argv]) }, { ...flags, ...(type === 'workflow.run' ? { json: false } : {}) });
  }
  if (type === 'pr.ready' && flags.undo && !flags.help) type = 'pr.draft';
  if (type === 'issue.close' && flags['duplicate-of'] !== undefined && !flags.help) {
    if (flags.comment !== undefined || flags.reason !== undefined) throw new UsageError('--duplicate-of currently requires a separate duplicate-only request; omit --comment and --reason');
    type = 'issue.close-duplicate';
  }
  if (['issue.comment', 'pr.comment'].includes(type) && !flags.help) {
    if (flags['edit-last'] && flags['delete-last']) throw new UsageError('choose only one of --edit-last and --delete-last');
    if (flags['create-if-none'] && !flags['edit-last']) throw new UsageError('--create-if-none requires --edit-last');
    if (flags.yes && !flags['delete-last']) throw new UsageError('--yes requires --delete-last; human approval is always required');
    if (flags['delete-last'] && (flags.body !== undefined || flags['body-file'] !== undefined)) throw new UsageError('--delete-last does not accept --body or --body-file');
    if (flags['edit-last'] || flags['delete-last']) {
      type += '-last'; flags.mode = flags['delete-last'] ? 'delete' : 'edit';
    }
  }
  const spec = OPERATIONS[type];
  if (flags.help) {
    const alias = (key: string) => { const short = flagSpecs.find((x) => x.long === key)?.short; return short ? `-${short}, ` : ''; };
    process.stdout.write(`gh-gate ${type.replace('.', ' ')} ${spec.target === 'none' ? '' : supportsPrSelector(type) ? '[<number>|<url>|<branch>]' : '<target>'} [flags]\n${spec.title}. Every write requires human approval.\n\n${spec.fields.filter(f => type !== 'label.create' || f.key !== 'name').map((f) => `  ${alias(f.key)}--${f.key}  ${f.label}${f.required && !(type === 'pr.merge' && f.key === 'method') ? ' (required)' : ''}${f.choices ? `: ${f.choices.join(', ')}` : ''}`).join('\n')}\n  -R, --repo owner/repo\n${spec.fields.some((f) => f.key === 'body') ? '  --body-file file (or - for stdin)\n' : ''}${type === 'pr.merge' ? '  --merge, --squash, --rebase  Shorthand for --method (default merge)\n  --subject is the commit title (one line). Without it the approval page shows, and the merge uses,\n  the title GitHub would generate for the chosen method and the repository settings.\n  --body is the extended description. Without it the commit has no description (none is generated).\n  Rebase merges take neither --subject nor --body.\n' : ''}${type === 'issue.close' ? '  --duplicate-of number|url  Close as duplicate (separate request; no --comment or --reason)\n' : ''}${type === 'issue.delete' ? '  --yes  Skip CLI confirmation only; human approval is still required\n' : ''}${type === 'pr.ready' ? '  --undo  Convert to draft instead of marking ready\n' : ''}${type === 'stack.merge' ? STACK_MERGE_HELP : ''}${type === 'stack.unstack' ? '  <target> is the GitHub stack number or any PR in the stack (they share one number sequence).\n  Look a stack up with gh-gate stack view <pr>.\n' : ''}${type === 'pr.review-start' ? '  --comments-file file  Read private inline comments JSON locally (or - for stdin; 65536 bytes)\n' : ''}${type === 'issue.create' ? '  --template path  --template-values json  --template-values-file file\n  List repository templates: gh-gate templates issue -R owner/repo\n' : ''}  --dry-run   --no-wait   --json\n`);
    if (['issue.comment', 'pr.comment'].includes(type)) process.stdout.write('\n  --edit-last  Edit the daemon account’s last conversation comment\n  --delete-last  Delete that comment\n  --create-if-none  With --edit-last, create if none exists\n  --yes  With --delete-last, skip CLI confirmation only; approval is still required\n');
    if (supportsPrSelector(type)) process.stdout.write('\nOmit the selector for the current branch. Branch/current-branch lookup uses caller credentials\nand must resolve inside the selected repository; use a number or URL if caller access fails.\n');
    return 0;
  }
  if (type === 'release.delete-asset' && positional.length === 2) {
    if (flags.name !== undefined) throw new UsageError('use the asset positional name or --name, not both');
    flags.name = positional.pop()!;
  }
  const count = spec.target === 'none' ? 0 : 1;
  const optionalPr = supportsPrSelector(requestedType);
  if ((type === 'stack.merge' || type === 'stack.link') && positional.length && flags.pulls !== undefined) throw new UsageError('--pulls takes a comma-separated list, bottom first: --pulls 90,91');
  if (positional.length !== count && !(optionalPr && positional.length === 0)) throw new UsageError(`expected ${optionalPr ? 'at most one PR selector' : count ? 'one target' : 'no positional arguments'}; see gh-gate ${type.replace('.', ' ')} --help`);
  if (type.startsWith('release.') && flags.latest !== undefined) flags.latest = String(flags.latest);
  if (flags.notes !== undefined) { if (flags.body !== undefined) throw new UsageError('use only one of --notes and --body'); flags.body = flags.notes; }
  const bodyFile = flags['body-file'] ?? flags['notes-file'];
  if (flags['body-file'] && flags['notes-file']) throw new UsageError('use one body file');
  if (flags['messages-file'] !== undefined) {
    if (flags.messages !== undefined) throw new UsageError('use only one of --messages and --messages-file');
    flags.messages = await readBoundedUtf8Input(String(flags['messages-file']), 65536);
  }
  if (flags['comments-file'] !== undefined) {
    if (flags.comments !== undefined) throw new UsageError('use only one of --comments and --comments-file');
    if (bodyFile === '-' && flags['comments-file'] === '-') throw new UsageError('--body-file and --comments-file cannot both read stdin');
    flags.comments = await readBoundedUtf8Input(String(flags['comments-file']), 65536);
  }
  if (bodyFile !== undefined) {
    if (flags.body !== undefined) throw new UsageError('use only one of --body and --body-file');
    flags.body = bodyFile === '-' ? await readStdin() : await readFile(String(bodyFile), 'utf8');
    if (!spec.fields.some((f) => f.key === 'body')) throw new UsageError('this command does not accept a body');
  }
  if (type === 'issue.close') { flags.reason ??= 'completed'; if (flags.reason === 'not_planned') flags.reason = 'not planned'; }
  if (['issue.lock', 'pr.lock'].includes(type)) {
    if (flags.reason === 'off_topic') flags.reason = 'off-topic';
    if (flags.reason === 'too_heated') flags.reason = 'too heated';
  }
  if (type.startsWith('label.') && typeof flags.color === 'string') flags.color = flags.color.replace(/^#/, '');
  if (type === 'label.create') flags.color ??= '0969da';
  if (type === 'pr.review') {
    const events = [['approve', 'APPROVE'], ['comment', 'COMMENT'], ['request-changes', 'REQUEST_CHANGES']].filter(([k]) => flags[k]);
    if (events.length > 1 || (events.length && flags.event)) throw new UsageError('choose one review event');
    flags.event ??= events[0]?.[1];
  }
  if (type === 'pr.merge') {
    const methods = ['merge', 'squash', 'rebase'].filter((k) => flags[k]);
    if (methods.length > 1 || (methods.length && flags.method)) throw new UsageError('choose one merge method');
    flags.method ??= methods[0] ?? 'merge';
  }
  const selector = collaborationSelector(type, positional[0] ?? '', flags.repo as string | undefined);
  if (positional.length) positional[0] = selector.target;
  const repo = await resolveRepo(selector.repo);
  if (optionalPr) positional[0] = await resolveCallerPr(positional[0], repo);
  if (flags['duplicate-of'] !== undefined) flags.canonical = collaborationSelector('issue.close', String(flags['duplicate-of']), repo).target;
  const selected = type === 'issue.create' ? await selectedTemplate(flags, repo, 'issue') : null;
  if (selected) {
    flags.body = selected.body; flags.title ??= selected.definition.title;
    flags.label ??= selected.definition.labels; flags.assignee ??= selected.definition.assignees;
  }
  const fields: OperationFields = {};
  for (const f of spec.fields) if (flags[f.key] !== undefined) fields[f.key] = f.kind === 'number' ? Number(flags[f.key]) : flags[f.key];
  let valid: ReturnType<typeof validateOperation>;
  try { valid = validateOperation(type, positional[0] ?? '', fields); } catch (error) {
    // Only when the request is refused: some required fields are filled in from the target, such as a new label's name.
    const missing = spec.fields.find((f) => f.required && fields[f.key] === undefined && !(type === 'label.create' && f.key === 'name'));
    if (missing) throw new UsageError(`${missing.label} is required: pass --${missing.key}${missing.key === 'body' ? ' or --body-file' : ''}`);
    throw error;
  }
  return submitOperation({ type, repo, ...valid, ...(selected ? { template: selected.selection } : {}), agent: context([requestedType.split('.')[0], requestedType.split('.')[1], ...argv]) }, flags);
}

async function status(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('status'), 'status');
  const id = positional[0];
  if (flags.help || !id) { process.stdout.write('usage: gh-gate status <id> [--wait]\n'); return flags.help ? 0 : 1; }
  if (!/^[0-9a-f]{12}$/.test(id)) throw new UsageError(`invalid request ID: ${id}. An ID has 12 characters, such as 3f9a1c2b7d40; gh-gate list shows the open ones`);
  if (flags.wait) return waitFor(id, waitSeconds(), Boolean(flags.json));
  const { status: st, json } = await call('GET', `/requests/${id}`);
  if (st !== 200) throw new Error(json.error ?? `HTTP ${st}`);
  return report(json as WaitResult, Boolean(flags.json));
}

async function recoverCommand(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv, cliFlagSpecs('recover'), 'recover');
  if (flags.help) { process.stdout.write('gh-gate recover <failed-request-id> [--prepare <candidate-key>] [--no-wait] [--json]\nInspects GitHub without writing. Preparing a candidate creates a new pending human approval. Uncertain writes are never retried automatically.\n'); return 0; }
  if (positional.length !== 1 || !/^[0-9a-f]{12}$/.test(positional[0])) throw new UsageError('usage: gh-gate recover <failed-request-id> [--prepare <candidate-key>]');
  const id = positional[0];
  const response = await call('GET', `/requests/${id}/recovery`);
  if (response.status !== 200) throw new Error(response.json.error ?? `HTTP ${response.status}`);
  const inspection = response.json;
  if (flags.prepare === undefined) {
    if (flags.json) process.stdout.write(`${JSON.stringify(inspection)}\n`);
    else {
      process.stdout.write(`${inspection.summary}\n`);
      for (const item of inspection.items) process.stdout.write(`[${item.state}] ${item.title}: ${item.detail}\n`);
      for (const c of inspection.candidates) process.stdout.write(`${c.key}: ${c.title}${c.existingRequest ? ` (request ${c.existingRequest.id} is ${c.existingRequest.status})` : ''}\n`);
      if (inspection.candidates.length) process.stdout.write(`Prepare a fresh approval with: gh-gate recover ${id} --prepare <key>\n`);
    }
    return 0;
  }
  if (!inspection.candidates.some((c: any) => c.key === flags.prepare)) throw new UsageError('candidate is not available; inspect the failed request first');
  const prepared = await call('POST', `/requests/${id}/recover`, { revision: inspection.revision, candidateKey: flags.prepare });
  if (prepared.status !== 201) throw new Error(prepared.json.error ?? `HTTP ${prepared.status}`);
  process.stderr.write(`${NAME}: remaining work is request ${prepared.json.id}, waiting for a new human approval.\n`);
  if (flags['no-wait']) return report(prepared.json, Boolean(flags.json));
  return waitFor(prepared.json.id, waitSeconds(), Boolean(flags.json));
}

async function cancel(argv: string[]): Promise<number> {
  const id = argv[0];
  if (id === '--help' || id === '-h') { process.stdout.write('usage: gh-gate cancel <id>\nWithdraws a request that still waits for the human.\n'); return 0; }
  if (!id || !/^[0-9a-f]{12}$/.test(id)) throw new UsageError('usage: gh-gate cancel <id>');
  const { status: st, json } = await call('POST', `/requests/${id}/cancel`);
  if (st !== 200) throw new Error(json.error ?? `HTTP ${st}`);
  process.stderr.write(`${NAME}: request ${id} cancelled.\n`);
  return 0;
}

function hello(port: number, challenge: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = get({ host: '127.0.0.1', port, path: `/api/hello?c=${challenge}`, headers: { Host: `127.0.0.1:${port}` }, timeout: 5000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(String(JSON.parse(Buffer.concat(chunks).toString('utf8')).mac ?? '')); } catch { resolve(''); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

async function open(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { process.stdout.write('gh-gate open [request-id]\nHuman only: sign in to the review app in the browser, at the inbox or at one request.\n'); return 0; }
  if (args.length > 1 || (args.length === 1 && !/^[0-9a-f]{12}$/.test(args[0]))) throw new UsageError('usage: gh-gate open [request-id]');
  const route = args.length ? `/r/${args[0]}` : '/';
  let secret: string, port: number;
  try {
    // The secret before the port: see writeLoginFiles.
    secret = (await readFile(paths.uiSecret, 'utf8')).trim();
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error('incomplete secret');
    port = Number((await readFile(paths.uiPort, 'utf8')).trim());
  } catch {
    throw new Error('gh-gate is not running, or this is a sandbox. Open the gh-gate app and try again. This command is for the human.');
  }
  // Make the server prove it knows the secret before giving it a login token: another process
  // could be listening on the port while the daemon is down.
  const challenge = randomBytes(16).toString('hex');
  const mac = await hello(port, challenge).catch((e) => { throw new Error(`gh-gate app is not reachable on port ${port}: ${e.message}`); });
  if (!safeEqual(mac, helloResponse(secret, challenge))) {
    throw new Error(`something other than the gh-gate app is answering on port ${port}; not opening it. Check \`lsof -nP -iTCP:${port}\`.`);
  }
  const link = await writeLaunchFile(port, mintLoginToken(secret, 2 * 60_000), route);
  spawn('/usr/bin/open', [link], { stdio: 'ignore', detached: true }).unref();
  return 0;
}

// package.json sits two levels above this file in both the source checkout and
// the bin/gh-gate launcher layout, so the path is stable across both.
function cliVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string') throw new Error('package.json has no version');
  return pkg.version;
}

/** Cobra's inherited repository flag may precede either release command word. */
function inheritedReleaseUploadArgs(argv: string[], command = 'upload'): string[] | null {
  let index = 0; const inherited: string[] = [];
  const repoFlags = () => {
    while (index < argv.length) {
      const arg = argv[index];
      if (arg === '-R' || arg === '--repo') { inherited.push(arg, argv[index + 1] ?? ''); index += 2; }
      else if (arg.startsWith('--repo=') || /^-R.+/.test(arg)) { inherited.push(arg); index++; }
      else break;
    }
  };
  repoFlags(); if (argv[index++] !== 'release') return null;
  repoFlags(); if (argv[index++] !== command) return null;
  return [...inherited, ...argv.slice(index)];
}

async function main(argv: string[]): Promise<number> {
  const deleteArgs = inheritedReleaseUploadArgs(argv, 'delete');
  if (deleteArgs) return operationCommand('release.delete', deleteArgs);
  const uploadArgs = inheritedReleaseUploadArgs(argv);
  if (uploadArgs) return releaseUpload(uploadArgs);
  const [cmd, rawSub, ...rest] = argv;
  const sub = cmd === 'release' && rawSub === 'new' ? 'create' : rawSub;
  const helpGroup = cmd === 'help' ? sub : sub === '--help' || sub === '-h' ? cmd : undefined;
  const groupText = helpGroup === undefined ? null : groupHelp(helpGroup);
  if (groupText !== null) { process.stdout.write(groupText); return 0; }
  if (argv.length === 2 && (cmd === '--version' || cmd === 'version') && ['--help', '-h'].includes(sub!)) { process.stdout.write('gh-gate --version | gh-gate version\nPrint the installed gh-gate package version locally. No daemon, repository or credential access.\n'); return 0; }
  if (argv.length === 1 && (cmd === '--version' || cmd === 'version')) { process.stdout.write(`${NAME} version ${cliVersion()}\n`); return 0; }
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(HELP); return cmd ? 0 : 1; }
  if (cmd === 'completion') {
    const { flags, positional } = parseFlags(argv.slice(1), cliFlagSpecs('completion'), 'completion');
    if (flags.help) {
      process.stdout.write('gh-gate completion [-s|--shell bash|zsh]\ngh-gate completion bash|zsh\nPrint an inspectable, local-only completion script (default: bash). Fish and PowerShell are not supported.\n'); return 0;
    }
    // Preserve the original positional interface, but reject mixing interfaces
    // rather than silently ignoring positional text as native gh does.
    const shell = flags.shell ?? positional[0] ?? 'bash';
    if (positional.length > 1 || (flags.shell !== undefined && positional.length) || !['bash', 'zsh'].includes(shell as string)) {
      throw new UsageError('usage: gh-gate completion [-s|--shell bash|zsh] or gh-gate completion bash|zsh (default: bash; Fish and PowerShell are not supported)');
    }
    process.stdout.write(completionScript(shell as 'bash' | 'zsh')); return 0;
  }
  if (cmd === 'capabilities') {
    const { flags, positional } = parseFlags([sub, ...rest].filter(x => x !== undefined), cliFlagSpecs('capabilities'), 'capabilities');
    if (positional.length) throw new UsageError('gh-gate capabilities accepts no target or repository');
    if (flags.daemon && !flags.help) return daemonCapabilities(Boolean(flags.json));
    process.stdout.write(flags.help ? 'gh-gate capabilities [--json] [--daemon]\nList installed commands and normalized request fields locally. Repository permissions are not checked.\n--daemon reads the running daemon catalog over the local socket and compares operation/field definitions.\nSchema versions are response formats, not application versions; a match does not prove execution or permission compatibility.\n'
      : flags.json ? JSON.stringify(capabilityCatalog(), null, 2) + '\n' : capabilityText());
    return 0;
  }
  if (cmd === 'templates') return templatesCommand([sub, ...rest].filter((x) => x !== undefined));
  if (cmd === 'approvals') return approvalsCommand(argv.slice(1));
  if (cmd === 'test') return testCommand(argv.slice(1));
  if (cmd === 'doctor') return doctorCommand(argv.slice(1));
  // The installed command starts this directly; see bin/gh-gate.
  if (cmd === 'guard') return (await import('../guard/main.ts')).guardMain(argv.slice(1));
  if (cmd === 'list') return listCommand(argv.slice(1));
  if (cmd === 'api') return readCommand(argv.slice(1));
  if (cmd === 'fetch') return fetchCommand(argv.slice(1));
  if (cmd === 'pull') return pullCommand(argv.slice(1));
  if (cmd === 'clone') return cloneCommand(argv.slice(1));
  if (cmd === 'companion') {
    if (sub === '--help' || sub === '-h') { process.stdout.write('gh-gate companion serve\nHuman-only SSH bridge for the gh-gate Companion Mac app. Requires private daemon state access; no GitHub writes.\n'); return 0; }
    if (sub !== 'serve' || rest.length) throw new UsageError('usage: gh-gate companion serve');
    const { runCompanionBridge } = await import('./companion.ts');
    await runCompanionBridge(process.stdin, process.stdout); return 0;
  }
  if (cmd === 'release' && sub === 'upload') return releaseUpload(rest);
  if (cmd === 'stack' && (sub === 'create' || sub === 'sync')) return stackCommand(`stack.${sub}`, rest);
  if (cmd === 'stack' && sub === 'view') return stackView(rest);
  if (cmd === 'push') return pushCommand('git.push', [sub, ...rest].filter((x) => x !== undefined));
  if (cmd === 'tag' && sub === 'push') return pushCommand('tag.push', rest);
  if (cmd === 'pr' && sub === 'links') return prLinks(rest);
  if (cmd === 'pr' && sub === 'create') return prCreate(rest);
  if (cmd === 'repo' && isRepoAdmin(`repo.${sub}`)) return repoAdminCommand(`repo.${sub}`, rest);
  if (cmd === 'repo' && ['autolink', 'deploy-key'].includes(sub) && isRepoAdmin(`repo.${sub}.${rest[0]}`)) return repoAdminCommand(`repo.${sub}.${rest[0]}`, rest.slice(1));
  if (cmd === 'repo' && sub === 'create') return repoCreateCommand(rest);
  if (cmd === 'secret' && sub === 'set') return secretSetCommand(rest);
  if (cmd === 'secret' && sub === 'delete') return variableCommand('secret.delete', rest);
  if (cmd === 'variable' && (sub === 'set' || sub === 'delete')) return variableCommand(`variable.${sub}`, rest);
  if (cmd === 'repo' && sub === 'edit') return repoEditCommand(rest);
  if (cmd === 'project') return projectCommand([sub, ...rest].filter((x) => x !== undefined));
  // This command has both read and write modes. Only the strict read-only
  // argument whitelist may bypass operation dispatch, under caller credentials.
  if (isDevelopList(argv)) return runNativeCommand(argv);
  if (isSkillValidation(argv)) return runNativeCommand(argv);
  if (Object.hasOwn(OPERATIONS, `${cmd}.${sub}`)) return operationCommand(`${cmd}.${sub}`, rest);
  if (cmd === 'status') return status([sub, ...rest].filter((x) => x !== undefined));
  if (cmd === 'recover') return recoverCommand([sub, ...rest].filter((x) => x !== undefined));
  if (cmd === 'cancel') return cancel([sub, ...rest].filter((x) => x !== undefined));
  if (cmd === 'open') return open(argv.slice(1));
  const ci = ciCommand(argv);
  if (ci) return ciReadCommand(ci, argv);
  if (nativeCommand(argv)) return nativeWithHint(argv);
  const alone = argv.length === 1 ? groupHelp(cmd) : null;
  if (alone !== null) { process.stdout.write(alone); return 0; }
  throw new UsageError(`"${[cmd, sub].filter(Boolean).join(' ')}" is not supported by gh-gate yet. See gh-gate --help for supported write operations. For reading GitHub, use \`gh-gate api\`. For git fetch, pull or clone, use \`gh-gate fetch\`, \`gh-gate pull\` or \`gh-gate clone\`. If you need another write, ask the human.`);
}

// Node 24.0–24.1 do not expose import.meta.main. Resolve both paths so direct
// invocation through a symlink works while importing the CLI remains inert.
const isMain = import.meta.main ?? (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    // Let Node drain large JSON output before exiting, including redirected pipes.
    (code) => { process.exitCode = code; },
    (e) => {
      process.stderr.write(`${NAME}: ${e instanceof UsageError ? '' : 'error: '}${(e as Error).message}\n`);
      process.exitCode = 1;
    },
  );
}
