import { isDeepStrictEqual } from 'node:util';
import type { PrCreationHeadRepository } from '../shared/pr-creation.ts';
import type { CommitInfo } from '../shared/types.ts';
import { isSafeBranch, REPO_RE, SHA_RE, validatePrHeadRepo } from '../shared/validate.ts';
import { positiveId, repositoryIdentity } from './github-identity.ts';
import type { PrCreationApi } from './pr-creation.ts';
import * as github from './github.ts';
import { parseDiff } from '../../ui/diff-parse.js';

function networkRoot(value: any): number {
  if (typeof value.fork !== 'boolean') throw new Error('GitHub did not identify the repository fork network');
  const id = value.fork ? value.source?.id : value.id;
  positiveId(id);
  return id;
}

export function forkHeadIdentity(value: any, repo: string): PrCreationHeadRepository {
  repositoryIdentity(value, repo);
  const { login: owner, type: ownerType } = value.owner ?? {}, fullName = value.full_name;
  if (typeof value.node_id !== 'string' || !/^[A-Za-z0-9_+=/-]{1,256}$/.test(value.node_id)
    || (ownerType !== 'User' && ownerType !== 'Organization')
    || typeof fullName !== 'string' || !REPO_RE.test(fullName) || owner !== fullName.split('/')[0]) {
    throw new Error('GitHub did not identify the fork head repository');
  }
  return { id: value.id, nodeId: value.node_id, fullName, owner, ownerType };
}

export async function forkRepositories(api: PrCreationApi, repo: string, headRepo: string, expected?: PrCreationHeadRepository) {
  headRepo = validatePrHeadRepo(repo, headRepo);
  const base = await api(`repos/${repo}`);
  repositoryIdentity(base, repo);
  const head = await api(`repos/${headRepo}`);
  const headRepository = forkHeadIdentity(head, headRepo);
  if (head.archived !== false || head.disabled !== false) throw new Error('fork head repository is archived, disabled or its writable state is unknown');
  if (headRepository.id === base.id || networkRoot(base) !== networkRoot(head)) throw new Error('head and base repositories must be different members of the same GitHub fork network');
  // Refresh can fill in the owner type for older plans after verifying their other identity fields.
  if (expected && !isDeepStrictEqual({ ...expected, ownerType: expected.ownerType === undefined ? headRepository.ownerType : expected.ownerType }, headRepository)) throw new Error('fork head repository identity changed; submit a new request');
  return { base, headRepository };
}

export async function branchSha(api: PrCreationApi, repo: string, ref: string): Promise<string> {
  if (!isSafeBranch(ref)) throw new Error('invalid PR branch');
  const value = await api(`repos/${repo}/branches/${encodeURIComponent(ref)}`);
  if (value?.name !== ref || typeof value.commit?.sha !== 'string' || !SHA_RE.test(value.commit.sha)) {
    throw new Error('GitHub did not identify the requested PR branch and commit');
  }
  return value.commit.sha;
}

export function checkForkPins(actual: { headSha: string; baseSha: string }, expected: { headSha: string; baseSha?: string }): void {
  if (actual.headSha !== expected.headSha) throw new Error('fork head branch changed from the pinned commit; submit a new request');
  if (expected.baseSha !== undefined && actual.baseSha !== expected.baseSha) throw new Error('base branch changed from the pinned commit; refresh and review again');
}

function compareRoute(repo: string, owner: string, baseSha: string, headSha: string): string {
  // The commits are immutable and the fork's actual branch was checked by its full repository name.
  return `repos/${repo}/compare/${baseSha}...${owner}:${headSha}`;
}

function comparisonCommits(value: any, baseSha: string, headSha: string): CommitInfo[] {
  const mergeBase = value?.merge_base_commit?.sha;
  if (value?.base_commit?.sha !== baseSha || typeof mergeBase !== 'string' || !SHA_RE.test(mergeBase)
    || !Array.isArray(value.commits) || value.commits.length !== value.total_commits || value.commits.length !== value.ahead_by
    || value.commits.at(-1)?.sha !== headSha) {
    throw new Error('GitHub did not return the full pinned fork comparison; verify the commits and split large changes');
  }
  const seen = new Set<string>();
  return value.commits.map(({ sha, commit }: any) => {
    if (typeof sha !== 'string' || !SHA_RE.test(sha) || seen.has(sha) || typeof commit?.message !== 'string'
      || typeof commit.author?.name !== 'string' || !Number.isFinite(Date.parse(commit.author?.date))) throw new Error('invalid fork comparison commit');
    seen.add(sha);
    // Not trim(): it also drops characters that cannot be seen, such as U+2028 and U+FEFF.
    const [subject, ...body] = commit.message.replace(/[ \t\r\n]+$/, '').split('\n');
    return { sha, author: commit.author.name, date: commit.author.date, subject, body: body.join('\n').replace(/^[ \t\r\n]+/, '') };
  });
}

const DIFF_STATUS: Record<string, string> = { added: 'added', removed: 'deleted', modified: 'modified', changed: 'modified', renamed: 'renamed' };
function checkDiff(value: any, diff: string): void {
  // GitHub caps the compare file list at 300, even when commits are paginated.
  if (!Array.isArray(value.files) || value.files.length >= 300 || (diff && !diff.startsWith('diff --git '))) {
    throw new Error('GitHub did not return the full fork diff; split large changes');
  }
  let files = 0, added = 0, removed = 0, hunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { files++; hunk = false; }
    else if (line.startsWith('@@ ')) hunk = true;
    else if (hunk && line.startsWith('+')) added++;
    else if (hunk && line.startsWith('-')) removed++;
  }
  let additions = 0, deletions = 0;
  for (const file of value.files) {
    if (!Number.isSafeInteger(file?.additions) || file.additions < 0 || !Number.isSafeInteger(file?.deletions) || file.deletions < 0) {
      throw new Error('invalid fork comparison file counts');
    }
    additions += file.additions;
    deletions += file.deletions;
  }
  if (files !== value.files.length || added !== additions || removed !== deletions) {
    throw new Error('GitHub returned an incomplete fork diff; split large changes');
  }
  // The same files in the same order, read as the page reads them: equal counts alone could hide one file behind another.
  const shown = parseDiff(diff, { check: true });
  const same = shown.length === files && value.files.every((file: any, i: number) => {
    const f = shown[i], id = file.status === 'removed' ? f.git!.oldSha : f.git!.newSha;
    return DIFF_STATUS[file.status] === f.status && file.filename === f.newPath && (file.previous_filename ?? file.filename) === f.oldPath
      // Without an ID the content is unchanged: a rename or a change of mode alone.
      && (id === null ? file.additions + file.deletions === 0 : typeof file.sha === 'string' && file.sha.startsWith(id));
  });
  if (!same) throw new Error('the fork diff does not match the list of changed files that GitHub reports; rename files with unusual names, or push the branch to this repository');
}

export async function readForkHead(input: {
  repo: string; headRepo: string; head: string; base: string;
  expected?: { headSha: string; baseSha?: string }; identity?: PrCreationHeadRepository; repositoryId?: number;
  comparison?: boolean;
}, beforeRead: () => Promise<void>) {
  const { repo, headRepo, head } = input;
  return github.withCompareCredential(async (api, compareDiff) => {
    const read: PrCreationApi = path => api(path, 'GET', undefined, beforeRead);
    const { base: repository, headRepository } = await forkRepositories(read, repo, headRepo, input.identity);
    if (input.repositoryId !== undefined && repository.id !== input.repositoryId) throw new Error('base repository identity changed; submit a new request');
    const base = input.base || repository.default_branch;
    if (typeof base !== 'string' || !isSafeBranch(base)) throw new Error('invalid PR base branch');
    const headSha = await branchSha(read, headRepo, head);
    const baseSha = await branchSha(read, repo, base);
    const pins = { headSha, baseSha };
    if (input.expected) checkForkPins(pins, input.expected);
    let commits: CommitInfo[] = [], diff = '';
    if (input.comparison) {
      const path = compareRoute(repo, headRepository.owner, baseSha, headSha);
      const result = await read(path);
      if (result?.ahead_by === 0) throw new Error(`no commits between ${base} and ${head}`);
      commits = comparisonCommits(result, baseSha, headSha);
      diff = await compareDiff(path, beforeRead);
      checkDiff(result, diff);
    }
    return { base, ...pins, commits, diff, headRepository, repositoryId: repository.id as number };
  }, beforeRead);
}
