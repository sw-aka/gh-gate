import { registerScreen, removed } from './screen.js';
import { reviewBody, reviewLabel, reviewTime } from './review-render.js';

// What a dismissal takes away depends on the review's state; the notice says it for this review.
const DISMISS_EFFECT = {
  APPROVED: 'Its approval stops counting toward required approvals.',
  CHANGES_REQUESTED: 'Its request for changes stops blocking the pull request.',
};
registerScreen('pr.review-dismiss', {
  notice(req) {
    const review = req?.operation?.snapshot?.reviewLifecycle?.review;
    const who = review?.user?.login ? ` by ${review.user.login}` : '';
    return `Dismisses the ${reviewLabel(review?.state)} review${who}. ${DISMISS_EFFECT[review?.state] ?? 'GitHub marks it as dismissed.'} The reason is posted on the pull request.`;
  },
  identity(req) {
    const saved = req?.operation?.snapshot?.reviewLifecycle, login = saved?.review?.user?.login;
    return { ...(saved?.viewer?.login ? { actor: saved.viewer } : {}), others: login && login !== saved?.viewer?.login ? [{ role: 'Review author', login }] : [] };
  },
  fields: { review: { label: 'Review ID' }, body: { label: 'Reason for dismissal' } },
});
registerScreen('pr.review-edit', {
  identity(req) {
    const viewer = req?.operation?.snapshot?.reviewLifecycle?.viewer;
    return viewer?.login ? { actor: viewer } : {};
  },
  fields: { review: { label: 'Review ID' }, body: { label: 'New review summary' } },
});

/** "Changes after approval" rows of the review edit and dismissal, in human words. */
export function reviewLifecycleChanges(req, draft) {
  const saved = req?.operation?.snapshot?.reviewLifecycle?.review;
  if (!saved || !['pr.review-edit', 'pr.review-dismiss'].includes(req.type)) return [];
  const selected = String(saved.id) === draft?.review, pending = 'Save changes to load the selected review';
  const rows = [];
  if (!selected) rows.push(['Review ID', String(saved.id), draft?.review]);
  if (req.type === 'pr.review-dismiss') {
    rows.push(['Review', reviewLabel(saved.state), selected ? removed('Dismissed') : pending]);
    rows.push(['Dismissal reason', undefined, selected ? draft?.body : pending]);
  } else rows.push(['Review summary', saved.body, selected ? draft?.body : pending]);
  return rows;
}

// Passive saved-context display. The parent owns editing, refresh and approval.
export function reviewLifecyclePanel(req, { h, revealHidden = (s) => s }, draft = req?.operation?.draft) {
  if (!['pr.review-edit', 'pr.review-dismiss'].includes(req?.type)) return null;
  const op = req.operation, saved = op?.snapshot?.reviewLifecycle, pr = op?.snapshot?.pr;
  if (!saved?.review || !pr) return null;
  const review = saved.review, dismiss = req.type === 'pr.review-dismiss';
  const selectionChanged = String(review.id) !== draft?.review;
  const visible = (value) => revealHidden(String(value ?? 'unavailable'));
  const code = (value) => h('code', { class: 'gg-mono' }, visible(value));
  const short = (sha) => h('code', { class: 'gg-sha', title: String(sha ?? ''), text: String(sha ?? 'unavailable').slice(0, 7) });
  // Build navigation only from canonical, bounded selectors, never API/body links.
  const link = typeof req.repo === 'string' && req.repo.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) &&
    /^[1-9]\d{0,9}$/.test(op.target) && Number.isSafeInteger(review.id) && review.id > 0 && String(review.id) === draft?.review
    ? h('a', { href: `https://github.com/${req.repo.toLowerCase()}/pull/${op.target}#pullrequestreview-${review.id}`, target: '_blank', rel: 'noopener noreferrer', text: 'View the review on GitHub' }) : null;
  const unchanged = review.commit_id === pr.head?.sha;
  return h('section', { class: 'Box mb-3 gg-review-lifecycle', 'aria-label': 'Submitted review lifecycle context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, visible(review.user?.login), ' ', h('span', { class: `Label ml-1${review.state === 'CHANGES_REQUESTED' ? ' Label--danger' : review.state === 'APPROVED' ? ' Label--success' : ''}`, text: reviewLabel(review.state) })),
      h('p', { class: 'f6 color-fg-muted mt-1 mb-0' }, 'Submitted ', reviewTime(h, review.submitted_at, revealHidden), ' on commit ', short(review.commit_id))),
    h('div', { class: 'Box-body' },
      selectionChanged ? h('p', { class: 'flash flash-warn', text: 'Save changes to load the selected review. The review below is the one from the last save.' }) : null,
      // The dismissal's consequence is the red notice under the title; the edit says what stays.
      selectionChanged ? null : h('p', { class: 'mb-2' }, dismiss ? 'Dismissing keeps the review text: the summary below stays as it is.'
        : ['Replaces the public summary of this review. The decision (', reviewLabel(review.state), ') and the commit it is on stay the same.']),
      unchanged ? null : h('p', { class: 'f6 color-fg-muted', text: 'This review is on an earlier commit than the current head of the pull request.' }),
      h('h3', { class: 'f6', text: 'Current review summary' }), reviewBody(h, review.body, { repo: req.repo, label: 'Current review summary', empty: '(No summary)' }),
      !dismiss && !draft?.body?.trim() ? h('p', { class: 'flash flash-warn', text: 'Enter a new summary. GitHub cannot clear the summary of a submitted review.' }) : null,
      link,
      h('details', { class: 'f6 color-fg-muted mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'mb-1' }, 'Review ID: ', code(review.id), ' · author account ID ', code(review.user?.id), review.user?.type ? [' (', visible(review.user.type), ')'] : null),
        h('p', { class: 'mb-1' }, 'Acting account ID: ', code(saved.viewer?.id)),
        h('p', { class: 'mb-1' }, 'Pull request head: ', code(pr.head?.sha), ' · base: ', code(pr.base?.sha)),
        h('p', { class: 'mb-1' }, 'Commit the review is on: ', code(review.commit_id)),
        h('p', { class: 'mb-1' }, 'Last updated: ', visible(review.updated_at ?? review.submitted_at)))));
}
