import { registerScreen } from './screen.js';

// The identity line names the account the relation was prepared for.
registerScreen('issue.close-duplicate', {
  identity: (req) => { const viewer = req.operation?.snapshot?.issueDuplicate?.viewer; return viewer?.login ? { actor: viewer } : {}; },
});

// Passive saved relation. All editing, networking and approval belong to the parent.
export function issueDuplicatePanel(req, { h, revealHidden = value => value }, draft = req?.operation?.draft) {
  if (req?.type !== 'issue.close-duplicate') return null;
  const saved = req.operation?.snapshot?.issueDuplicate;
  if (saved?.version !== 1 || saved.kind !== 'close-duplicate' || !saved.source?.rest || !saved.canonical?.rest || !saved.repository || !saved.viewer) return null;
  const source = saved.source.rest, canonical = saved.canonical.rest;
  const visible = value => revealHidden(String(value ?? '(none)'));
  const code = value => h('code', {}, visible(value));
  const issueLink = issue => {
    let href;
    try {
      const url = new URL(issue.html_url);
      if (/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) && Number.isSafeInteger(issue.number) && issue.number > 0 &&
          issue.html_url === url.href && url.origin === 'https://github.com' && !url.username && !url.password && !url.search && !url.hash &&
          url.pathname.toLowerCase() === `/${req.repo}/issues/${issue.number}`.toLowerCase()) href = issue.html_url;
    } catch { /* Invalid saved URLs remain plain text. */ }
    return h(href ? 'a' : 'span', href ? { href, target: '_blank', rel: 'noopener noreferrer' } : {}, visible(`#${issue.number}: ${issue.title}`));
  };
  const changed = draft?.canonical !== canonical.number;
  const issueCard = (title, issue) => h('section', { class: 'Box mb-2', 'aria-label': title },
    h('div', { class: 'Box-header', text: title }), h('div', { class: 'Box-body' },
      h('span', { class: 'Label mr-2' }, visible(issue.state)), issueLink(issue),
      issue.state_reason ? h('p', { class: 'f6 mt-2 mb-0' }, 'Close reason: ', visible(issue.state_reason)) : null,
      h('details', { class: 'mt-2', 'data-review-disclosure': JSON.stringify(['issue-duplicate-description', title, saved.repository.id, issue.id, issue.node_id]) }, h('summary', { text: 'Issue description' }),
        h('pre', { class: 'gg-pre wb-break-word' }, visible(issue.body || 'No description provided.')))));
  return h('section', { class: 'Box mb-3 gg-issue-duplicate', 'aria-label': 'Close issue as duplicate context' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'f5' }, 'Closes ', code(`#${source.number}`), ' as a duplicate of ', code(`#${canonical.number}`), '. No comment is posted.'),
      changed ? h('p', { class: 'flash flash-warn', text: 'The duplicate issue number changed and is not reviewed yet. Save changes to load it; the issues below are still the previous selection.' }) : null,
      issueCard('Issue to close', source),
      issueCard('Duplicate of', canonical),
      h('details', { 'data-review-disclosure': JSON.stringify(['issue-duplicate-identities', saved.repository.id, source.id, source.node_id, canonical.id, canonical.node_id]) }, h('summary', { text: 'Technical details' }),
        h('p', {}, 'Acting account ID: ', code(saved.viewer.id), ' · Node: ', code(saved.viewer.node_id)),
        h('p', {}, 'Repository: ', code(saved.repository.full_name), ' · ID: ', code(saved.repository.id), ' · Node: ', code(saved.repository.node_id)),
        h('p', {}, 'Issue to close ID: ', code(source.id), ' · Node: ', code(source.node_id), ' · API URL: ', code(source.url)),
        h('p', {}, 'Duplicate of ID: ', code(canonical.id), ' · Node: ', code(canonical.node_id), ' · API URL: ', code(canonical.url)),
        h('p', {}, 'The daemon requires two agreeing observations of the exact relationship. Observed state does not establish who caused it. Changed GitHub context requires Save or Refresh and another review.'))));
}
