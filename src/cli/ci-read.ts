// `pr checks`, `run list` and `run view` for a repository the agent's own gh cannot read.
// Every GitHub read goes through `read`, which is one gated repo.read request (or a read
// covered by an existing read rule). Output follows gh's non-terminal format.
import type { FlagSpec } from './completion.ts';
import { UsageError } from './repository-fetch.ts';

export const CI_READ_COMMANDS = ['pr checks', 'run list', 'run view'] as const;
export type CiCommand = typeof CI_READ_COMMANDS[number];

export interface CiDeps {
  repo: string;
  /** One repository GET through the gate; resolves to the parsed JSON (or text for a job log). */
  read(path: string): Promise<any>;
  parse(argv: string[], specs: FlagSpec[], command: string): { flags: Record<string, string | string[] | boolean>; positional: string[] };
  out(text: string): void;
  err(text: string): void;
  jq(json: string, expression: string): string;
  branch(): Promise<string | null>;
  now?: () => number;
}

const common: FlagSpec[] = [{ long: 'repo', short: 'R', kind: 'string' }, { long: 'json', kind: 'string' }, { long: 'jq', short: 'q', kind: 'string' }, { long: 'help', short: 'h', kind: 'bool' }];
// Accepted so a clear error can name them; they need a terminal, a browser or GraphQL.
const refused: FlagSpec[] = [{ long: 'web', short: 'w', kind: 'bool' }, { long: 'template', short: 't', kind: 'string' }];
export const CI_FLAG_SPECS: Record<CiCommand, FlagSpec[]> = {
  'pr checks': [...common, ...refused, { long: 'required', kind: 'bool' }, { long: 'watch', kind: 'bool' }, { long: 'fail-fast', kind: 'bool' }, { long: 'interval', short: 'i', kind: 'string' }],
  'run list': [...common, { long: 'limit', short: 'L', kind: 'string' }, { long: 'branch', short: 'b', kind: 'string' }, { long: 'user', short: 'u', kind: 'string' },
    { long: 'event', short: 'e', kind: 'string' }, { long: 'status', short: 's', kind: 'string' }, { long: 'commit', short: 'c', kind: 'string' }, { long: 'created', kind: 'string' },
    { long: 'workflow', short: 'w', kind: 'string' }, { long: 'all', short: 'a', kind: 'bool' }, { long: 'template', short: 't', kind: 'string' }],
  'run view': [...common, ...refused, { long: 'job', short: 'j', kind: 'string' }, { long: 'log', kind: 'bool' }, { long: 'log-failed', kind: 'bool' },
    { long: 'verbose', short: 'v', kind: 'bool' }, { long: 'attempt', short: 'a', kind: 'string' }, { long: 'exit-status', kind: 'bool' }],
};

export const CI_HELP = `Without a GitHub login here, or when it cannot read the repository, gh-gate pr checks, run list and run
view read through the gate: public repositories without asking, others after the human approves each read
or allows reading the repository. Job logs always need the human or their own permission. Output follows gh's non-terminal format.
Not available through the gate: --web, --watch, --required, --template.
run view --log prints each job's log (its last 4 MiB when longer), like gh: job, step, line. --log-failed prints only the failed steps' lines.
`;

const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'stale']);
const enc = encodeURIComponent;
function id(value: string, what: string): string {
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new UsageError(`invalid ${what}: ${value}`);
  return value;
}

/** Go's time.Duration formatting, rounded to seconds, as gh prints elapsed times. */
export function elapsed(ms: number): string {
  const total = Math.round(ms / 1000);
  if (!Number.isFinite(total) || total <= 0) return '0s';
  const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  return h ? `${h}h${m}m${s}s` : m ? `${m}m${s}s` : `${s}s`;
}
const span = (start?: string | null, end?: string | null) => start && end ? Date.parse(end) - Date.parse(start) : 0;

/** gh's fuzzy relative time. */
export function ago(iso: string, now: number): string {
  const diff = now - Date.parse(iso), minutes = Math.floor(diff / 60000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (minutes < 1) return 'less than a minute ago';
  if (hours < 1) return `about ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  if (days < 1) return `about ${hours} hour${hours === 1 ? '' : 's'} ago`;
  if (days < 30) return `about ${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function symbol(status: string, conclusion: string | null): string {
  if (status !== 'completed') return '*';
  if (conclusion === 'success') return '✓';
  if (conclusion && FAILED.has(conclusion)) return 'X';
  return '-';
}

/** Print selected JSON fields, optionally through jq, like gh --json/--jq. */
function emitJson(deps: CiDeps, flags: Record<string, any>, items: any, fields: string[]): number {
  const wanted = String(flags.json).split(',').map(v => v.trim()).filter(Boolean);
  const unknown = wanted.filter(f => !fields.includes(f));
  if (!wanted.length || unknown.length) throw new UsageError(`${unknown.length ? `Unknown JSON field: ${unknown.join(', ')}\n` : ''}Available fields:\n${fields.map(f => `  ${f}`).join('\n')}`);
  const pick = (v: any) => Object.fromEntries(wanted.map(f => [f, v[f]]));
  const text = JSON.stringify(Array.isArray(items) ? items.map(pick) : pick(items), null, 2) + '\n';
  deps.out(typeof flags.jq === 'string' ? deps.jq(text, flags.jq) : text);
  return 0;
}

function refuse(flags: Record<string, any>, names: string[]) {
  for (const name of names) if (flags[name] !== undefined) throw new UsageError(`--${name} is not available when reading through gh-gate`);
}

// ---------- pr checks ----------
const CHECK_FIELDS = ['bucket', 'completedAt', 'description', 'event', 'link', 'name', 'startedAt', 'state', 'workflow'];
function checkBucket(state: string): string {
  if (state === 'SUCCESS') return 'pass';
  if (['SKIPPED', 'NEUTRAL'].includes(state)) return 'skipping';
  if (state === 'CANCELLED') return 'cancel';
  if (['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(state)) return 'fail';
  return 'pending';
}

/** A missing token permission (403), not a rate limit, SSO enforcement or a human rejection. */
const denied = (e: unknown) => {
  const text = String((e as Error)?.message ?? e);
  return /HTTP 403\b|not accessible by/i.test(text) && !/rate limit|SAML|single sign-on|\bSSO\b/i.test(text);
};

async function prChecks(deps: CiDeps, flags: Record<string, any>, positional: string[]): Promise<number> {
  refuse(flags, ['web', 'watch', 'required', 'fail-fast', 'interval', 'template']);
  if (positional.length > 1) throw new UsageError('supply at most one pull request number, URL or branch');
  const root = `repos/${deps.repo}`;
  let pr: any;
  const arg = positional[0]?.replace(/^#/, '');
  const url = arg && /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(arg);
  if (url && url[1].toLowerCase() !== deps.repo) throw new UsageError(`pull request URL is in ${url[1]}, not ${deps.repo}`);
  const number = url ? url[2] : arg && /^\d+$/.test(arg) ? arg : null;
  if (number) pr = await deps.read(`${root}/pulls/${id(number, 'pull request number')}`);
  else {
    const branch = arg ?? await deps.branch();
    if (!branch) throw new UsageError('could not determine the current branch; supply a pull request number');
    const owner = deps.repo.split('/')[0];
    const found = await deps.read(`${root}/pulls?head=${enc(`${owner}:${branch}`)}&state=open`);
    if (!Array.isArray(found) || !found.length) { deps.err(`no pull requests found for branch "${branch}"\n`); return 1; }
    pr = found[0];
  }
  const sha = pr?.head?.sha, ref = pr?.head?.ref;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('GitHub returned a pull request without a head commit');
  let runs: any;
  try { runs = await deps.read(`${root}/commits/${sha}/check-runs?per_page=100`); }
  catch (e) {
    // Fine-grained tokens cannot read check runs (there is no Checks permission), but they can read
    // Actions: list the commit's workflow jobs instead. Checks from other apps are then missing.
    if (!denied(e)) throw e;
    deps.err('note: this login cannot read check runs; showing GitHub Actions jobs only (one more read for the runs and one per run)\n');
    const list = await deps.read(`${root}/actions/runs?head_sha=${sha}&per_page=100`);
    const jobs: any[] = [];
    for (const run of list?.workflow_runs ?? []) jobs.push(...((await deps.read(`${root}/actions/runs/${id(String(run.id), 'run ID')}/jobs?per_page=100`))?.jobs ?? []));
    runs = { check_runs: jobs.map(j => ({ ...j, output: {}, workflow: j.workflow_name ?? '' })) };
  }
  let status: any;
  // Commit statuses are a separate token permission: a login without it still shows its check runs.
  try { status = await deps.read(`${root}/commits/${sha}/status?per_page=100`); }
  catch (e) { if (!denied(e)) throw e; deps.err('note: this login cannot read commit statuses; they are not shown\n'); }
  const checks: any[] = [];
  // Keep the newest check run per name, as gh does.
  const latest = new Map<string, any>();
  for (const c of runs?.check_runs ?? []) {
    const prev = latest.get(c.name);
    if (!prev || Date.parse(c.started_at ?? 0) > Date.parse(prev.started_at ?? 0)) latest.set(c.name, c);
  }
  for (const c of latest.values()) {
    const state = c.status === 'completed' ? String(c.conclusion ?? 'neutral').toUpperCase() : String(c.status).toUpperCase();
    checks.push({ name: c.name, state, bucket: checkBucket(state), startedAt: c.started_at ?? '', completedAt: c.completed_at ?? '', link: c.html_url ?? c.details_url ?? '',
      description: c.output?.title ?? '', event: '', workflow: c.workflow ?? '', elapsed: c.status === 'completed' ? span(c.started_at, c.completed_at) : 0 });
  }
  for (const s of status?.statuses ?? []) {
    const state = String(s.state).toUpperCase();
    checks.push({ name: s.context, state, bucket: checkBucket(state), startedAt: s.created_at ?? '', completedAt: s.updated_at ?? '', link: s.target_url ?? '', description: s.description ?? '', event: '', workflow: '', elapsed: span(s.created_at, s.updated_at) });
  }
  if (!checks.length) { deps.err(`no checks reported on the '${ref ?? sha}' branch\n`); return 1; }
  if (flags.json !== undefined) return emitJson(deps, flags, checks, CHECK_FIELDS);
  for (const c of checks) deps.out(`${c.name}\t${c.bucket}\t${c.elapsed > 0 ? elapsed(c.elapsed) : '0'}\t${c.link}\t${c.description}\n`);
  if (checks.some(c => c.bucket === 'fail')) return 1;
  return checks.some(c => c.bucket === 'pending') ? 8 : 0;
}

// ---------- run list / run view ----------
const RUN_FIELDS = ['attempt', 'conclusion', 'createdAt', 'databaseId', 'displayTitle', 'event', 'headBranch', 'headSha', 'name', 'number', 'startedAt', 'status', 'updatedAt', 'url', 'workflowDatabaseId', 'workflowName'];
function runJson(r: any) {
  return { attempt: r.run_attempt, conclusion: r.conclusion ?? '', createdAt: r.created_at, databaseId: r.id, displayTitle: r.display_title, event: r.event, headBranch: r.head_branch,
    headSha: r.head_sha, name: r.name, number: r.run_number, startedAt: r.run_started_at, status: r.status, updatedAt: r.updated_at, url: r.html_url, workflowDatabaseId: r.workflow_id, workflowName: r.name };
}
function jobJson(j: any) {
  return { completedAt: j.completed_at ?? '', conclusion: j.conclusion ?? '', databaseId: j.id, name: j.name, startedAt: j.started_at ?? '', status: j.status, url: j.html_url,
    steps: (j.steps ?? []).map((s: any) => ({ conclusion: s.conclusion ?? '', name: s.name, number: s.number, status: s.status })) };
}

async function runList(deps: CiDeps, flags: Record<string, any>, positional: string[]): Promise<number> {
  refuse(flags, ['template']);
  if (positional.length) throw new UsageError('run list takes no arguments');
  const limit = flags.limit === undefined ? 20 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError('invalid limit');
  if (limit > 100) throw new UsageError('through gh-gate, run list returns at most 100 runs (--limit 100)');
  const root = `repos/${deps.repo}`, query = new URLSearchParams({ per_page: String(limit) });
  for (const [flag, key] of [['branch', 'branch'], ['user', 'actor'], ['event', 'event'], ['status', 'status'], ['commit', 'head_sha'], ['created', 'created']] as const) {
    if (typeof flags[flag] === 'string') query.set(key, flags[flag]);
  }
  let path = `${root}/actions/runs`;
  if (typeof flags.workflow === 'string') {
    let workflow = flags.workflow;
    if (!/^\d+$/.test(workflow)) {
      const all = await deps.read(`${root}/actions/workflows?per_page=100`);
      const match = (all?.workflows ?? []).filter((w: any) => w.name === workflow || w.path?.split('/').at(-1) === workflow);
      if (match.length !== 1) throw new UsageError(`could not find exactly one workflow named ${workflow}`);
      workflow = String(match[0].id);
    }
    path = `${root}/actions/workflows/${id(workflow, 'workflow ID')}/runs`;
  }
  const runs = (await deps.read(`${path}?${query}`))?.workflow_runs ?? [];
  if (flags.json !== undefined) return emitJson(deps, flags, runs.map(runJson), RUN_FIELDS);
  if (!runs.length) { deps.err('no runs found\n'); return 0; }
  const now = deps.now?.() ?? Date.now();
  for (const r of runs) {
    const time = r.status === 'completed' ? span(r.run_started_at, r.updated_at) : now - Date.parse(r.run_started_at);
    deps.out([r.status, r.conclusion ?? '', r.display_title, r.name, r.head_branch ?? '', r.event, r.id, elapsed(time), r.run_started_at ?? r.created_at].join('\t') + '\n');
  }
  return 0;
}

const second = (value: unknown) => { const t = Date.parse(String(value ?? '')); return Number.isNaN(t) ? NaN : Math.floor(t / 1000); };
/** gh prints control characters in logs in caret notation (ESC as ^[), never raw. */
const caret = (line: string) => line.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, c => c === '\x7f' ? '^?' : `^${String.fromCharCode(c.charCodeAt(0) + 64)}`);
/** Lines that open a step's own log: a run or action step, a post step, the job's completion. */
const STEP_START = /^\uFEFF?\S+ (?:##\[group\]Run |Post job cleanup\.|Cleaning up orphan processes)/;
const STEP_FAILED = /^\uFEFF?\S+ ##\[error\]Process completed with exit code \d+\.$/;
/**
 * gh reads the run's log archive, which has one file per step. The gate reads one job log, so split
 * it the same way: a step owns the lines from its opening line until the next step opens. A step
 * opens at a known first line or after the previous step's exit error, and never before its own
 * start time; a line after the current step's completion second moves on too. Skipped steps print
 * nothing. With failedOnly, print only failed steps' lines, or the whole log when none is marked.
 */
export function printLog(deps: Pick<CiDeps, 'out'>, job: any, text: string, failedOnly = false) {
  const steps = (Array.isArray(job.steps) ? job.steps : []).filter((st: any) => st?.started_at && st.conclusion !== 'skipped')
    .map((st: any) => ({ number: Number(st.number), name: String(st.name), start: second(st.started_at), end: st.completed_at ? second(st.completed_at) : Infinity, failed: st.conclusion === 'failure' }))
    .filter((st: any) => !Number.isNaN(st.start)).sort((a: any, b: any) => a.number - b.number);
  const lines = String(text).split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== '');
  let current = 0, ended = false;
  const owned = lines.map(line => {
    const ts = second(/^\uFEFF?(\S+)/.exec(line)?.[1]);
    if (!Number.isNaN(ts)) {
      while (current + 1 < steps.length && ts >= steps[current + 1].start && (ended || STEP_START.test(line) || ts > steps[current].end)) { current++; ended = false; }
    }
    ended = STEP_FAILED.test(line);
    return steps[current] ?? null;
  });
  const anyFailed = failedOnly && owned.some(step => step?.failed);
  lines.forEach((line, i) => {
    if (anyFailed && !owned[i]?.failed) return;
    deps.out(`${job.name}\t${owned[i]?.name ?? 'UNKNOWN STEP'}\t${caret(line)}\n`);
  });
}

async function runView(deps: CiDeps, flags: Record<string, any>, positional: string[]): Promise<number> {
  refuse(flags, ['web', 'template']);
  if (positional.length > 1) throw new UsageError('supply one run ID');
  const root = `repos/${deps.repo}`;
  const logs = Boolean(flags.log || flags['log-failed']);
  if (flags.log && flags['log-failed']) throw new UsageError('specify only one of --log or --log-failed');
  if (typeof flags.job === 'string') {
    const job = await deps.read(`${root}/actions/jobs/${id(flags.job, 'job ID')}`);
    if (logs) {
      if (flags['log-failed'] && !FAILED.has(job.conclusion)) { deps.err(`job ${job.id} did not fail\n`); return 0; }
      printLog(deps, job, await deps.read(`${root}/actions/jobs/${job.id}/logs`), Boolean(flags['log-failed']));
      return 0;
    }
    if (!positional.length) positional = [String(job.run_id)];
  }
  if (!positional.length) throw new UsageError('supply a run ID: through gh-gate there is no interactive run picker');
  const runId = id(positional[0], 'run ID');
  const attempt = typeof flags.attempt === 'string' ? id(flags.attempt, 'attempt') : null;
  const jobsPath = attempt ? `${root}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100` : `${root}/actions/runs/${runId}/jobs?per_page=100`;
  if (logs) {
    const jobs = ((await deps.read(jobsPath))?.jobs ?? []).filter((j: any) => typeof flags.job !== 'string' || String(j.id) === flags.job);
    const selected = flags['log-failed'] ? jobs.filter((j: any) => FAILED.has(j.conclusion)) : jobs;
    if (!selected.length) { deps.err(flags['log-failed'] ? 'no failed jobs found in this run\n' : 'no jobs found in this run\n'); return flags['log-failed'] ? 0 : 1; }
    for (const job of selected) printLog(deps, job, await deps.read(`${root}/actions/jobs/${job.id}/logs`), Boolean(flags['log-failed']));
    return 0;
  }
  const run = await deps.read(attempt ? `${root}/actions/runs/${runId}/attempts/${attempt}` : `${root}/actions/runs/${runId}`);
  const jobs = ((await deps.read(jobsPath))?.jobs ?? []).filter((j: any) => typeof flags.job !== 'string' || String(j.id) === flags.job);
  const failed = run.status === 'completed' && FAILED.has(run.conclusion);
  if (flags.json !== undefined) return emitJson(deps, flags, { ...runJson(run), jobs: jobs.map(jobJson) }, [...RUN_FIELDS, 'jobs']);
  const now = deps.now?.() ?? Date.now();
  const pr = run.pull_requests?.[0]?.number;
  deps.out(`\n${symbol(run.status, run.conclusion)} ${run.head_branch ?? ''} ${run.name}${pr ? ` ${deps.repo}#${pr}` : ''} · ${run.id}${attempt ? ` (Attempt #${attempt})` : ''}\n`);
  deps.out(`Triggered via ${run.event} ${ago(run.run_started_at ?? run.created_at, now)}\n\n`);
  if (jobs.length) {
    deps.out('JOBS\n');
    for (const j of jobs) {
      const time = j.status === 'completed' ? ` in ${elapsed(span(j.started_at, j.completed_at))}` : '';
      deps.out(`${symbol(j.status, j.conclusion)} ${j.name}${time} (ID ${j.id})\n`);
      if (flags.verbose || FAILED.has(j.conclusion)) for (const s of j.steps ?? []) deps.out(`  ${symbol(s.status, s.conclusion)} ${s.name}\n`);
    }
    deps.out('\n');
  }
  const annotated = jobs.filter((j: any) => FAILED.has(j.conclusion));
  const notes: string[] = [];
  for (const j of annotated) {
    let list: any;
    // Annotations are a Checks read, which fine-grained tokens cannot do: skip them, like a run with none.
    try { list = await deps.read(`${root}/check-runs/${j.id}/annotations?per_page=100`); }
    catch (e) { if (denied(e)) break; throw e; }
    for (const a of list ?? []) {
      notes.push(`${a.annotation_level === 'failure' ? 'X' : '!'} ${a.message}\n${j.name}: ${a.path}#${a.start_line}\n\n`);
    }
  }
  if (notes.length) deps.out(`ANNOTATIONS\n${notes.join('')}`);
  deps.out('\n');
  if (failed) deps.out(`To see what failed, try: gh-gate run view ${run.id} --log-failed\n`);
  else if (run.status === 'completed') deps.out(`For more information about a job, try: gh-gate run view --job=<job-id>\n`);
  deps.out(`View this run on GitHub: ${run.html_url}\n`);
  return flags['exit-status'] && failed ? 1 : 0;
}

export function ciCommand(argv: readonly string[]): CiCommand | null {
  return CI_READ_COMMANDS.find(c => c.split(' ').every((part, i) => argv[i] === part)) ?? null;
}

export async function gatedCiCommand(command: CiCommand, argv: string[], deps: CiDeps): Promise<number> {
  const { flags, positional } = deps.parse(argv, CI_FLAG_SPECS[command], command);
  if (flags.jq !== undefined && flags.json === undefined) throw new UsageError('cannot use `--jq` without specifying `--json`');
  if (command === 'pr checks') return prChecks(deps, flags, positional);
  if (command === 'run list') return runList(deps, flags, positional);
  return runView(deps, flags, positional);
}
