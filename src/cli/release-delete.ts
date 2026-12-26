// Caller-owned local cleanup only. No daemon credentials, paths, commands or remote retry.
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { run, runOk } from '../shared/exec.ts';
import { deleteTagName } from '../shared/release-delete.ts';
import type { WaitResult } from '../shared/types.ts';
import { upstreamRepo } from './upstream.ts';
const git = (args: string[], cwd: string) => runOk('git', args, { cwd, timeoutMs: 30_000, maxStdout: 1024 * 1024 });
export const RELEASE_DELETE_HELP = `gh-gate release delete TAG [--cleanup-tag[=true|false]] [-y|--yes] [-R owner/repo]
Review the release, every asset and the exact retained/deleted remote tag.
--yes skips no gate approval. Repository, tag and cleanup can be edited in review.
Cleanup refuses an absent remote tag before deleting the release. Writes are ordered,
irreversible and never automatically retried; uncertain/partial results need inspection.
Only an omitted -R with waiting and a reserved matching caller Git context can delete
an unchanged local tag after confirmed remote completion. Local failure is reported
separately without changing the remote result or repeating a remote deletion.
--no-wait has no automatic local follow-up. Status/recovery do not perform local cleanup.
--dry-run  --no-wait  --json
`;
export interface DeleteLocal { cwd: string; common: string; head: string; symbolic: string; origin: string; repo: string; tag: string; oid: string }
async function context(cwd: string, repo: string) {
  const common = await realpath(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd));
  const origin = await git(['remote', 'get-url', '--all', 'origin'], cwd);
  if (upstreamRepo(origin) !== repo) throw new Error('caller origin no longer identifies the submitted repository');
  const symbolic = await run('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd });
  if (![0, 1].includes(symbolic.code) || symbolic.truncated) throw new Error('cannot inspect caller HEAD');
  return { common, head: await git(['rev-parse', '--verify', 'HEAD'], cwd), symbolic: symbolic.stdout.trim(), origin };
}
async function tagOID(cwd: string, tag: string) {
  const symbolic = await run('git', ['symbolic-ref', '--quiet', `refs/tags/${tag}`], { cwd });
  if (symbolic.code !== 1) throw new Error('local tag is symbolic or cannot be inspected');
  const value = await git(['show-ref', '--verify', '--hash', `refs/tags/${tag}`], cwd);
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error('local tag is absent or has an unsupported object ID');
  return value;
}
export async function prepareDeleteLocal(repo: string, tag: string, flags: Record<string, any>): Promise<DeleteLocal | undefined> {
  if (flags.repo !== undefined || flags['cleanup-tag'] !== true || flags['no-wait'] || flags['dry-run']) return;
  deleteTagName(tag);
  const cwd = await realpath(await git(['rev-parse', '--show-toplevel'], process.cwd()));
  return { cwd, repo, tag, ...await context(cwd, repo), oid: await tagOID(cwd, tag) };
}
export async function finishDeleteLocal(local: DeleteLocal, result: WaitResult, requestId: string): Promise<void> {
  const d = result.result?.releaseDelete;
  if (result.id !== requestId || result.status !== 'done' || result.type !== 'release.delete' || !d || d.remoteComplete !== true || d.cleanup !== true || !Number.isSafeInteger(d.releaseId) || d.releaseId < 1 || d.repository !== local.repo || result.repo !== local.repo || d.tag !== local.tag || d.tagOID !== local.oid || result.url !== `https://github.com/${local.repo}/releases` || result.result?.url !== result.url) throw new Error('remote completion does not match the reserved repository/tag/OID; local cleanup skipped');
  deleteTagName(d.tag);
  const { cwd, repo, tag, oid, ...reserved } = local;
  if (await realpath(cwd) !== cwd || !isDeepStrictEqual(await context(cwd, repo), reserved)) throw new Error('caller Git context changed while waiting; local cleanup skipped');
  if (await tagOID(cwd, tag) !== oid) throw new Error('local tag changed while waiting; local cleanup skipped');
  // The expected old object is checked atomically by Git. Never follow a symbolic tag.
  await git(['update-ref', '--no-deref', '-d', `refs/tags/${tag}`, oid], cwd);
}
