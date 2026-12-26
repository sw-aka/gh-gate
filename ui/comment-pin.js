import { nameDisplay } from './names.js';
// Passive review of daemon-owned evidence; no editors, API calls or approval actions.
export function commentPinPanel(req, { h, revealHidden = value => value, link: _link }, draft = req?.operation?.draft) {
  if (!['comment.pin', 'comment.unpin'].includes(req?.type)) return null;
  const op = req.operation, saved = op?.snapshot?.commentPin;
  if (saved?.version !== 1 || !['pin', 'unpin'].includes(saved.kind) || !saved.comment?.rest || !saved.issue?.rest || !saved.viewer || !Object.hasOwn(saved, 'currentPin')) return null;
  const comment = saved.comment.rest, issue = saved.issue.rest, pin = saved.currentPin;
  const visible = value => revealHidden(String(value ?? '(none)'));
  const code = value => h('code', { class: 'gg-mono wb-break-word' }, visible(value));
  const canonical = (raw, suffix, hash = '') => {
    try {
      const u = new URL(raw), prefix = `/${req.repo}`;
      return /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo)
        && typeof raw === 'string' && raw === u.href && u.origin === 'https://github.com' && !u.username && !u.password && !u.search
        && u.hash === hash && u.pathname.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() && u.pathname.slice(prefix.length) === suffix;
    } catch { return false; }
  };
  const exactComment = Number.isSafeInteger(comment.id) && comment.id > 0 && String(comment.id) === op.target && Number.isSafeInteger(issue.number) && issue.number > 0;
  const retained = req.commentPinOutcome?.observedTarget;
  const expectedTarget = { repository: req.repo?.toLowerCase(), repositoryId: saved.repository?.id, repositoryNodeId: saved.repository?.node_id,
    id: comment.id, node_id: comment.node_id, url: comment.url, html_url: comment.html_url, issueId: issue.id, issueNodeId: issue.node_id, issueNumber: issue.number, issueUrl: issue.html_url };
  const exactRetained = retained && Object.entries(expectedTarget).every(([key, value]) => value !== undefined && retained[key] === value)
    && ['repositoryId', 'id', 'issueId'].every(key => Number.isSafeInteger(retained[key]) && retained[key] > 0)
    && ['repositoryNodeId', 'node_id', 'issueNodeId'].every(key => typeof retained[key] === 'string' && /^[\x21-\x7e]{1,512}$/.test(retained[key]))
    && new Set([retained.repositoryNodeId, retained.node_id, retained.issueNodeId]).size === 3;
  const navigation = (url, label, allowed) => h(allowed ? 'a' : 'span', allowed ? { href: url, target: '_blank', rel: 'noopener noreferrer' } : {}, visible(label));
  const changed = !draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).length > 0;
  const body = text => h('pre', { class: 'gg-pre gg-value-preview wb-break-word', tabindex: '0', role: 'region', 'aria-label': 'Complete selected issue comment body' }, nameDisplay(h).revealText(text ?? '(none)'));
  const issueLabel = `#${issue.number}`;
  return h('section', { class: 'Box mb-3 gg-comment-pin', 'aria-label': 'Issue comment pin context' },
    h('div', { class: 'Box-body' },
      req.commentPinOutcome?.outcome === 'uncertain' ? h('p', { class: 'flash flash-warn' },
        'The pin outcome is uncertain. This request cannot be retried. ',
        exactRetained && exactComment && canonical(retained.html_url, `/issues/${issue.number}`, `#issuecomment-${comment.id}`)
          ? navigation(retained.html_url, 'Inspect the retained existing comment', true) : 'Inspect the originally reviewed issue comment before a new request.') : null,
      h('p', { class: 'f5' }, saved.kind === 'pin'
        ? `Pins this comment to the top of ${issueLabel}.`
        : `Unpins this comment from the top of ${issueLabel}. The comment stays in the conversation; the pinned slot is empty afterwards.`),
      changed ? h('p', { class: 'flash flash-warn', text: 'Unreviewed fields cannot change this operation. Save or submit a new request before approval.' }) : null,
      h('p', {}, navigation(issue.html_url, `#${issue.number}: ${issue.title}`, exactComment && canonical(issue.html_url, `/issues/${issue.number}`))),
      h('section', { class: 'Box mb-3', 'aria-label': 'Complete selected comment' },
        h('div', { class: 'Box-header' }, h('strong', {}, visible(comment.user?.login)), ' commented · ', navigation(comment.html_url, `Comment ${comment.id}`, exactComment && canonical(comment.html_url, `/issues/${issue.number}`, `#issuecomment-${comment.id}`))),
        h('div', { class: 'Box-body' }, body(comment.body))),
      h('details', { 'data-review-disclosure': 'comment-pin-identities' }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'Current pinned slot: ', pin ? ['Selected comment · pinned by ', h('strong', {}, visible(pin.pinnedBy?.login)), ' at ', code(pin.pinnedAt)] : 'No pinned comment'),
        h('p', { text: 'No comment is created or edited. Pinning a different comment requires a separate unpin approval first.' }),
        h('p', {}, 'Repository: ', code(saved.repository?.full_name), ' · ID: ', code(saved.repository?.id), ' · Node: ', code(saved.repository?.node_id)),
        h('p', {}, 'Issue ID: ', code(issue.id), ' · Node: ', code(issue.node_id)),
        h('p', {}, 'Comment ID: ', code(comment.id), ' · Node: ', code(comment.node_id), ' · API URL: ', code(comment.url)),
        h('p', {}, 'Acting user ID: ', code(saved.viewer.id), ' · Node: ', code(saved.viewer.node_id)),
        pin ? h('p', {}, 'Pin record ID: ', code(pin.id), ' · Node: ', code(pin.node_id)) : null,
        h('p', { text: 'The daemon reads the full current pin slot twice before approval and confirms the expected slot twice after its single write. GitHub has no atomic expected-slot condition: a concurrent pin after the final check can be replaced before verification. Deliberate replacement and automatic retries are unsupported. Observed state does not establish who caused it.' }))));
}
