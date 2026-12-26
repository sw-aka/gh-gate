// Commit title and description for pr.merge, computed the same way for display and execution.
// The daemon stores GitHub's default titles in the reviewed snapshot (snapshot.mergeCommit), so a
// request without an agent title approves and executes exactly the generated title shown.
import { hasDeceptiveCharacters } from './hidden-text.ts';

export type MergeTitleSetting = 'MERGE_MESSAGE' | 'PR_TITLE';
export type SquashTitleSetting = 'PR_TITLE' | 'COMMIT_OR_PR_TITLE';
export type MergeCommitMethod = 'merge' | 'squash';

/** GitHub's documented defaults, used when GET repos/OWNER/REPO omits a setting. */
export const DEFAULT_MERGE_TITLE_SETTING: MergeTitleSetting = 'MERGE_MESSAGE';
export const DEFAULT_SQUASH_TITLE_SETTING: SquashTitleSetting = 'COMMIT_OR_PR_TITLE';

/** Shown for a generated title that has no GitHub-confirmed form (deleted head repository). */
export const UNCONFIRMED_DELETED_HEAD = "GitHub's default title for a pull request whose head repository was deleted could not be confirmed. Check the title, or edit it.";

export interface MergeCommitSnapshot {
  settings: { merge_commit_title: MergeTitleSetting; squash_merge_commit_title: SquashTitleSetting };
  /** False when GitHub's repository response omitted the setting and the documented default was used. */
  settings_reported: { merge_commit_title: boolean; squash_merge_commit_title: boolean };
  /** Head owner login in GitHub's original case, as the classic merge title shows it; null when the head repository is gone. */
  head_owner: string | null;
  commits: number;
  /** The single commit's subject; null unless the PR has exactly one commit and squash needs it. */
  single_commit_subject: string | null;
  /** Null when no title can be generated for that method; problems then says why. */
  titles: Record<MergeCommitMethod, string | null>;
  problems: Partial<Record<MergeCommitMethod, string>>;
  /** Generated titles shown with a caution, because GitHub's own default could not be confirmed. */
  unconfirmed: Partial<Record<MergeCommitMethod, string>>;
}

export interface MergeTitleInput {
  number: number; prTitle: string; headOwner: string | null; headRef: string; commits: number; singleCommitSubject: string | null;
  mergeSetting: MergeTitleSetting; squashSetting: SquashTitleSetting;
}

/** Titles GitHub's merge box offers by default for the merge and squash methods. */
export function defaultMergeTitles(i: MergeTitleInput): { merge: string; squash: string } {
  const prTitle = `${i.prTitle} (#${i.number})`;
  const from = i.headOwner === null ? 'unknown repository' : `${i.headOwner}/${i.headRef}`;
  const merge = i.mergeSetting === 'PR_TITLE' ? prTitle : `Merge pull request #${i.number} from ${from}`;
  const single = i.squashSetting === 'COMMIT_OR_PR_TITLE' && i.commits === 1;
  if (single && typeof i.singleCommitSubject !== 'string') throw new Error('the single commit subject is required for the squash title');
  const squash = single ? `${i.singleCommitSubject} (#${i.number})` : prTitle;
  return { merge, squash };
}

/** Controls, bidi and other invisible characters; a generated title containing one is never used. */
export function hasHiddenCharacters(text: string): boolean {
  return hasDeceptiveCharacters(text) || /[\t\r\n]/.test(text);
}

export function mergeSetting(value: unknown): MergeTitleSetting {
  if (value === undefined || value === null) return DEFAULT_MERGE_TITLE_SETTING;
  if (value === 'MERGE_MESSAGE' || value === 'PR_TITLE') return value;
  throw new Error('GitHub returned an unknown merge_commit_title setting');
}

export function squashSetting(value: unknown): SquashTitleSetting {
  if (value === undefined || value === null) return DEFAULT_SQUASH_TITLE_SETTING;
  if (value === 'PR_TITLE' || value === 'COMMIT_OR_PR_TITLE') return value;
  throw new Error('GitHub returned an unknown squash_merge_commit_title setting');
}

/**
 * Why the approved draft cannot merge: it relies on the generated title of a method that has none.
 * Null for rebase, for a draft with its own title, and when the title exists.
 */
export function mergeCommitProblem(fields: Record<string, unknown>, snapshot: Record<string, any>): string | null {
  const method = fields.method;
  if ((method !== 'merge' && method !== 'squash') || fields.subject !== undefined) return null;
  const merge = snapshot?.mergeCommit;
  if (typeof merge?.titles?.[method] === 'string') return null;
  return typeof merge?.problems?.[method] === 'string' ? merge.problems[method] : "GitHub's default commit title is not loaded; refresh and review again, or enter a commit title";
}

/**
 * The commit_title and commit_message sent with PUT pulls/N/merge. Rebase sends neither (GitHub
 * ignores them). Merge and squash always send both: the approved title (the agent's or human's, else
 * the generated default bound in the snapshot) and the description, blank when none was given, so
 * GitHub never appends its own default description.
 */
export function mergeCommitPayload(fields: Record<string, unknown>, snapshot: Record<string, any>): { commit_title?: string; commit_message?: string } {
  const method = fields.method;
  if (method === 'rebase') {
    if (fields.subject !== undefined || fields.body !== undefined) throw new Error('rebase merges take no commit title or description');
    return {};
  }
  if (method !== 'merge' && method !== 'squash') throw new Error('invalid merge method');
  const generated = snapshot?.mergeCommit?.titles?.[method];
  const title = fields.subject !== undefined ? fields.subject : generated;
  if (typeof title !== 'string' || !title.trim()) throw new Error('this merge request has no reviewed commit title; refresh and review again');
  if (fields.subject === undefined && hasHiddenCharacters(title)) throw new Error('the generated commit title contains hidden characters; enter a commit title');
  const message = fields.body === undefined ? '' : fields.body;
  if (typeof message !== 'string') throw new Error('invalid commit description');
  return { commit_title: title, commit_message: message };
}
