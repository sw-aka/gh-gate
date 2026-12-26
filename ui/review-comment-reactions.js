import { reactionRow, registerScreen, removed } from './screen.js';
import { REACTIONS, hunkRows, lineWords, reactionChoices, reviewBody, reviewDiff } from './review-render.js';

// The reaction is the pinned account's: the identity line names it, the panel does not.
registerScreen(['pr.review-comment-react', 'pr.review-comment-unreact'], {
  identity: (req) => {
    const viewer = req?.operation?.snapshot?.reviewCommentReaction?.viewer;
    return viewer?.login ? { actor: viewer } : {};
  },
  fields: { content: { label: 'Reaction', choices: reactionChoices() }, comment: { label: 'Comment ID' }, commit: { label: 'Head commit when reviewed' } },
});

/** The changes table row: the acting account's reaction on the comment. */
export function reviewCommentReactionChanges(req, draft) {
  const saved = req?.operation?.snapshot?.reviewCommentReaction;
  if (!saved?.comment?.rest || !Object.hasOwn(REACTIONS, saved.content)) return [];
  const selected = String(saved.comment.rest.id) === draft?.comment && saved.content === draft?.content && saved.pr?.head?.sha === draft?.commit;
  return [[reactionRow(saved.content, ` on comment ${saved.comment.rest.id}`), saved.own ? 'Present' : 'Absent',
    selected ? saved.kind === 'add' ? 'Present' : removed('Absent') : 'Save changes to load the selected comment and reaction']];
}

// Passive daemon-owned published-comment evidence. Normal app controls own approval.
const labels = REACTIONS;
export function reviewCommentReactionPanel(req, { h, revealHidden = value => value, link: _link }, draft = req?.operation?.draft) {
  if (!['pr.review-comment-react', 'pr.review-comment-unreact'].includes(req?.type)) return null;
  const op = req.operation, saved = op?.snapshot?.reviewCommentReaction;
  if (saved?.version !== 1 || !saved.comment?.rest || !saved.comment.graphql || !saved.pr || !saved.review || !saved.viewer || !Object.hasOwn(labels, saved.content)) return null;
  const c = saved.comment.rest, g = saved.comment.graphql, pr = saved.pr, own = saved.own, [emoji, label] = labels[saved.content];
  const visible = value => revealHidden(String(value ?? 'unavailable')), code = value => h('code', { class: 'gg-mono wb-break-word' }, visible(value));
  const canonical = raw => {
    try {
      const url = new URL(raw), prefix = `/${req.repo}`, suffix = `/pull/${pr.number}`;
      return typeof raw === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo)
        && raw === url.href && url.origin === 'https://github.com' && !url.username && !url.password && !url.search
        && url.pathname.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() && url.pathname.slice(prefix.length) === suffix
        && [`#discussion_r${c.id}`, `#discussion-diff-${c.id}`].includes(url.hash);
    } catch { return false; }
  };
  const matches = Number.isSafeInteger(c.id) && c.id > 0 && String(c.id) === op.draft?.comment && Number.isSafeInteger(pr.number) && pr.number > 0 && String(pr.number) === op.target;
  const link = (url, text, allowed) => h(allowed ? 'a' : 'span', allowed ? { href: url, target: '_blank', rel: 'noopener noreferrer' } : {}, visible(text));
  const dirty = !draft || draft.comment !== String(c.id) || draft.commit !== pr.head?.sha || draft.content !== saved.content || Object.keys(draft).some(key => !['comment', 'commit', 'content'].includes(key));
  const expected = { repository: req.repo?.toLowerCase(), repositoryId: saved.repository?.id, repositoryNodeId: saved.repository?.node_id,
    id: c.id, node_id: c.node_id, url: c.url, html_url: c.html_url, pull_request_url: c.pull_request_url, prId: pr.id, prNodeId: pr.node_id, prNumber: pr.number, reviewId: saved.review.id, reviewNodeId: saved.review.node_id };
  const retained = req.reviewCommentReactionOutcome?.observedTarget;
  const retainedMatches = matches && retained && Object.entries(expected).every(([key, value]) => value !== undefined && retained[key] === value)
    && ['repositoryId', 'id', 'prId', 'prNumber', 'reviewId'].every(key => Number.isSafeInteger(retained[key]) && retained[key] > 0)
    && ['repositoryNodeId', 'node_id', 'prNodeId', 'reviewNodeId'].every(key => typeof retained[key] === 'string' && /^[\x21-\x7e]{1,512}$/.test(retained[key]))
    && new Set([retained.repositoryNodeId, retained.node_id, retained.prNodeId, retained.reviewNodeId]).size === 4;
  const location = (start, end) => lineWords({ line: end, side: c.side, startLine: start, startSide: c.start_side ?? c.side }) ?? 'Line not known';
  const remove = saved.kind === 'remove';
  return h('section', { class: 'Box mb-3 gg-review-comment-reaction', 'aria-label': 'Review comment reaction context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, emoji, ' ', `${remove ? 'Remove your' : 'Add'} ${label} reaction`)),
    h('div', { class: 'Box-body' },
      req.reviewCommentReactionOutcome?.outcome === 'uncertain' ? h('p', { class: 'flash flash-warn' }, 'Reaction outcome is uncertain. This request cannot be retried. ',
        retainedMatches && canonical(retained.html_url) ? link(retained.html_url, 'Inspect the retained existing comment', true) : 'Inspect the originally reviewed comment before a new request.') : null,
      h('p', { class: 'mb-2' }, remove ? 'Removes your ' : 'Adds a ', emoji, ` ${label} reaction`,
        remove ? ' from this review comment. ' : ' to this review comment. ', 'The reaction is public; the comment text does not change.'),
      dirty ? h('p', { class: 'flash flash-warn', text: 'Comment or reaction selection has unsaved changes. Save to review fresh context before approval.' }) : null,
      h('p', { class: 'f6 color-fg-muted' }, 'Pull request: ', visible(pr.title)),
      h('article', { class: 'Box mb-3', 'aria-label': 'Complete published review comment' },
        h('div', { class: 'Box-header f6' }, code(c.path), ' · ',
          g.subjectType === 'FILE' ? 'Comment on the whole file' : `${location(g.originalStartLine, g.originalLine)} when written`,
          g.subjectType === 'LINE' && g.outdated ? ' · Outdated' : ''),
        h('div', { class: 'Box-body' },
          g.subjectType === 'FILE' ? null : reviewDiff(h, hunkRows(c.diff_hunk, { line: g.originalLine, side: c.side, startLine: g.originalStartLine, startSide: c.start_side ?? c.side }),
            { label: 'Code the comment is on', side: c.side }),
          h('p', { class: 'f6 mb-2' }, h('strong', {}, visible(c.user?.login ?? 'Deleted author')), ' · ', link(c.html_url, `Review comment ${c.id}`, matches && canonical(c.html_url))),
          reviewBody(h, c.body, { repo: req.repo, label: 'Complete published review comment body', focusable: true }))),
      h('details', { class: 'f6 color-fg-muted mt-2', 'data-review-disclosure': 'review-comment-reaction-identities' }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'mb-1', text: `${saved.reactions?.length ?? 0} ${label} reaction${saved.reactions?.length === 1 ? '' : 's'} on the comment when reviewed. Only this account’s reaction changes.` }),
        g.subjectType === 'LINE' ? h('p', { class: 'mb-1' }, g.line == null ? 'Not in the current diff' : `In the current diff: ${location(g.startLine, g.line)}`, g.outdated ? ' · outdated' : '') : null,
        g.subjectType === 'LINE' && g.originalLine == null ? h('p', { class: 'mb-1' }, 'Position in the diff when written: ', code(c.original_position ?? c.position), ' (no line number)') : null,
        h('p', { class: 'mb-1' }, 'Head commit when reviewed: ', code(pr.head?.sha)),
        h('p', { class: 'mb-1' }, 'Comment written on commit: ', code(c.original_commit_id)),
        h('p', { class: 'mb-1' }, 'Repository ID/node: ', code(saved.repository?.id), ' / ', code(saved.repository?.node_id)),
        h('p', { class: 'mb-1' }, 'PR ID/node: ', code(pr.id), ' / ', code(pr.node_id), ' · Parent review ID/node: ', code(saved.review.id), ' / ', code(saved.review.node_id)),
        h('p', { class: 'mb-1' }, 'Comment ID/node: ', code(c.id), ' / ', code(c.node_id), ' · API URL: ', code(c.url)),
        h('p', { class: 'mb-1' }, 'Account ID/node: ', code(saved.viewer.id), ' / ', code(saved.viewer.node_id), ' · Own reaction ID: ', code(own?.id ?? '(none)')),
        h('pre', { class: 'gg-pre gg-value-preview', tabindex: '0', role: 'region', 'aria-label': 'Verified raw review comment anchors' }, visible(JSON.stringify(Object.fromEntries(['line', 'original_line', 'start_line', 'original_start_line', 'side', 'start_side', 'position', 'original_position', 'subject_type', 'in_reply_to_id'].map(key => [key, Object.hasOwn(c, key) ? { present: true, value: c[key] } : { present: false }])), null, 2))),
        h('p', { class: 'mb-1', text: 'Right before the change, gh-gate checks this context again, then confirms the reaction twice. GitHub cannot make a reaction conditional on the comment or the head, so a change in between can leave the outcome uncertain; nothing is retried by itself.' }))));
}
