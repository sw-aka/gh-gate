import { nameDisplay } from './names.js';
import { registerScreen } from './screen.js';
import { reviewLabel } from './review-render.js';

// pr.review: a submitted review in one step. The decision is said in GitHub's words everywhere, and
// the Approve button names the review it publishes, so it cannot be read as approving the pull request.
// The notice under the title (the decision's effect) and the risk level are in ui/risk.js, shared
// with pr.review-submit: Approve and Request changes are hard to undo, Comment is an ordinary write.
const PULL_REVIEW_BUTTON = { APPROVE: 'Approve: publish an approving review', REQUEST_CHANGES: 'Approve: publish a review requesting changes', COMMENT: 'Approve: publish a comment review' };
registerScreen('pr.review', {
  approveLabel: (req, draft) => PULL_REVIEW_BUTTON[draft?.event] ?? null,
  fields: { event: { label: 'Review decision', choices: { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment' } } },
});

/** Changes table rows for pr.review. */
export function pullReviewChanges(req, draft) {
  if (req?.type !== 'pr.review') return [];
  return [['Your review', undefined, reviewLabel(draft?.event)]];
}

/**
 * Where the reviewed code is. The daemon loads the pull request's commits and its complete diff from
 * the reviewed base commit to the reviewed head commit (both bound to the approval); the page shows
 * them below this panel. Without them the human would approve a review of code they cannot see.
 */
function pullReviewDiffNote(req, h) {
  if (req.diff || req.commits?.length) return h('p', { class: 'mb-2', 'data-pull-review-diff': 'shown', text: 'The commits and changed files of this head commit are shown below, under the request.' });
  const failed = req.prepareErrors?.length > 0;
  return h('p', { class: 'flash flash-warn mb-2', role: 'note', 'data-pull-review-diff': 'missing',
    text: failed ? 'The changes of this pull request could not be loaded (see the problem above). Review them on GitHub before you approve.' : 'The changes of this pull request are not loaded. Refresh GitHub state to see the code this review covers.' });
}

/** The pull request being reviewed: title, author, branches and the commit the review is pinned to. */
export function pullReviewPanel(req, { h, revealHidden = (s) => s, link, shortCommit }) {
  if (req?.type !== 'pr.review') return null;
  const pr = req.operation?.snapshot?.pr;
  if (!pr) return null;
  const { name } = nameDisplay(h);
  const visible = (value) => revealHidden(String(value ?? ''));
  const commit = shortCommit ? shortCommit(pr.head?.sha) : h('code', { text: String(pr.head?.sha ?? '').slice(0, 7) });
  const files = Number.isSafeInteger(pr.changed_files) ? `${pr.changed_files} file${pr.changed_files === 1 ? '' : 's'} changed` : null;
  const lines = Number.isSafeInteger(pr.additions) && Number.isSafeInteger(pr.deletions) ? `+${pr.additions} -${pr.deletions}` : null;
  return h('section', { class: 'Box mb-3 gg-pull-review', 'aria-label': 'Pull request being reviewed' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, pr.title ? name(pr.title, { free: true }) : 'Pull request', h('span', { class: 'color-fg-muted text-normal', text: ` #${req.operation.target}` }))),
    h('div', { class: 'Box-body' },
      h('p', { class: 'gg-review-facts' },
        pr.user?.login ? ['Opened by ', h('strong', null, visible(pr.user.login)), ' · '] : null,
        pr.head?.ref ? [name(pr.head.ref), ' into ', name(pr.base?.ref ?? '')] : null,
        files ? ` · ${files}` : null, lines ? ` · ${lines}` : null),
      h('p', { class: 'mb-2' }, 'The review is for head commit ', commit, '. Later commits are not covered by it.'),
      pullReviewDiffNote(req, h),
      pr.html_url && link ? h('p', { class: 'f6 mb-0' }, link(`${pr.html_url}/files`, 'View the changed files on GitHub')) : null));
}
