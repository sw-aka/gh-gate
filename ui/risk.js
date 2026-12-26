// Risk levels, one per request type. Plain data and
// small functions with no DOM, so the page and the tests read the same table.
//
//   read          Read only or private: green Approve, neutral note.
//   write         Ordinary write, easy to undo: green Approve, no notice unless a module adds one
//                 (a Comment review has a neutral one from noticeOf below, like its other decisions).
//   hard          Hard to undo or exposes something: filled red Approve, red notice under the title.
//   irreversible  Cannot be undone and large: filled red Approve, red notice under the title.
//
// A level is a string, or a function of the draft (the options as currently chosen, saved or not)
// and the request, for types whose risk depends on an option.

import { rulesWiden } from './rules-diff.js';

export const RISK_LEVELS = Object.freeze(['read', 'write', 'hard', 'irreversible']);

const when = (test, high, low = 'write') => (draft, req) => (test(draft ?? {}, req ?? {}) ? high : low);
const isTrue = (key) => (draft) => draft[key] === true;
// A published review follows its decision. Approve counts toward required approvals and the approver
// cannot take it back; Request changes blocks merging until it is dismissed. Only Comment is an
// ordinary write; a missing or unknown decision never looks safe.
const reviewDecisionRisk = (draft) => (draft ?? {}).event === 'COMMENT' ? 'write' : 'hard';

// Settings whose "off" removes a protection of the repository.
const SECURITY_SETTINGS = { 'enable-advanced-security': 'GitHub Advanced Security', 'enable-secret-scanning': 'secret scanning', 'enable-secret-scanning-push-protection': 'push protection' };
const listWords = (words) => words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join('');
/** One sentence per change of a repo.edit draft that exposes the repository or removes a protection. */
function repoEditDangers(draft = {}, req = {}) {
  const saved = req?.operation?.snapshot?.repoEdit, now = saved?.settings ?? {};
  const out = [];
  if (draft.visibility !== undefined && now.visibility !== draft.visibility) out.push(`Changes the repository visibility to ${draft.visibility}.`);
  if (draft['default-branch'] !== undefined && draft['default-branch'] !== saved?.repository?.default_branch) out.push(`Changes the default branch to ${draft['default-branch']}.`);
  // A setting GitHub could not return (null) may be on now.
  const off = Object.keys(SECURITY_SETTINGS).filter((key) => draft[key] === false && now[key] !== false);
  if (off.length) out.push(`Turns off ${listWords(off.map((key) => SECURITY_SETTINGS[key]))}.`);
  return out;
}

// A private repository that a new key, fork or copy makes readable by others.
const deployKeyOnPrivate = (req) => req?.operation?.snapshot?.repoAdmin?.repository?.private === true;
const forkUnknown = (evidence) => typeof evidence?.source?.private !== 'boolean' || !evidence.owner?.login;
function forkExposes(req) {
  const evidence = req?.operation?.snapshot?.repoFork?.evidence;
  // Until GitHub was read, nobody knows whose copy of what it is.
  return forkUnknown(evidence) || evidence.source.private && evidence.owner.login.toLowerCase() !== String(evidence.source.owner?.login ?? '').toLowerCase();
}
const createPublishesPrivate = (draft, req) => req?.operation?.snapshot?.repoCreate?.template?.private === true && draft?.visibility === 'public' && draft?.template !== undefined;

// A rule change is dangerous whenever the resulting rules allow something they did not before.
const rulesChangeRisk = (draft, req) => {
  const current = req?.operation?.snapshot?.current;
  return current && Array.isArray(draft?.operations) && !rulesWiden(current, draft) ? 'write' : 'hard';
};

export const RISK = Object.freeze({
  // Local only: gh-gate's own automatic approval rules.
  'approvals.update': rulesChangeRisk,
  // Does nothing: a request to try gh-gate out.
  'gate.test': 'read',

  // Read only or private.
  'repo.read': 'read',
  'repo.fetch': 'read',
  'project.read': 'read',
  'pr.review-start': 'read',
  'pr.file-viewed': 'read',
  'pr.file-unviewed': 'read',

  // Issues and comments.
  'issue.create': 'write',
  'issue.edit': 'write',
  'issue.close': 'write',
  'issue.reopen': 'write',
  'issue.comment': 'write',
  'issue.lock': 'write',
  'issue.unlock': 'write',
  'issue.pin': 'write',
  'issue.unpin': 'write',
  'issue.sub-add': 'write',
  'issue.sub-remove': 'write',
  'issue.sub-reorder': 'write',
  'issue.block-add': 'write',
  'issue.block-remove': 'write',
  'issue.close-duplicate': 'write',
  'issue.develop': 'write',
  'issue.react': 'write',
  'issue.unreact': 'write',
  'issue.transfer': 'hard',
  'issue.delete': 'irreversible',
  'issue.comment-last': when((d) => d.mode === 'delete', 'hard'),
  'pr.comment-last': when((d) => d.mode === 'delete', 'hard'),
  'comment.edit': 'write',
  'comment.pin': 'write',
  'comment.unpin': 'write',
  'comment.react': 'write',
  'comment.unreact': 'write',
  'comment.delete': 'hard',
  'discussion.create': 'write',
  'discussion.edit': 'write',
  'discussion.comment': 'write',

  // Pull requests, pushes, branches.
  'pr.create': 'write',
  'pr.edit': 'write',
  'pr.comment': 'write',
  'pr.close': 'write',
  'pr.reopen': 'write',
  'pr.ready': 'write',
  'pr.draft': 'write',
  'pr.lock': 'write',
  'pr.unlock': 'write',
  'pr.react': 'write',
  'pr.unreact': 'write',
  'pr.update-branch': 'write',
  'pr.merge': 'hard',
  'stack.create': when(isTrue('force-with-lease'), 'hard'),
  'stack.sync': when(isTrue('force-with-lease'), 'hard'),
  'stack.link': 'write',
  'stack.unstack': 'write',
  'stack.merge': 'hard',
  'git.push': when(isTrue('force-with-lease'), 'hard'),
  'tag.push': 'write',
  'branch.rename': 'hard',
  'branch.delete': 'hard',
  'tag.delete': 'hard',

  // Pull request reviews.
  'pr.review': reviewDecisionRisk,
  'pr.review-comment': 'write',
  'pr.review-reply': 'write',
  'pr.review-comment-edit': 'write',
  'pr.review-file-comment': 'write',
  'pr.review-comment-react': 'write',
  'pr.review-comment-unreact': 'write',
  'pr.review-edit': 'write',
  'pr.review-submit': reviewDecisionRisk,
  'pr.thread-resolve': 'write',
  'pr.thread-unresolve': 'write',
  'pr.review-comment-delete': 'hard',
  'pr.review-dismiss': 'hard',
  'pr.review-discard': 'hard',

  // Repositories.
  // A public repository made from a private template publishes the template's files.
  'repo.create': when(createPublishesPrivate, 'hard'),
  // A fork of a private repository under another owner puts its code under that owner's control.
  'repo.fork': when((_d, req) => forkExposes(req), 'hard'),
  'repo.unarchive': 'write',
  'repo.autolink.create': 'write',
  // A hard reset (force) can drop commits from the destination branch.
  'repo.sync': when(isTrue('force'), 'hard'),
  // A visibility change exposes or hides the repository; a new default branch changes what clones and merges
  // target; switching a security setting off removes a protection.
  'repo.edit': when((d, req) => repoEditDangers(d, req).length > 0, 'hard'),
  // Whoever holds the key can push (write access), or clone a private repository for good.
  'repo.deploy-key.add': when((d, req) => d['allow-write'] === true || deployKeyOnPrivate(req), 'hard'),
  'repo.rename': 'hard',
  'repo.archive': 'hard',
  'repo.autolink.delete': 'hard',
  'repo.deploy-key.delete': 'hard',
  'repo.delete': 'irreversible',

  // Actions, variables, secrets.
  'run.rerun': 'write',
  'run.cancel': 'write',
  'workflow.enable': 'write',
  'workflow.disable': 'write',
  // Runs the workflow's code with the given inputs; what it does (deploy, publish) cannot be taken back here.
  'workflow.run': 'hard',
  'run.delete': 'hard',
  'cache.delete': 'hard',
  'variable.set': 'write',
  'variable.delete': 'hard',
  // Replacing a secret loses the old value for good; creating one is an ordinary write.
  'secret.set': when((_d, req) => req.secretSet?.evidence?.effect === 'replace', 'hard'),
  'secret.delete': 'hard',

  // Labels, milestones, releases, projects.
  'label.create': 'write',
  'label.edit': 'write',
  'label.clone': 'write',
  'label.delete': 'hard',
  'milestone.create': 'write',
  'milestone.edit': 'write',
  'milestone.close': 'write',
  'milestone.reopen': 'write',
  'milestone.delete': 'hard',
  'release.create': 'write',
  'release.edit': 'write',
  'release.edit-asset': 'write',
  // Clobber replaces assets of the same name.
  'release.upload': when(isTrue('clobber'), 'hard'),
  'release.delete-asset': 'hard',
  'release.delete': 'irreversible',
  'project.item-add': 'write',
  'project.item-edit': 'write',
  'project.item-archive': 'write',
  'project.item-delete': 'hard',
});

/** The risk level of a request type with the options in `draft`. Unknown types count as hard, never as safe. */
export function riskOf(type, draft = {}, req = {}) {
  const entry = RISK[type];
  const level = typeof entry === 'function' ? entry(draft, req) : entry;
  return RISK_LEVELS.includes(level) ? level : 'hard';
}

/** Filled red Approve and a red notice for the two upper levels. */
export const isDangerous = (level) => level === 'hard' || level === 'irreversible';

// The default consequence sentence under the title, for types whose screen does not state one itself.
// Screen modules can override it with registerScreen(types, { notice }) in ui/screen.js.
export const NOTICES = Object.freeze({
  'repo.read': 'Read only: nothing changes on GitHub.',
  'repo.fetch': 'Read only: nothing changes on GitHub.',
  'project.read': 'Read only: nothing changes on GitHub.',
  'pr.review-start': 'Private: the pending review is visible only to the acting account until it is submitted.',
  'pr.file-viewed': 'Private: only the acting account sees which files it has viewed.',
  'pr.file-unviewed': 'Private: only the acting account sees which files it has viewed.',
  'issue.delete': 'Deletes the issue and all its comments. This cannot be undone.',
  'repo.delete': 'Deletes the repository with its code, issues, pull requests, wiki, releases and settings. This cannot be undone.',
  'release.delete': 'Deletes the release and its assets. This cannot be undone.',
  'issue.transfer': 'Moves the issue to another repository. People without access there lose access to it.',
  'comment.delete': 'Deletes the comment. This cannot be undone.',
  'pr.review-comment-delete': 'Deletes the review comment. This cannot be undone.',
  'pr.review-dismiss': 'Dismisses the review. Its approval or request for changes stops counting.',
  'pr.review-discard': 'Discards the pending review and all its comments. This cannot be undone.',
  'pr.merge': 'Merges the pull request into its base branch. A merge cannot be undone on GitHub; it can only be reverted with a new commit.',
  'stack.merge': 'Merges every pull request of the stack. A merge cannot be undone on GitHub; it can only be reverted with new commits.',
  'branch.rename': 'Renames the branch. Local clones and links to the old name are not updated.',
  'branch.delete': 'Deletes the branch on GitHub.',
  'tag.delete': 'Deletes the tag on GitHub.',
  'repo.rename': 'Renames the repository. Old links redirect until another repository takes the name.',
  'repo.archive': 'Makes the repository read-only for everyone.',
  'repo.autolink.delete': 'Deletes the autolink.',
  'repo.deploy-key.delete': 'Deletes the deploy key. Anything that uses it loses access.',
  'workflow.run': 'Runs the workflow with these inputs. What the workflow does cannot be taken back here.',
  'run.delete': 'Deletes the workflow run and its logs. This cannot be undone.',
  'cache.delete': 'Deletes the Actions caches. Later runs rebuild them.',
  'variable.delete': 'Deletes the variable. Its value is lost.',
  'secret.delete': 'Deletes the secret. Its value is lost.',
  'label.delete': 'Deletes the label and removes it from every issue and pull request.',
  'milestone.delete': 'Deletes the milestone and removes it from every issue and pull request.',
  'release.delete-asset': 'Deletes the release asset. This cannot be undone.',
  'project.item-delete': 'Removes the item from the project and deletes its field values.',
});

// Option-dependent notices: shown only when the option makes the request dangerous.
const OPTION_NOTICES = {
  'git.push': 'Force push: rewrites the branch on GitHub. Commits that are only on GitHub are lost.',
  'stack.create': 'Force push: rewrites branches on GitHub. Commits that are only on GitHub are lost.',
  'stack.sync': 'Force push: rewrites branches on GitHub. Commits that are only on GitHub are lost.',
  'repo.sync': 'Hard reset: commits that are only on the destination branch are removed.',
  'release.upload': 'Replaces release assets that have the same name.',
  'issue.comment-last': 'Deletes the comment. This cannot be undone.',
  'pr.comment-last': 'Deletes the comment. This cannot be undone.',
  'secret.set': 'Replaces the secret. The old value is lost and cannot be recovered: GitHub never returns secret values.',
};

// The effect of each review decision, in GitHub's words for the decision.
const REVIEW_DECISIONS = Object.freeze({
  APPROVE: ['an Approve', 'It is public and counts toward required approvals.'],
  REQUEST_CHANGES: ['a Request changes', 'It is public and asks for changes; where reviews are required, it blocks merging until it is dismissed or the reviewer approves.'],
  COMMENT: ['a Comment', 'It is public and neither approves nor blocks the pull request.'],
});
/** The notice of pr.review and pr.review-submit: the decision's effect, and for a pending review its comments. */
function reviewDecisionNotice(type, draft, req) {
  const [words, effect] = REVIEW_DECISIONS[draft?.event] ?? ['a', 'It is public.'];
  const target = req?.operation?.target;
  const sentence = `Publishes ${words} review${target ? ` on #${target}` : ''}. ${effect}`;
  if (type !== 'pr.review-submit') return sentence;
  const comments = req?.operation?.snapshot?.pendingReview?.comments;
  const count = Array.isArray(comments) ? comments.length : null;
  const pending = count === null ? 'Its pending comments become public with it.' : count === 0 ? 'It has no pending comments.'
    : count === 1 ? 'Its 1 pending comment becomes public with it.' : `Its ${count} pending comments become public with it.`;
  return `${sentence} ${pending}`;
}

/** The pull request fields a required check can look at. */
const CHECKED_EDITS = ['title', 'body', 'base', 'add-label', 'remove-label'];
// The branch whose pull requests the daemon looked up, for the types that do not name one pull request.
const AUTO_MERGE_BRANCH = { 'run.rerun': 'the branch of the run', 'pr.merge': 'the base branch', 'stack.merge': 'the base branch' };
/**
 * That GitHub can merge a pull request by itself after this approval because auto-merge is on for it,
 * or that this is not known; '' when nothing was found. One sentence for every type: ui/screen.js adds
 * it to the notice under the title. canTriggerAutoMerge in src/daemon/auto-merge.ts mirrors the conditions.
 */
export function autoMergeNotice(type, draft, req) {
  const snap = req?.operation?.snapshot;
  if (!snap) return '';
  const names = [], add = (name, armed) => {
    const text = `${name}${armed.enabled_by ? ` (turned on by ${armed.enabled_by})` : ''}`;
    if (!names.includes(text)) names.push(text);
  };
  const applies = type === 'pr.review' || type === 'pr.review-submit' ? draft?.event === 'APPROVE'
    : type !== 'pr.edit' || CHECKED_EDITS.some((key) => draft?.[key] !== undefined);
  if (applies && snap.pr?.auto_merge) add('this pull request', snap.pr.auto_merge);
  for (const layer of Array.isArray(snap.branches) ? snap.branches : []) {
    const pr = layer?.pr?.pr;
    if (pr?.auto_merge) add(`#${pr.number} into ${pr.base?.ref}`, pr.auto_merge);
  }
  const lists = [snap.autoMerge, snap.actions?.autoMerge, ...(snap.actions?.runs ?? []).map((run) => run?.autoMerge)].filter(Boolean);
  for (const list of lists) for (const pull of list.pulls ?? []) add(`#${pull.number} into ${pull.base}`, pull);
  const branch = AUTO_MERGE_BRANCH[type] ?? 'this branch', forks = lists.filter((list) => list.fork !== undefined);
  return [
    names.length ? `Auto-merge is on for ${names.join(' and ')}: this approval can merge ${names.length === 1 ? 'it' : 'them'} at once.` : null,
    lists.some((list) => list.unknown) ? `gh-gate could not check whether auto-merge is on for ${names.length ? 'another' : 'a'} pull request from ${branch}. If it is, this approval can merge that pull request.` : null,
    forks.length ? `Not checked: pull requests from ${branch} in ${forks[0].fork ?? 'the parent repository'}, the parent of this fork. If auto-merge is on for one, this approval can merge it.` : null,
  ].filter(Boolean).join(' ');
}

/** The default branch a git.push updates without a pull request, or null. */
export function pushedDefaultBranch(req) {
  const snap = req?.type === 'git.push' ? req.operation?.snapshot : null;
  return typeof snap?.default_branch === 'string' && snap.default_branch && snap.ref === `refs/heads/${snap.default_branch}` ? snap.default_branch : null;
}

/** The default notice for a request with these options, or null. */
export function noticeOf(type, draft = {}, req = {}) {
  const level = riskOf(type, draft, req);
  if (type === 'git.push') {
    const main = pushedDefaultBranch({ ...req, type });
    // The push is pinned to the reviewed tip (--force-with-lease=<ref>:<sha>), so a branch that moved is refused, not overwritten.
    const force = !isDangerous(level) ? null : req?.operation?.snapshot?.fast_forward === true ? 'Force push is allowed but not needed: this only adds commits.' : OPTION_NOTICES[type];
    return [force, main ? `Pushes straight to ${main}, the default branch, without a pull request.` : null].filter(Boolean).join(' ') || null;
  }
  if (type === 'pr.review' || type === 'pr.review-submit') return reviewDecisionNotice(type, draft, req);
  if (type === 'repo.edit' && isDangerous(level)) return repoEditDangers(draft, req).join(' ');
  if (type === 'repo.deploy-key.add' && isDangerous(level)) {
    const clone = deployKeyOnPrivate(req) ? ' Whoever holds the matching private key gets permanent access to clone this private repository, outside this approval gate.' : '';
    return draft['allow-write'] === true ? `This deploy key can push to the repository. Its Git writes will not pass through this approval gate.${clone}` : clone.trim();
  }
  if (type === 'repo.fork' && isDangerous(level)) {
    const evidence = req?.operation?.snapshot?.repoFork?.evidence;
    if (forkUnknown(evidence)) return 'gh-gate has not read yet whether this copies a private repository, and whose control the copy is under.';
    return `Copies the private repository ${evidence.source.full_name} to ${evidence.owner.login}: its code and history are then also under that owner's control.`;
  }
  if (type === 'repo.create' && isDangerous(level)) return `Publishes the files of the private template ${req.operation.snapshot.repoCreate.template.full_name} in a public repository.`;
  if (OPTION_NOTICES[type]) return isDangerous(level) ? OPTION_NOTICES[type] : null;
  return NOTICES[type] ?? null;
}

/**
 * The short warning of a dangerous request where there is no room for its notice (inbox rows), or
 * null for a request that is not dangerous. "Cannot be undone" also follows the notice's own words,
 * so a row never reads milder than its page.
 */
export function riskWords(type, draft = {}, req = {}) {
  const level = riskOf(type, draft, req);
  if (!isDangerous(level)) return null;
  return level === 'irreversible' || /cannot be (undone|recovered|taken back)|\b(is|are) lost\b/i.test(noticeOf(type, draft, req) ?? '') ? 'Cannot be undone' : 'Hard to undo';
}
