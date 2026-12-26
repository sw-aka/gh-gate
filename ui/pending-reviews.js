import { nameDisplay } from './names.js';
import { registerScreen, removed } from './screen.js';
import { REVIEW_LABELS, SUBMITTED_STATE, hunkRows, lineWords, reviewBody, reviewDiff, reviewLabel } from './review-render.js';

// The identity line names the account that owns and acts on the pending review; the panel does not repeat it.
registerScreen(['pr.review-start', 'pr.review-submit', 'pr.review-discard'], {
  identity(req) {
    const saved = req?.operation?.snapshot?.pendingReview, pr = req?.operation?.snapshot?.pr;
    const owner = saved?.review?.user?.login, author = pr?.user?.login;
    return {
      actor: saved?.viewer?.login ? saved.viewer : undefined,
      others: [owner && owner !== saved?.viewer?.login ? { role: 'Review owner', login: owner } : null,
        author && author !== saved?.viewer?.login ? { role: 'Pull request author', login: author } : null].filter(Boolean),
    };
  },
  fields: { review: { label: 'Pending review ID' }, body: { label: 'Review summary' }, commit: { label: 'Head commit to review' } },
});
// The decision is in the title and on the button, with one human label.
const PENDING_DECISIONS = { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment' };
registerScreen('pr.review-submit', {
  title: (req, draft) => PENDING_DECISIONS[draft?.event] ? `Publish pending review: ${PENDING_DECISIONS[draft.event]}` : null,
  approveLabel: (req, draft) => PENDING_DECISIONS[draft?.event] ? `Approve: publish pending review as ${PENDING_DECISIONS[draft.event]}` : null,
  fields: { event: { label: 'Review decision', choices: PENDING_DECISIONS } },
});

/** "Changes after approval" rows of the pending review requests, in human words. */
export function pendingReviewChanges(req, draft, { same = (a, b) => JSON.stringify(a) === JSON.stringify(b), ready = true } = {}) {
  const saved = req?.operation?.snapshot?.pendingReview;
  if (!saved || !['pr.review-start', 'pr.review-submit', 'pr.review-discard'].includes(req.type)) return [];
  const start = req.type === 'pr.review-start', discard = req.type === 'pr.review-discard';
  const selected = start ? draft?.commit === saved.commit : draft?.review === String(saved.review?.id);
  const pending = 'Save changes to load the selected review or commit';
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (start) {
    const prepared = selected && same(draft, req.operation.draft) && ready;
    const count = saved.proposed?.comments?.length ?? 0;
    return [
      ['Pending review', undefined, prepared ? `Started on commit ${String(saved.commit ?? '').slice(0, 7)}, visible only to ${saved.viewer?.login ?? 'the acting account'}` : 'Save or refresh to see the complete private review'],
      ['Summary', undefined, selected ? draft.body : pending],
      // A review of a summary only has no comments row: nothing about comments changes.
      prepared && !count ? null : ['Comments', undefined, prepared ? `${plural(count, 'private comment')}, not published` : 'Save the summary and comments to prepare them'],
    ].filter(Boolean);
  }
  const count = saved.comments?.length ?? 0;
  const rows = [];
  if (draft?.review !== String(saved.review?.id)) rows.push(['Pending review ID', String(saved.review?.id), draft?.review]);
  rows.push(['Review', reviewLabel(saved.review?.state), selected ? discard ? removed('Discarded') : reviewLabel(SUBMITTED_STATE[draft?.event] ?? draft?.event) : pending]);
  rows.push(['Summary', saved.review?.body, selected ? discard ? removed('Discarded') : draft?.body : pending]);
  rows.push(['Comments', `${plural(count, 'pending comment')}, private`, selected ? discard ? removed('Discarded') : `${plural(count, 'comment')}, public` : pending]);
  return rows;
}
/**
 * K1: a failed pending review start whose outcome is uncertain: what is known, shown above the
 * changes table. The daemon saves "uncertain" before it sends anything, so while the request is still
 * running (status "approved") the same progress says nothing yet and no warning is shown; a run that
 * ends uncertain is "failed" (a daemon restart while executing too). The created review is recorded
 * only once GitHub's answer was checked, so without one gh-gate cannot say whether a review exists.
 */
export function pendingStartOutcome(req, { h }) {
  const progress = req?.type === 'pr.review-start' && req.status === 'failed' && req.pendingReviewStart?.outcome === 'uncertain' ? req.pendingReviewStart : null;
  const op = req?.operation, pr = op?.snapshot?.pr;
  if (!progress || !pr) return null;
  const count = op.snapshot.pendingReview?.proposed?.comments?.length ?? 0;
  // A link only to this exact pull request on github.com (or to one review on it); anything else stays text.
  const pullLink = (raw, label, review = false) => pendingReviewLink(h, req, raw, label, review);
  return progress.created
    ? h('p', { class: 'flash flash-warn mb-3', role: 'status', 'data-start-outcome': 'created' }, `The private review was created on GitHub, but gh-gate could not confirm that the summary and all ${count} comment${count === 1 ? ' was' : 's were'} saved. Nothing was published and nothing is retried. `,
      pullLink(progress.created.url, 'Check the review on GitHub', true), ' before you ask for anything else.')
    : h('p', { class: 'flash flash-warn mb-3', role: 'status', 'data-start-outcome': 'unknown' }, 'gh-gate does not know whether the private review was created: it has no confirmed answer from GitHub. ',
      pullLink(pr.html_url, 'Check the pull request on GitHub'), ' before you ask for anything else. Nothing was published and nothing is retried.');
}
function pendingReviewLink(h, req, raw, label, review = false) {
  const target = req.operation.target;
  if (typeof raw !== 'string' || typeof req.repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) || !/^[1-9]\d*$/.test(String(target))) return label;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password || url.search ||
        url.pathname.toLowerCase() !== `/${req.repo}/pull/${target}`.toLowerCase() ||
        (review ? !/^#pullrequestreview-[1-9]\d*$/.test(url.hash) : Boolean(url.hash))) return label;
    return h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', text: label });
  } catch { return label; }
}

// Passive complete saved-bundle display. Editing and approval belong to the parent.
export function pendingReviewPanel(req, { h, revealHidden = (s) => s }, draft = req?.operation?.draft) {
  if (!['pr.review-start', 'pr.review-submit', 'pr.review-discard'].includes(req?.type)) return null;
  const op = req.operation, saved = op?.snapshot?.pendingReview, pr = op?.snapshot?.pr;
  if (!saved || !pr) return null;
  const start = req.type === 'pr.review-start', discard = req.type === 'pr.review-discard';
  const proposal = saved.proposed;
  let inputs = [], invalidInput = false;
  if (start && draft?.comments !== undefined) {
    try { inputs = JSON.parse(draft.comments); if (!Array.isArray(inputs)) invalidInput = true; }
    catch { invalidInput = true; }
  }
  const exactInput = (comment) => Object.fromEntries(['path', 'body', 'line', 'side', 'start_line', 'start_side'].filter((key) => comment?.[key] !== undefined).map((key) => [key, comment[key]]));
  const missingProposal = start && (!proposal || !Array.isArray(proposal.comments));
  const invalidEvidence = start && !missingProposal && proposal.comments.some((comment) => !comment?.file || comment.file.filename !== comment.path || !/^[a-f0-9]{64}$/.test(comment.file.patchSha256 ?? '') || !Array.isArray(comment.rows) || !comment.rows.some((row) => row.selected));
  const dirtyStart = start && (draft?.body !== op.draft?.body || draft?.comments !== op.draft?.comments);
  const mismatch = start && !missingProposal && (invalidInput || proposal.body !== draft?.body || JSON.stringify(proposal.comments.map(exactInput)) !== JSON.stringify(inputs.map(exactInput)));
  const changed = start ? draft?.commit !== saved.commit || missingProposal || invalidEvidence || dirtyStart || mismatch : draft?.review !== String(saved.review?.id);
  const visible = (value) => revealHidden(String(value ?? 'unavailable'));
  const code = (value) => h('code', { class: 'gg-mono' }, visible(value));
  // Comment target paths: isolated in <bdi>, with the right-to-left and decomposed (NFD) notes
  // shown for push paths, so a look-alike name cannot pass for another file.
  const { isolated, notes } = nameDisplay(h);
  const pathCode = (value) => [h('code', { class: 'gg-mono' }, isolated(String(value ?? 'unavailable'))), ...notes(value, { path: true })];
  const pre = (value, label) => h('pre', { class: 'gg-pre', 'aria-label': label }, visible(value));
  // Where a comment sits, in words. Old comments may only have a position in the diff GitHub showed then.
  const location = (comment) => {
    if (comment.subject_type === 'file') return 'Comment on the whole file';
    const at = lineWords({ line: comment.line, side: comment.side, startLine: comment.start_line, startSide: comment.start_side ?? comment.side });
    if (at) return at;
    const then = lineWords({ line: comment.original_line, side: comment.side, startLine: comment.original_start_line, startSide: comment.start_side ?? comment.side });
    if (then) return `${then} when written; not in the current diff`;
    // GitHub ends the saved code at the commented line, so the marked row says where the comment is.
    const marked = hunkRows(comment.diff_hunk, {}).find((row) => row.selected && !row.unnumbered);
    const side = marked?.kind === 'deletion' ? 'LEFT' : 'RIGHT';
    const saved = marked && lineWords({ line: side === 'LEFT' ? marked.old : marked.new, side });
    return saved ? `${saved}, the end of the code GitHub saved` : 'Line not known';
  };
  const hunk = (comment, label) => comment.subject_type === 'file' ? null : reviewDiff(h, hunkRows(comment.diff_hunk, {
    line: comment.line ?? comment.original_line, side: comment.side, startLine: comment.start_line ?? comment.original_start_line, startSide: comment.start_side ?? comment.side,
  }), { label, side: comment.side });
  // Only existing text shown as context is rendered. What this request itself publishes or saves
  // (the summary and pending comments of a submit, the summary and comments of a start) passes
  // render = false and stays exact plain text, so approval never rests on a rendering.
  const body = (value, label, render = true) => reviewBody(h, value, { repo: req.repo, label, render });
  const publishes = !start && !discard;
  const bundle = Array.isArray(saved.comments) ? saved.comments : [];
  const prepared = start && Array.isArray(proposal?.comments) ? proposal.comments : [];
  const reviewIdentityKey = [req.repo, pr.id, pr.node_id, saved.commit, saved.review?.id, saved.review?.node_id];
  const preparedIdentityKey = JSON.stringify(['pending-review-proposal', ...reviewIdentityKey,
    prepared.map(comment => Object.fromEntries(['path', 'line', 'side', 'start_line', 'start_side'].filter(key => Object.hasOwn(comment, key)).map(key => [key, comment[key]])))]);
  const commentIdentityKey = comment => JSON.stringify(['pending-review-comment', ...reviewIdentityKey, comment.id, comment.node_id]);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const resolved = ['done', 'failed', 'rejected', 'cancelled'].includes(req.status);
  const title = start ? 'Private pending review' : discard ? 'Pending review to discard' : 'Pending review to publish';
  const decision = REVIEW_LABELS[draft?.event] ?? String(draft?.event ?? '');
  const { body: _summary, ...reviewIdentity } = saved.review ?? {};
  const commentEvidence = (comment) => {
    const { body: _body, diff_hunk: _hunk, ...identity } = comment;
    return JSON.stringify({ ...identity, ...Object.fromEntries(['commit_id', 'original_commit_id', 'subject_type', 'position', 'original_position', 'line', 'original_line', 'side', 'start_line', 'original_start_line', 'start_side', 'in_reply_to_id'].map((key) => [key, comment[key] ?? null])) }, null, 2);
  };
  return h('section', { class: 'Box mb-3 gg-pending-review', 'aria-label': 'Complete pending review approval context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: changed ? 'Saved pending review context' : title })),
    h('div', { class: 'Box-body' },
      changed && !resolved ? h('p', { class: 'flash flash-warn', text: start ? missingProposal
        ? 'Refresh GitHub state to prepare the complete private review proposal before saving or approving. This stored start request has no prepared proposal.'
        : invalidEvidence ? 'Refresh GitHub state to load complete validated diff selections before approving this private batch.'
        : 'Save the summary and all comments, then check the prepared review. The context below is from the last save.'
        : 'Save changes to load the selected review. The context below is from the last save.' }) : null,
      // The private draft is harmless: a plain sentence, no warning colour. The discard's consequence is the red notice.
      changed || discard ? null : h('p', { class: 'mb-3', 'aria-label': 'Pending review effect' }, start
        ? [resolved ? 'Requested: save this summary' : 'Saves this summary', prepared.length ? [' and ', plural(prepared.length, 'comment')] : null, ' in a pending review that only ', visible(saved.viewer?.login), ' can see. Nothing is published; publishing or discarding it needs its own approval.']
          : [`Publishes the summary and ${plural(bundle.length, 'pending comment')} as a `, h('strong', null, visible(decision)), ' review. They become public on the pull request, and GitHub may notify people.']),
      pr.title ? h('p', { class: 'f5 text-bold mb-1' }, visible(pr.title)) : null,
      saved.review ? h('h3', { class: 'f6', text: discard ? 'Summary' : 'Current summary' }) : null,
      // A submit publishes the current summary unless a new one replaces it; only then is it context.
      saved.review ? body(saved.review.body, 'Current pending review summary', !publishes || saved.review.body !== draft?.body) : null,
      changed || discard || (!start && saved.review?.body === draft?.body) ? null : h('h3', { class: 'f6', text: start ? 'Summary' : 'Summary to publish' }),
      changed || discard || (!start && saved.review?.body === draft?.body) ? null : body(draft?.body ?? '', 'Proposed pending review summary', false),
      start && proposal && prepared.length ? h('div', { class: 'mt-3', 'aria-label': 'Prepared private review comments' },
        h('h3', { class: 'f6', text: `${changed ? 'Previously prepared comments' : 'Comments'} (${prepared.length})` }),
        prepared.map((comment, i) => h('article', { class: 'Box mb-3 min-width-0', 'aria-label': `Prepared private comment ${i + 1}` },
          h('div', { class: 'Box-header' }, h('strong', null, `${i + 1}. `, pathCode(comment.path)), ' · ', visible(location(comment))),
          h('div', { class: 'Box-body' },
            comment.file?.previous_filename ? h('p', { class: 'f6' }, 'Renamed from ', pathCode(comment.file.previous_filename)) : null,
            body(comment.body, `Prepared private comment ${i + 1}`, false),
            reviewDiff(h, comment.rows ?? [], { label: `Code of prepared private comment ${i + 1}`, side: comment.side, note: prepared.findIndex((c) => c.rows?.some((row) => row.selected)) === i }),
            h('details', { 'data-review-disclosure': `${preparedIdentityKey}:${i}` }, h('summary', { class: 'f6', text: 'Technical details' }),
              pre(JSON.stringify({ ...exactInput(comment), file: comment.file }, null, 2), `Prepared private comment ${i + 1} anchors and file evidence`)))))) : null,
      start && !bundle.length ? null : h('h3', { class: 'f6', text: `Pending comments (${bundle.length})` }),
      bundle.length ? bundle.map((comment, i) => h('details', { class: 'Box p-2 mb-2', open: true, 'data-review-disclosure': `${commentIdentityKey(comment)}:body` },
        h('summary', { class: 'f6' }, `${i + 1}. `, pathCode(comment.path), ' · ', visible(location(comment))),
        body(comment.body, `Pending comment ${i + 1}`, !publishes),
        hunk(comment, `Code of pending comment ${i + 1}`),
        h('details', { class: 'mt-2', 'data-review-disclosure': `${commentIdentityKey(comment)}:anchors` }, h('summary', { class: 'f6', text: 'Technical details' }),
          comment.anchorEvidence ? h('p', { class: 'f6 color-fg-muted', text: 'The line positions were checked against the review and its threads on GitHub.' }) : null,
          pre(commentEvidence(comment), `Pending comment ${i + 1} saved anchors`))))
        : start ? null : h('p', { class: 'f6', text: 'No inline comments.' }),
      h('details', { class: 'f6 color-fg-muted mt-3 mb-0', 'aria-label': 'Exact review identity and commit evidence', 'data-review-disclosure': JSON.stringify(['pending-review-identities', ...reviewIdentityKey]) },
        h('summary', { text: 'Technical details' }),
        start ? h('p', { class: 'f6 mt-2' }, 'Branch: ', code(pr.head?.ref)) : null,
        h('p', { class: 'f6 mt-2' }, 'Account IDs: acting ', code(saved.viewer?.id), ' · pull request author ', code(pr.user?.id)),
        h('p', { class: 'f6' }, 'Pull request head: ', code(pr.head?.sha), ' · base: ', code(pr.base?.sha)),
        h('p', { class: 'f6' }, 'Commit the review is on: ', code(saved.commit)),
        saved.review ? h('p', { class: 'f6' }, 'Pending review ID: ', code(saved.review.id), ' · owner account ID ', code(saved.review.user?.id)) : null,
        pre(JSON.stringify({ repository: req.repo, target: op.target, pr, viewer: saved.viewer, review: saved.review ? reviewIdentity : null, commit: saved.commit,
          ...(saved.existingPending ? { existingPending: saved.existingPending } : {}) }, null, 2), 'Exact saved review and PR identities'),
        h('p', { class: 'f6 mb-0', text: 'Old comments keep the positions GitHub gave them. A changed summary, comment, owner or pull request needs a refresh and a new look. A write whose outcome is unknown is never repeated by itself.' }))));
}
