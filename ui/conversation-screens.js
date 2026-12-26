// What the issue, comment, pull request, push and branch pages say: titles that follow the chosen
// options, the rows of "Changes after approval", field captions in plain words and the consequence
// sentences. Plain data and small functions with no DOM, so the page and the tests read the same text.
import { registerScreen, changeRow, removed, closingReferences, commentRef, isResolved } from './screen.js';
import { noticeOf, pushedDefaultBranch } from './risk.js';
import { milestoneLabel } from './metadata-picker.js';
import { changedTextLines } from './text-diff.js';
import { markedText } from './names.js';

const shortId = (sha) => String(sha ?? '').slice(0, 7);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const branchOf = (ref) => String(ref ?? '').replace(/^refs\/(heads|tags)\//, '');

/** The first line of a text, cut to `max` characters, with an ellipsis when anything is left out. */
export function excerpt(text, max = 100) {
  const s = String(text ?? '').replace(/\r/g, '');
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const first = lines[0];
  const cut = first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
  return lines.length > 1 && cut === first ? `${cut} …` : cut;
}

/** "2 lines added, 1 removed" between two texts, or null when they are equal. */
export function lineCounts(before, after) {
  const a = String(before ?? ''), b = String(after ?? '');
  if (a === b) return null;
  const { rows } = changedTextLines(a, b);
  const added = rows.filter((r) => r.kind === '+').length, removed = rows.filter((r) => r.kind === '-').length;
  return `${plural(added, 'line')} added, ${removed} removed`;
}

/**
 * A long text that changes: an excerpt of the current text and a summary pointing at the diff below.
 * `compared` says where the page shows the comparison. An empty text that stays empty is no row.
 */
function textRow(what, before, after, { absent, compared = 'Compared below.' } = {}) {
  if ((before === null || before === '') && String(after ?? '') === '') return null;
  if (before === undefined || before === null || before === '') return changeRow(what, undefined, excerpt(after) || '(empty)', { absent: absent ?? 'Empty' });
  if (String(before) === String(after)) return null;
  return changeRow(what, excerpt(before), `Edited: ${lineCounts(before, after)}. ${compared}`, { tone: 'edit' });
}

/**
 * stack.sync, one layer with an existing pull request: what the daemon's PATCH replaces. GitHub's
 * current title, description and base branch (the layer's saved pull request) against the plan's.
 */
function syncedPullRows(layer, planned, plannedBase, index) {
  const pull = layer?.pr?.pr;
  if (!pull || !planned) return [];
  const name = `#${pull.number}`, rows = [];
  if (typeof planned.title === 'string' && planned.title !== pull.title) rows.push(changeRow(`${name} title`, pull.title, planned.title, { tone: 'edit' }));
  if (typeof planned.body === 'string') rows.push(textRow(`${name} description`, pull.body ?? '', planned.body, { absent: 'None', compared: `Compared under layer ${index + 1} below.` }));
  const base = plannedBase ?? layer.base;
  if (pull.base?.ref && base && base !== pull.base.ref) rows.push(changeRow(`${name} base branch`, pull.base.ref, base, { tone: 'edit' }));
  return rows;
}

/**
 * The pull requests that use a branch about to be deleted, or null when the request does not list them.
 * Only two real lists count as checked: any other value is no list, never a verified "none". An entry
 * without a number, or a `truncated` that is not exactly false, makes the lists a lower bound.
 */
export function deletedBranchPulls(snapshot) {
  const saved = snapshot?.branchPulls;
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.head) || !Array.isArray(saved.base)) return null;
  const list = (value) => value.filter((p) => p && p.number !== undefined && p.number !== null);
  const head = list(saved.head), base = list(saved.base);
  const truncated = saved.truncated !== false || head.length !== saved.head.length || base.length !== saved.base.length;
  // A fork: pull requests opened from the branch in the parent are not read, and GitHub closes them too.
  return { head, base, truncated, ...(typeof saved.fork === 'string' && saved.fork ? { fork: saved.fork } : {}) };
}

// No list: a request saved before the daemon read them has no field; any other value (the daemon saves
// null) means GitHub refused the read. A resolved request cannot be refreshed, so its row does not ask for it.
const branchPullsUnread = (snapshot, resolved = false) => Object.hasOwn(snapshot ?? {}, 'branchPulls')
  ? { now: 'Unknown', row: 'Unknown: GitHub did not let this account list the open pull requests that use this branch. Any that exist are affected.',
    notice: 'GitHub did not let this account list the open pull requests that use this branch: any that exist are affected, and those from this branch are closed.' }
  : { now: 'Not checked', row: `Not checked: this request was prepared by an older version.${resolved ? '' : ' Refresh GitHub state.'}`,
    notice: 'The pull requests that use this branch were not checked: refresh GitHub state.' };
// GitHub documents the retargeting only for a branch whose own pull request was merged; for any other
// deleted base branch it documents nothing, so the row says "affected" and what to expect.
const BASED_PULLS_EFFECT = 'Affected: GitHub moves them to another base branch only if this branch\'s own pull request was merged; otherwise expect GitHub to close them.';

/** branch.delete: the open pull requests GitHub closes with the branch, and those based on it. */
function deletedBranchPullRows(snapshot, name, resolved) {
  const pulls = deletedBranchPulls(snapshot), unread = branchPullsUnread(snapshot, resolved);
  if (!pulls) return [changeRow('Pull requests closed', undefined, unread.row, { absent: unread.now, tone: 'remove' })];
  const lines = (list) => list.map((p) => `#${p.number} ${excerpt(p.title, 80)}`.trim());
  // The daemon reads at most 20 per list, and marks a fork's lists as a lower bound too.
  const cut = pulls.truncated && (!pulls.fork || pulls.head.length >= 20 || pulls.base.length >= 20);
  const elsewhere = pulls.fork ? `Not listed: pull requests opened from this branch in ${pulls.fork}, the parent of this fork. GitHub closes them too.` : null;
  const more = cut ? ['The list is incomplete: more pull requests use this branch.'] : [];
  const row = (what, list, effect) => changeRow(what, list.length ? 'Open' : undefined, [...lines(list), ...(list.length ? effect : []), ...more].join('\n') || null,
    { absent: 'None', keep: true, tone: list.length || more.length ? 'remove' : undefined });
  return [row('Pull requests closed', pulls.head, []), row(`Pull requests based on ${name}`, pulls.base, [BASED_PULLS_EFFECT]),
    ...(elsewhere ? [changeRow(`Pull requests in ${pulls.fork}`, 'Not checked', elsewhere, { keep: true, tone: 'remove' })] : [])];
}

/** At most this many issues that only a message names are listed; the rest is a count. */
const NAMED_LIMIT = 50;

/**
 * The issues GitHub closes with this merge or push, or null when there are none. `messages` are the texts
 * of the merge commits it creates. GitHub also closes what a commit message names once the commit is on the
 * default branch, and does not report those as linked. The state of an issue that only a text names (one
 * without a title here) is not read, so the row never calls it open: it can be closed already, or not exist.
 */
export function closingIssuesRow(req, draft = {}, messages = []) {
  const push = req?.type === 'git.push', snap = req?.operation?.snapshot ?? {};
  // A merge saved before the daemon read the issues has no field. Only a pending one can still be refreshed or decided.
  const old = !push && snap.closesIssues === undefined;
  const saved = push ? pushedDefaultBranch(req) ? { issues: [], more: 0 } : undefined : old && req?.status === 'pending' ? null : snap.closesIssues;
  if (saved === undefined || saved?.otherBase) return null; // decided before the issues were read, or nothing closes
  const own = String(req.repo).toLowerCase(), ref = (i) => `${i.repo === own ? '' : i.repo}#${i.number}`;
  const lines = saved === null && old ? ['Linked issues are not known: this request was prepared by an older version. Only a merge into the default branch closes issues. Refresh GitHub state to check.']
    : saved === null ? [`GitHub did not list the issues linked to this merge, and closes any that are.${isResolved(req) ? '' : ' Refresh GitHub state to try again.'}`]
    : (saved.issues ?? []).map((i) => `${ref(i)} ${i.title === null ? '(named in a description)' : excerpt(i.title, 80)}`);
  // A squash merge lands only its own message; every other way lands the commits as they are.
  const commits = req.type === 'pr.merge' && draft.method === 'squash' ? [] : req.commits ?? [];
  const seen = new Set((saved?.issues ?? []).map(ref)), named = [];
  for (const text of [...commits.map((c) => `${c.subject ?? ''}\n\n${c.body ?? ''}`), ...messages]) {
    for (const issue of closingReferences(text, own)) if (!seen.has(ref(issue))) { seen.add(ref(issue)); named.push(`${ref(issue)} (named in a commit message)`); }
  }
  lines.push(...named.slice(0, NAMED_LIMIT));
  if (named.length > NAMED_LIMIT) lines.push(`${named.length - NAMED_LIMIT} more, named in commit messages.`);
  if (saved?.more) lines.push(`The list is incomplete: ${plural(saved.more, 'more linked issue')}, open or already closed.`);
  const open = (saved?.issues ?? []).some((i) => i.title !== null), unread = named.length > 0 || (saved?.issues ?? []).some((i) => i.title === null);
  const state = saved === null ? 'Not known' : !open ? 'Not checked' : unread ? 'Open; not checked for those only named' : 'Open';
  return lines.length ? changeRow('Closes issues', state, lines.join('\n'), { tone: 'edit' }) : null;
}

/** "issue #7" or "pull request #42" from a comment's GitHub URL, or null. */
export function commentParent(comment) {
  const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/(\d+)(?:#|$)/.exec(String(comment?.html_url ?? ''));
  return m ? `${m[1] === 'pull' ? 'pull request' : 'issue'} #${m[2]}` : null;
}

// GitHub's mergeable_state values in words.
const MERGEABILITY = {
  clean: 'No conflicts; ready to merge',
  dirty: 'Has merge conflicts',
  blocked: 'Blocked by branch protection',
  behind: 'Behind the base branch',
  unstable: 'No conflicts; some checks are failing',
  has_hooks: 'No conflicts; GitHub runs pre-receive hooks',
  draft: 'Draft; cannot be merged yet',
  unknown: 'Mergeability not computed yet',
};
/** GitHub's mergeable_state as words, "Mergeability pending" when GitHub has not reported it. */
export const mergeabilityText = (state) => state ? MERGEABILITY[state] ?? String(state) : 'Mergeability pending';

const LAST_COMMENT = new Set(['issue.comment-last', 'pr.comment-last']);
const CLOSE_TYPES = new Set(['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen']);

/** The action a last-comment request runs with the options as chosen: edit, delete, create or blocked. */
export function lastCommentAction(req, draft = req?.operation?.draft ?? {}) {
  const saved = req?.operation?.snapshot?.lastComment;
  if (!saved) return draft.mode === 'delete' ? 'delete' : 'edit';
  if (saved.comment) return draft.mode === 'delete' ? 'delete' : 'edit';
  return draft.mode === 'edit' && draft['create-if-none'] === true ? 'create' : 'blocked';
}

/** Whether a stack request pushes any branch: false only when every listed branch is already at the reviewed commit. */
const stackPushesBranch = (snap) => !Array.isArray(snap?.branches) || !snap.branches.length || snap.branches.some((layer) => !layer?.old_sha || layer.old_sha !== layer.new_sha);
/** A stack request that may replace a branch history: the option is on and at least one branch is pushed. */
const stackForcePush = (snap, draft) => draft?.['force-with-lease'] === true && stackPushesBranch(snap);

/**
 * The page title for the options as chosen, or null to keep the operation's own title. The approve
 * button is "Approve: " and the title in lower case, so it names the action too (rule 4).
 */
export function screenTitle(req, draft = req?.operation?.draft ?? {}) {
  const type = req?.type, snap = req?.operation?.snapshot ?? {};
  if (LAST_COMMENT.has(type)) {
    const action = lastCommentAction(req, draft);
    return action === 'delete' ? 'Delete your last comment' : action === 'create' ? 'Post a new comment' : 'Edit your last comment';
  }
  if (type === 'issue.block-add') return 'Add a blocking issue';
  if (type === 'issue.block-remove') return 'Remove a blocking issue';
  if (type === 'stack.create') {
    const n = snap.branches?.length ?? (() => { try { return JSON.parse(draft.plan).branches.length; } catch { return 0; } })();
    // The option allows replacing branch histories, so the title and the Approve button name the force push.
    return n ? `${stackForcePush(snap, draft) ? 'Force push' : 'Push'} ${plural(n, 'branch', 'branches')} and open ${plural(n, 'pull request')}` : null;
  }
  if (type === 'repo.sync' && draft.force === true) {
    return 'Hard reset branch';
  }
  if (type === 'stack.sync') return stackForcePush(snap, draft) ? 'Force push and update pull request stack' : 'Update pull request stack';
  if (type === 'stack.merge') {
    const n = snap.pulls?.length ?? draft.pulls?.length ?? 0;
    return n ? `Merge ${plural(n, 'pull request')} in order` : null;
  }
  if (type === 'git.push' && draft['force-with-lease'] === true) return 'Force push branch';
  return null;
}

/** The text after the title: "#7 by #302" for a dependency, else null for the default target. */
export function screenTitleTarget(req, draft = req?.operation?.draft ?? {}) {
  const dep = req?.operation?.snapshot?.dependency;
  if (req?.type === 'issue.block-add' || req?.type === 'issue.block-remove') {
    const blocker = draft.blocker ?? dep?.blocker?.number;
    return `#${blocker} ${req.type === 'issue.block-add' ? 'to' : 'from'} #${req.operation.target}`;
  }
  if (LAST_COMMENT.has(req?.type)) return `on #${req.operation.target}`;
  return null;
}

/** Field captions in plain words for these request types (rule 5); null keeps the field's own label. */
export function fieldCaption(req, key) {
  const type = req?.type;
  if (CLOSE_TYPES.has(type) && key === 'comment') return 'Also post this comment';
  if (LAST_COMMENT.has(type)) return { mode: 'Action', body: 'New comment text', 'create-if-none': 'Post a new comment if this account has none here' }[key] ?? null;
  if (type === 'pr.merge' && key === 'match-head-commit') return 'Agent\'s required head commit';
  if (type === 'git.push' && key === 'force-with-lease') return 'Force push';
  if ((type === 'stack.create' || type === 'stack.sync') && key === 'force-with-lease') return 'Force push branches that moved';
  if (type === 'branch.rename' && key === 'new-name') return 'New branch name';
  if ((type === 'issue.block-add' || type === 'issue.block-remove') && key === 'blocker') return 'Blocking issue number';
  return null;
}

/** A choice as words ("Not planned"), or the value itself for other fields. */
export function choiceText(req, key, value) {
  const type = req?.type;
  if (LAST_COMMENT.has(type) && key === 'mode') return { edit: 'Edit it', delete: 'Delete it' }[value] ?? value;
  if (CLOSE_TYPES.has(type) && key === 'reason') return { completed: 'Completed', 'not planned': 'Not planned' }[value] ?? value;
  if (/\.lock$/.test(type ?? '') && key === 'reason') return { 'off-topic': 'Off-topic', 'too heated': 'Too heated', resolved: 'Resolved', spam: 'Spam' }[value] ?? value;
  return value;
}

/** Field hints in plain words; undefined keeps the field's own hint, null drops it. */
export function fieldHint(req, key, draft = req?.operation?.draft ?? {}) {
  const type = req?.type, snap = req?.operation?.snapshot ?? {};
  if (LAST_COMMENT.has(type) && key === 'mode') return draft.mode === 'delete' && Object.hasOwn(draft, 'body') ? 'A deletion takes no new text: untick the new text.' : null;
  if (LAST_COMMENT.has(type) && key === 'create-if-none') return null;
  if (type === 'pr.merge' && key === 'match-head-commit') {
    const head = shortId(snap.pr?.head?.sha);
    return head ? `Optional. The merge already runs only at ${head}, the head shown on this page; this adds the agent's own check of the same commit.` : 'Optional. The agent\'s own check of the head commit.';
  }
  if (type === 'git.push' && key === 'force-with-lease') {
    const old = shortId(snap.old_sha);
    return old ? `Yes allows replacing the branch history, and only if the branch on GitHub is still at ${old}.` : 'Yes allows replacing the branch history.';
  }
  if ((type === 'stack.create' || type === 'stack.sync') && key === 'force-with-lease') return 'Yes allows replacing a branch history, and only if that branch on GitHub is still where gh-gate last saw it.';
  if (type === 'branch.rename' && key === 'new-name') return null;
  return undefined;
}

/** Whether a field is shown at all for the options as chosen. */
export function fieldShown(req, key, draft = req?.operation?.draft ?? {}) {
  if (LAST_COMMENT.has(req?.type) && key === 'create-if-none') return draft.mode !== 'delete' || draft['create-if-none'] === true;
  if (LAST_COMMENT.has(req?.type) && key === 'body') return draft.mode !== 'delete' || Object.hasOwn(draft, 'body');
  return true;
}

/** Reasons Approve stays disabled on these screens, as [blocked, sentence] pairs. */
export function conversationBlockers(req, draft = req?.operation?.draft ?? {}) {
  if (req?.type === 'stack.merge' && draft.messages !== undefined) {
    let list = null; try { list = JSON.parse(draft.messages); } catch { /* reported below */ }
    return [[!Array.isArray(list), 'The merge commit messages could not be read; correct them under Options.']];
  }
  if (!LAST_COMMENT.has(req?.type) || draft.mode !== 'delete') return [];
  return [[Object.hasOwn(draft, 'body'), 'A deletion takes no new text: untick New comment text.'],
    [draft['create-if-none'] === true, 'Set "Post a new comment" to No: a deletion never posts one.']];
}

/**
 * Rows of "Changes after approval" for these request types, in addition to the generic rows of
 * ui/app.js. `current(key)` is GitHub's current value of a field.
 */
export function conversationChanges(req, draft, { current = () => undefined, viewer = null, position = 'first' } = {}) {
  if (position === 'last') return trailingChanges(req, draft);
  const type = req?.type, op = req?.operation ?? {}, snap = op.snapshot ?? {};
  const rows = [];
  if (type === 'issue.edit' || type === 'pr.edit') {
    if (typeof draft.title === 'string' && current('title') !== undefined && draft.title !== current('title')) rows.push(changeRow('Title', current('title'), draft.title));
    if (typeof draft.body === 'string' && current('body') !== undefined) rows.push(textRow('Description', current('body'), draft.body, { absent: 'None' }));
  }
  if (type === 'issue.create') {
    rows.push(changeRow('Issue', undefined, draft.title ? `New issue: ${draft.title}` : 'New issue', { absent: 'Does not exist' }));
    rows.push(changeRow('Description', undefined, typeof draft.body === 'string' && draft.body.trim() ? `${excerpt(draft.body)}${draft.body.trim().split('\n').length > 1 ? ` (${plural(draft.body.trim().split('\n').length, 'line')})` : ''}` : 'Empty', { absent: 'None' }));
    for (const [key, label] of [['label', 'Labels'], ['assignee', 'Assignees']]) {
      const names = (draft[key] ?? []).map((n) => n === '@me' ? viewer ?? snap.viewer?.login ?? 'you' : String(n).replace(/^@/, ''));
      if (names.length) rows.push(changeRow(label, undefined, names));
    }
    if (draft.milestone) rows.push(changeRow('Milestone', undefined, milestoneLabel(req, draft)));
    if (draft.type) rows.push(changeRow('Issue type', undefined, snap.issueType?.name ?? draft.type));
  }
  if (type === 'comment.edit' && typeof draft.body === 'string') rows.push(textRow(`Comment text${snap.comment?.user?.login ? ` (written by ${snap.comment.user.login})` : ''}`, snap.comment?.body, draft.body));
  if (LAST_COMMENT.has(type)) {
    const saved = snap.lastComment, comment = saved?.comment, action = lastCommentAction(req, draft);
    const label = comment ? `Your ${commentRef(comment.id)}` : 'Your comment';
    if (action === 'delete') rows.push(changeRow(label, excerpt(comment.body), removed('Deleted')));
    else if (action === 'edit' && typeof draft.body === 'string') rows.push(textRow(label, comment?.body, draft.body));
    else if (action === 'create') rows.push(changeRow('New comment', undefined, excerpt(draft.body) || '(empty)', { absent: 'Does not exist' }));
    else rows.push(changeRow('Your comment', 'No comment by this account', 'Nothing changes: no comment to edit', { tone: 'edit' }));
  }
  if (type === 'git.push' || type === 'tag.push') {
    const tag = type === 'tag.push', name = branchOf(snap.ref);
    if (snap.new_sha) {
      const count = req.commits?.length;
      const how = !snap.old_sha ? (tag ? 'New tag' : 'New branch') : snap.fast_forward ? `Fast-forward${count ? `, ${plural(count, 'new commit')}` : ''}` : 'History replaced (force push)';
      const head = (req.commits ?? []).find((c) => c.sha === snap.new_sha);
      rows.push(changeRow(`${tag ? 'Tag' : 'Branch'} ${name}`, snap.old_sha ? `At ${shortId(snap.old_sha)}` : undefined,
        `At ${shortId(snap.new_sha)}${head?.subject ? `: ${excerpt(head.subject, 72)}` : ''} (${how})`, { absent: 'Does not exist', tone: snap.old_sha && !snap.fast_forward ? 'remove' : undefined }));
      const closes = tag ? null : closingIssuesRow(req);
      if (closes) rows.push(closes);
    }
  }
  if (type === 'branch.delete' || type === 'tag.delete') {
    const name = branchOf(snap.ref ?? op.target);
    rows.push(changeRow(`${type === 'tag.delete' ? 'Tag' : 'Branch'} ${name}`, snap.old_sha ? `At ${shortId(snap.old_sha)}` : 'Exists', removed('Deleted')));
    if (type === 'branch.delete') rows.push(...deletedBranchPullRows(snap, name, isResolved(req)));
  }
  if (type === 'pr.review-comment-edit' && snap.inline?.comment && typeof draft.body === 'string') rows.push(textRow('Review comment', snap.inline.comment.body ?? '', draft.body, { compared: 'Compared below.' }));
  if (type === 'issue.comment' || type === 'pr.comment') rows.push(changeRow('New comment', undefined, excerpt(draft.body) || '(empty)', { absent: 'Does not exist' }));
  if (type === 'pr.update-branch' && snap.pr?.head) {
    const n = req.incoming?.commits?.length;
    rows.push(changeRow(`Branch ${snap.pr.head.ref}`, `At ${shortId(snap.pr.head.sha)}`, n === 0 ? 'Already up to date' : `New merge commit on top, bringing in ${n ? plural(n, 'commit') : 'the new commits'} from ${snap.pr.base?.ref ?? 'the base branch'}`));
  }
  if (type === 'stack.create' || type === 'stack.sync') {
    for (const layer of snap.branches ?? []) {
      // The daemon pushes only the branches that are not yet at the reviewed commit (src/daemon/stack.ts).
      if (layer.old_sha && layer.old_sha === layer.new_sha) { rows.push(changeRow(`Branch ${layer.head}`, `At ${shortId(layer.old_sha)}`, 'Unchanged, not pushed', { tone: 'edit' })); continue; }
      const how = !layer.old_sha ? 'new branch' : layer.fast_forward === false ? 'history replaced' : 'fast-forward';
      rows.push(changeRow(`Branch ${layer.head}`, layer.old_sha ? `At ${shortId(layer.old_sha)}` : undefined, `At ${shortId(layer.new_sha)} (${how})`, { absent: 'Does not exist', tone: layer.fast_forward === false && layer.old_sha ? 'remove' : undefined }));
    }
    let plan = null; try { plan = JSON.parse(draft.plan); } catch { /* the stack editor reports it */ }
    const planned = Array.isArray(plan?.branches) ? plan.branches : [];
    if (type === 'stack.sync') {
      // Each existing pull request is also edited: its title, description and base follow the plan.
      (snap.branches ?? []).forEach((layer, i) => rows.push(...syncedPullRows(layer, planned[i]?.head === layer.head ? planned[i] : planned.find((b) => b?.head === layer.head),
        i ? planned[i - 1]?.head : plan?.base, i)));
    }
    if (type === 'stack.create') {
      for (const b of planned) {
        rows.push(changeRow(`Pull request from ${b.head}`, undefined, `${b.draft ? 'Draft: ' : ''}${b.title ?? ''} (into ${(planned[planned.indexOf(b) - 1]?.head) ?? plan.base})`, { absent: 'Does not exist' }));
      }
      // The daemon links the new pull requests as one of GitHub's own stacks, as a last step.
      if (snap.githubStack) rows.push(changeRow('GitHub stack', undefined, `New stack linking the ${plural((snap.branches ?? planned).length, 'new pull request')}, bottom first`, { absent: 'Does not exist' }));
    }
  }
  return rows.filter(Boolean);
}

/** Rows that follow the main state row (State, Conversation locked): the side effects. */
function trailingChanges(req, draft) {
  const type = req?.type, snap = req?.operation?.snapshot ?? {};
  const rows = [];
  if (type === 'pr.review' && typeof draft.body === 'string' && draft.body) rows.push(changeRow('Review text', undefined, excerpt(draft.body), { absent: 'Does not exist' }));
  if (CLOSE_TYPES.has(type) && typeof draft.comment === 'string') rows.push(changeRow('Public comment', undefined, excerpt(draft.comment) || '(empty)', { absent: 'None' }));
  if (type === 'issue.lock' || type === 'pr.lock') rows.push(changeRow('Lock reason', snap.issue?.active_lock_reason ? choiceText(req, 'reason', snap.issue.active_lock_reason) : undefined, draft.reason ? choiceText(req, 'reason', draft.reason) : 'No reason given', { absent: 'None', keep: true }));
  return rows;
}

/** The pinned slot of an issue before and after a pin or unpin, with who wrote the comment and what it says. */
export function commentPinRow(saved) {
  const comment = saved?.comment?.rest, pin = saved?.currentPin, issue = saved?.issue?.rest?.number;
  if (!comment) return null;
  const describe = (c) => `${commentRef(c.id)}${c.user?.login ? ` by ${c.user.login}` : ''}: ${excerpt(c.body, 80)}`;
  const now = !pin ? undefined : String(pin.comment?.id ?? comment.id) === String(comment.id) ? describe(comment) : commentRef(pin.comment?.id);
  return changeRow(`Pinned comment${issue ? ` on #${issue}` : ''}`, now, saved.kind === 'pin' ? describe(comment) : null, { absent: 'None' });
}

/** Fields of the edit whose value stays as it is on GitHub: "Not changed: labels, milestone". */
export function unchangedFields(req, draft) {
  const type = req?.type;
  if (type !== 'issue.edit' && type !== 'pr.edit') return [];
  const touched = (keys) => keys.some((k) => Object.hasOwn(draft, k) && !(Array.isArray(draft[k]) && !draft[k].length));
  const groups = [['title', ['title']], ['description', ['body']], ['assignees', ['add-assignee', 'remove-assignee']], ['labels', ['add-label', 'remove-label']],
    ['milestone', ['milestone', 'remove-milestone']], ...(type === 'pr.edit' ? [['reviewers', ['add-reviewer', 'remove-reviewer']], ['base branch', ['base']]] : [])];
  return groups.filter(([, keys]) => !touched(keys)).map(([name]) => name);
}

// ---------------------------------------------------------------------------------------------
// Identity line and consequence sentences.

const lastCommentViewer = (req) => req.operation?.snapshot?.lastComment?.viewer;
registerScreen(['issue.comment-last', 'pr.comment-last'], {
  identity: (req) => (lastCommentViewer(req)?.login ? { actor: lastCommentViewer(req) } : {}),
});

registerScreen(['issue.reopen', 'pr.reopen'], {
  identity: (req) => { const viewer = req.operation?.snapshot?.reopenComment?.viewer; return viewer?.login ? { actor: viewer } : {}; },
});
// Repository fork and sync pages name the account their evidence was prepared for.
registerScreen('repo.fork', {
  identity: (req) => { const actor = req.operation?.snapshot?.repoFork?.evidence?.actor; return actor?.login ? { actor } : {}; },
});
registerScreen(['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'], {
  approveLabel: (req, draft) => typeof draft?.comment === 'string'
    ? `Approve: ${req.type.endsWith('.close') ? 'close' : 'reopen'} ${req.type.startsWith('pr.') ? 'pull request' : 'issue'} and post the comment` : null,
});
registerScreen('repo.sync', {
  approveLabel: (req, draft) => {
    const e = req.operation?.snapshot?.repoSync?.evidence;
    return draft?.force === true && e ? markedText(`Approve: hard reset ${String(e.destinationRef?.ref ?? '').replace(/^refs\/heads\//, '')} in ${e.destination?.full_name}`) : null;
  },
  identity: (req) => { const actor = req.operation?.snapshot?.repoSync?.evidence?.actor; return actor?.login ? { actor } : {}; },
});
registerScreen(['stack.create', 'stack.sync'], {
  identity: (req) => { const viewer = req.operation?.snapshot?.branches?.[0]?.creationPlan?.viewer; return viewer?.login ? { actor: viewer } : {}; },
  // The force push sentence of ui/risk.js, except when the option is on and no branch is pushed at all.
  notice: (req, draft = req.operation?.draft ?? {}) => draft['force-with-lease'] === true && !stackPushesBranch(req.operation?.snapshot)
    ? 'The force push option is on, but nothing is pushed: every branch is already at the commit reviewed here.' : noticeOf(req.type, draft, req),
});

// A comment page says which issue or pull request the comment belongs to (rule 1).
registerScreen(['comment.edit', 'comment.delete'], {
  identity: (req) => {
    const comment = req.operation?.snapshot?.comment, parent = commentParent(comment);
    return { object: `${commentRef(req.operation?.target)}${parent ? ` on ${parent}` : ''}`, others: comment?.user?.login ? [{ role: 'Comment author', login: comment.user.login }] : [] };
  },
});
registerScreen(['comment.react', 'comment.unreact'], {
  identity: (req) => {
    const reaction = req.operation?.snapshot?.reaction, target = reaction?.target, parent = target?.kind === 'comment' ? commentParent(target) : null;
    return { ...(parent ? { object: `${commentRef(req.operation?.target)} on ${parent}` } : {}), ...(reaction?.viewer?.login ? { actor: reaction.viewer } : {}) };
  },
});
registerScreen(['comment.pin', 'comment.unpin'], {
  identity: (req) => {
    const pin = req.operation?.snapshot?.commentPin, issue = pin?.issue?.rest?.number;
    const actor = pin?.viewer?.login ? { actor: pin.viewer } : {};
    return issue ? { ...actor, object: `${commentRef(req.operation?.target)} on issue #${issue}`, others: pin.comment?.rest?.user?.login ? [{ role: 'Comment author', login: pin.comment.rest.user.login }] : [] } : actor;
  },
});

registerScreen('pr.merge', {
  notice: (req) => {
    const base = req.operation?.snapshot?.pr?.base?.ref;
    // The daemon pins the pull request head only (the sha it sends to GitHub's merge API); the base branch may move.
    return `Merges into ${base ?? 'the base branch'}. This cannot be undone, only reverted with a new commit. If the pull request's branch moves, the merge is refused.`;
  },
});
registerScreen('stack.merge', {
  notice: (req) => {
    const snap = req.operation?.snapshot ?? {}, pulls = snap.pulls ?? [], base = snap.base ?? 'the base branch', tip = shortId(snap.base_sha);
    // A stack merge pins every pull request head and the base branch tip (src/daemon/stack.ts).
    const pinned = tip ? `It starts only while ${base} is still at ${tip}, and it stops if a pull request branch or ${base} is changed by anything else after this review.`
      : 'It stops if a pull request branch changes after this review.';
    return `Merges ${pulls.length ? pulls.map((p) => `#${p.pr.number}`).join(', then ') : 'every pull request of the stack'} into ${base}, each only at the head shown here. ${pinned} A merge cannot be undone; it can only be reverted with new commits.`;
  },
});
registerScreen('pr.update-branch', {
  notice: (req) => {
    const snap = req.operation?.snapshot ?? {}, n = req.incoming?.commits?.length;
    const head = snap.pr?.head?.ref ?? 'the pull request branch', base = snap.pr?.base?.ref ?? 'the base branch';
    if (n === 0) return `Asks GitHub to update ${head} from ${base}, but ${base} has no commits that ${head} lacks: there is nothing to bring in.`;
    return `Creates a new merge commit on ${head} that brings in ${n ? plural(n, 'commit') : 'the new commits'} from ${base}.`;
  },
});
registerScreen('branch.delete', {
  notice: (req) => {
    const snap = req.operation?.snapshot ?? {}, sha = shortId(snap.old_sha), pulls = deletedBranchPulls(snap);
    const count = (list, noun, least) => `${pulls.truncated ? `${least} ` : ''}${plural(list.length, noun)}`;
    const effect = !pulls ? branchPullsUnread(snap).notice
      : [pulls.head.length ? `GitHub closes ${count(pulls.head, 'open pull request', 'at least')} from this branch.` : `${pulls.truncated ? 'No listed' : 'No'} open pull request comes from this branch.`,
        pulls.base.length ? `${count(pulls.base, 'pull request', 'At least')} based on it ${pulls.base.length === 1 ? 'is' : 'are'} affected too.` : ''].filter(Boolean).join(' ');
    return `Deletes the branch on GitHub. ${effect} Its commits stay reachable only from other branches, tags or pull requests; to restore it, push ${sha || 'its last commit'} again or use "Restore branch" on a closed pull request.`;
  },
});
registerScreen('comment.delete', { notice: () => 'Deletes the comment for everyone. This cannot be undone.' });
