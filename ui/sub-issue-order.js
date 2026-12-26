import { isResolved } from './screen.js';
// Passive display of the complete saved order. Editing and approval stay in the parent app.
export function subIssueOrderPanel(req, { h, revealHidden }) {
  if (req.type !== 'issue.sub-reorder') return null;
  const saved = req.operation?.snapshot?.subIssueOrder;
  if (!saved?.parent || !saved.child || !saved.anchor || !['before', 'after'].includes(saved.position) ||
      !Array.isArray(saved.before) || !Array.isArray(saved.after)) return null;
  const visible = (value) => revealHidden(String(value ?? 'unavailable'));
  const issueLink = (issue) => {
    let href;
    try {
      const url = new URL(issue.html_url);
      if (/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) &&
          /^[1-9]\d*$/.test(String(issue.number)) && issue.html_url === url.href &&
          url.origin === 'https://github.com' && !url.username && !url.password && !url.search && !url.hash &&
          url.pathname.toLowerCase() === `/${req.repo}/issues/${issue.number}`.toLowerCase()) href = url.href;
    } catch { /* Malformed saved URLs remain plain text. */ }
    const title = visible(`#${issue.number}: ${issue.title}`);
    return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, title) : h('span', {}, title);
  };
  const order = (title, entries, proposed) => h('section', { class: 'Box min-width-0', 'aria-label': title },
    h('div', { class: 'Box-header' }, h('h3', { class: 'f5 m-0', text: title })),
    h('ol', { class: 'gg-subissue-order-list m-0' }, entries.map((issue) => h('li', {
      class: `gg-subissue-order-item${issue.id === saved.child.id ? ' gg-subissue-order-moved' : ''}`,
    }, h('div', { class: 'min-width-0 wb-break-word' }, issueLink(issue),
      issue.id === saved.child.id ? h('span', { class: 'Label ml-2', text: proposed ? 'Moved issue' : 'Issue to move' }) :
        issue.id === saved.anchor.id ? h('span', { class: 'Label ml-2', text: 'Position reference' }) : null)))));
  return h('section', { class: 'Box mb-3 min-width-0 width-full', 'aria-label': 'Saved sub-issue order' },
    h('div', { class: 'Box-body min-width-0' },
      h('p', { class: 'f5' }, 'Move ', h('strong', {}, visible(`#${saved.child.number}`)),
        ` ${saved.position} `, h('strong', {}, visible(`#${saved.anchor.number}`)), ' in the sub-issues of ', issueLink(saved.parent),
        '. The same sub-issues stay; only their order changes.'),
      h('div', { class: 'gg-subissue-order-columns' }, order('Current order', saved.before, false), order((isResolved(req) ? 'Requested' : 'After approval'), saved.after, true)),
      h('details', { class: 'mt-3' }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'f6', text: `${saved.before.length} sub-issues. Save changed issue numbers to load a new comparison. Any change to membership or order on GitHub requires another review.` }))));
}
