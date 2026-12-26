import * as github from './github.ts';
import { REPO_RE } from '../shared/validate.ts';
import { closingReferences } from '../../ui/screen.js';

const LIMIT = 50, TITLE_BYTES = 4096;
/** The links GitHub itself acts on, as in `gh-gate pr links` (src/cli/pr-links.ts). */
const QUERY = `query GateClosingIssues($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  number closingIssuesReferences(first:${LIMIT}){totalCount nodes{number title state repository{nameWithOwner}}}
}}}`;

/**
 * Open issues that GitHub closes when the pull request is merged. `title` is null for one that only the
 * description names. `more` counts linked issues past the first 50, which can be closed ones.
 * `otherBase`: the merge does not land on the default branch, so it closes nothing, whatever a message
 * says. Otherwise the page adds the issues that the merged commit messages name (ui/conversation-screens.js).
 */
export interface ClosingIssues { issues: { repo: string; number: number; title: string | null }[]; more: number; otherBase?: true }
export const CLOSES_NOTHING: ClosingIssues = { issues: [], more: 0, otherBase: true };

/**
 * Reads the issues a merge closes. Only a merge into the default branch closes any. `current` is false
 * for a stack layer that is retargeted to the default branch first: GitHub links the issues of its
 * description only then, so they are read from the text. Null: GitHub did not answer; the page says so.
 */
export async function closingIssues(repo: string, pull: { number: number; body: string | null }, current = true, beforeRead?: () => Promise<void>): Promise<ClosingIssues | null> {
  const [owner, name] = repo.split('/');
  const found = new Map<string, ClosingIssues['issues'][number]>();
  let more: number;
  try {
    const answer = await github.api('graphql', 'POST', { query: QUERY, variables: { owner, name, number: pull.number } }, beforeRead);
    const pr = (answer?.data ?? answer)?.repository?.pullRequest, list = pr?.closingIssuesReferences;
    if (answer?.errors?.length || pr?.number !== pull.number || !Array.isArray(list?.nodes) || list.nodes.length > LIMIT || !Number.isSafeInteger(list.totalCount) || list.totalCount < list.nodes.length) return null;
    more = list.totalCount - list.nodes.length;
    for (const issue of list.nodes) {
      const of = issue?.repository?.nameWithOwner;
      if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || typeof issue.title !== 'string' || Buffer.byteLength(issue.title) > TITLE_BYTES || typeof of !== 'string' || !REPO_RE.test(of)) return null;
      if (issue.state === 'OPEN') found.set(`${of.toLowerCase()}#${issue.number}`, { repo: of.toLowerCase(), number: issue.number, title: issue.title });
    }
  } catch { return null; }
  if (!current) {
    for (const { repo: of, number } of closingReferences(pull.body, repo)) {
      if (!found.has(`${of}#${number}`)) found.set(`${of}#${number}`, { repo: of, number, title: null });
    }
  }
  return { issues: [...found.values()].sort((a, b) => a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number), more };
}
