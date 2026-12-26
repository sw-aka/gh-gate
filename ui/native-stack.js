// Passive display of a saved GitHub stack link or unstack. Editing and approval stay in the parent app.
export function nativeStackPanel(req, { h, revealHidden }) {
  if (req.type !== 'stack.link' && req.type !== 'stack.unstack') return null;
  const saved = req.operation?.snapshot?.nativeStack;
  if (!saved || !['create', 'add', 'unstack'].includes(saved.mode)) return null;
  const visible = (value) => revealHidden(String(value ?? 'unavailable'));
  const pullLink = (pr) => {
    let href;
    try {
      const url = new URL(pr.html_url);
      if (/^[1-9]\d*$/.test(String(pr.number)) && pr.html_url === url.href && url.origin === 'https://github.com' && !url.username && !url.password &&
          !url.search && !url.hash && url.pathname.toLowerCase() === `/${req.repo}/pull/${pr.number}`.toLowerCase()) href = url.href;
    } catch { /* Malformed saved URLs remain plain text. */ }
    const title = visible(`#${pr.number}: ${pr.title}`);
    return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, title) : h('span', {}, title);
  };
  const layers = (title, pulls, mark) => h('section', { class: 'Box min-width-0', 'aria-label': title },
    h('div', { class: 'Box-header' }, h('h3', { class: 'f5 m-0', text: title })),
    h('ol', { class: 'gg-subissue-order-list m-0' }, pulls.map((pr) => h('li', { class: 'gg-subissue-order-item' },
      h('div', { class: 'min-width-0 wb-break-word' }, pullLink(pr),
        h('div', { class: 'f6 color-fg-muted' }, visible(pr.head?.ref), ' → ', visible(pr.base?.ref)),
        mark(pr) ? h('span', { class: 'Label ml-2', text: mark(pr) }) : null)))));
  const adding = new Set((saved.add ?? []).map(Number));
  if (saved.mode === 'unstack') {
    const pulls = Array.isArray(saved.stack?.pulls) ? saved.stack.pulls : [];
    return h('section', { class: 'Box mb-3 min-width-0 width-full', 'aria-label': 'GitHub stack' },
      h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: `Unstack GitHub stack #${visible(saved.stack?.number)}${saved.pull ? ` (the stack holding PR #${visible(saved.pull)})` : ''}` })),
      h('div', { class: 'Box-body min-width-0' },
        layers('Stack, bottom first', pulls, (pr) => pr.merged ? 'Merged, stays' : pr.state !== 'open' ? 'Closed' : 'Leaves the stack'),
        h('p', { class: 'f6 color-fg-muted mt-3 mb-0', text: 'Open PRs leave the stack; merged or queued PRs stay. The PRs, their branches and their bases are not changed. If none remain, GitHub deletes the stack.' })));
  }
  const pulls = Array.isArray(saved.pulls) ? saved.pulls : [];
  return h('section', { class: 'Box mb-3 min-width-0 width-full', 'aria-label': 'GitHub stack' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: saved.mode === 'add' ? `Add to GitHub stack #${visible(saved.stack?.number)}` : 'Link as a GitHub stack' })),
    h('div', { class: 'Box-body min-width-0' },
      layers('Stack after approval, bottom first', pulls, (pr) => adding.has(pr.number) ? (saved.mode === 'add' ? 'Added' : null) : 'Already in the stack'),
      h('p', { class: 'f6 color-fg-muted mt-3 mb-0', text: 'Only GitHub\'s stack record changes; the PRs, branches and bases stay as they are. While stacked, GitHub refuses base changes and plain merges of these PRs: use gh-gate stack merge, or unstack first.' })));
}
