import { isResolved, registerScreen } from './screen.js';

// The identity line names the account the reaction was prepared for; comment reactions are in ui/conversation-screens.js.
registerScreen(['issue.react', 'issue.unreact', 'pr.react', 'pr.unreact'], {
  identity: (req) => { const viewer = req.operation?.snapshot?.reaction?.viewer; return viewer?.login ? { actor: viewer } : {}; },
});
// Passive saved-intent display. The parent app owns editing and approval actions.
const reactions = {
  '+1': ['👍', 'Thumbs up'], '-1': ['👎', 'Thumbs down'], laugh: ['😄', 'Laugh'],
  hooray: ['🎉', 'Hooray'], confused: ['😕', 'Confused'], heart: ['❤️', 'Heart'],
  rocket: ['🚀', 'Rocket'], eyes: ['👀', 'Eyes'],
};
export function reactionPanel(req, { h, revealHidden }) {
  if (!/^(issue|pr|comment)\.(react|unreact)$/.test(req.type ?? '')) return null;
  const saved = req.operation?.snapshot?.reaction;
  if (!saved?.target || !saved.viewer || !Object.hasOwn(reactions, saved.content) || !['add', 'remove'].includes(saved.kind)) return null;
  const target = saved.target, [emoji, label] = reactions[saved.content];
  const visible = (value) => revealHidden(String(value ?? 'unavailable'));
  const own = saved.own;
  const before = own ? `${label} present (reaction ${own.id})` : `${label} absent`;
  const after = saved.kind === 'add' ? `${label} present` : `${label} absent`;
  const kind = target.kind === 'pr' ? 'Pull request' : target.kind === 'comment' ? 'Conversation comment' : 'Issue';
  const where = `${kind === 'Issue' ? 'issue' : kind === 'Pull request' ? 'pull request' : 'conversation comment'} ${target.kind === 'comment' ? target.id : `#${target.number}`}`;
  const identity = `${req.repo} · ${kind} ${target.kind === 'comment' ? target.id : `#${target.number}`} · target ID ${target.id}`;
  // Only canonical target links are promoted. Body text is never parsed as HTML.
  let link = null;
  try {
    const url = new URL(target.html_url);
    const number = target.kind === 'comment' ? /\/issues\/([1-9]\d*)$/.exec(target.issue_url ?? '')?.[1] : String(target.number);
    const prefix = `/${req.repo}/`;
    const suffixes = target.kind === 'comment' ? [`issues/${number}`, `pull/${number}`] : [`${target.kind === 'pr' ? 'pull' : 'issues'}/${number}`];
    if (/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) && /^[1-9]\d*$/.test(String(number)) &&
        url.origin === 'https://github.com' && !url.username && !url.password && !url.search && target.html_url === url.href &&
        suffixes.some((suffix) => url.pathname.toLowerCase() === `${prefix}${suffix}`.toLowerCase()) &&
        url.hash === (target.kind === 'comment' ? `#issuecomment-${target.id}` : '')) {
      link = h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', text: 'View target on GitHub' });
    }
  } catch { /* Invalid saved URLs remain unlinked. */ }
  const body = target.body ?? '';
  // Display an explicitly labelled excerpt; the daemon retains the full bounded body.
  const excerpt = body.length > 2000 ? `${body.slice(0, 2000)}\n[Excerpt ends; open the target for the full text]` : body;
  return h('section', { class: 'Box mb-3 gg-reaction min-width-0 width-full wb-break-word', 'aria-label': 'Saved reaction intent' },
    h('div', { class: 'Box-body min-width-0 wb-break-word' },
      h('p', { class: 'f5' }, h('span', { class: 'mr-1', 'aria-hidden': 'true', text: emoji }), ' ',
        h('strong', { text: `${saved.kind === 'add' ? 'Add' : 'Remove own'} ${label} reaction` }),
        ` ${saved.kind === 'add' ? 'to' : 'from'} ${where}. Only this account's reaction changes.`),
      h('div', { class: 'Box mb-2 min-width-0' },
        h('div', { class: 'Box-header min-width-0 wb-break-word' }, h('strong', {}, visible(target.author?.login ?? 'Deleted author')), ` · ${kind} ${target.kind === 'comment' ? '' : `#${target.number}`}`.trimEnd(),
          link ? [' · ', link] : null),
        h('div', { class: 'Box-body min-width-0' },
          target.title == null ? null : h('p', { class: 'f5 text-bold' }, visible(target.title)),
          h('pre', { class: 'gg-pre gg-value-preview gg-reaction-excerpt min-width-0 width-full', 'aria-label': 'Target excerpt' }, visible(excerpt || '(No description)')))),
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'f6' }, visible(identity), ' · content ', h('code', { text: saved.content })),
        h('p', { class: 'f6' }, 'Acting account ID: ', visible(String(saved.viewer.id))),
        h('dl', { class: 'gg-reaction-state min-width-0 wb-break-word', 'aria-label': 'Your reaction before and after' },
          h('dt', { text: 'Before' }), h('dd', {}, visible(before)), h('dt', { text: (isResolved(req) ? 'Requested' : 'After approval') }), h('dd', {}, visible(after))),
        h('p', { class: 'f6', text: `${saved.reactions?.length ?? 0} ${label} reaction${saved.reactions?.length === 1 ? '' : 's'} on the target when reviewed.` }))));
}
