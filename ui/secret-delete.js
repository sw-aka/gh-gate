import { reviewTime } from './review-render.js';
export function secretDeletePanel(req, { h, revealHidden = value => [value] }, draft = req?.operation?.draft) {
  const saved = req?.operation?.snapshot?.secretDelete;
  if (!saved) return null;
  const selected = String(draft.name).toUpperCase() === saved.name && (draft.app ?? 'actions') === saved.app && (draft.env ?? null) === saved.env;
  const code = value => h('code', { class: 'gg-mono' }, ...revealHidden(String(value)));
  const app = { actions: 'Actions', dependabot: 'Dependabot', codespaces: 'Codespaces' }[draft.app ?? 'actions'];
  const kv = rows => h('dl', { class: 'gg-kv mb-3' }, ...rows.map(([label, value]) => [h('dt', { text: label }), h('dd', null, value)]));
  return h('section', { class: 'Box mb-3', 'aria-label': 'Secret deletion review' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Secret' })),
    h('div', { class: 'Box-body' },
      h('p', null, 'Permanently deletes the ', app ? `${app} ` : '', 'secret ', code(draft.name), draft.env !== undefined ? [' from the environment ', code(draft.env)] : ' from this repository', '.'),
      h('p', { class: 'mb-3', text: 'Workflows, Dependabot updates or Codespaces that use it may fail, or pick up a secret with the same name from a broader scope.' }),
      kv([
        ['Used by', app ?? revealHidden(String(draft.app))],
        ['Scope', draft.env === undefined ? '(repository scope)' : ['Environment ', code(draft.env)]],
        ...(selected && saved.current ? [['Created', reviewTime(h, saved.current.created_at, revealHidden)], ['Last updated', reviewTime(h, saved.current.updated_at, revealHidden)]] : []),
      ]),
      !selected ? h('p', { class: 'flash flash-warn', text: 'Save changes to load the selected secret metadata before approving.' })
        : !saved.current ? h('p', { class: 'f6', text: 'Secret metadata unavailable' }) : null,
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('p', { class: 'mt-2 f6', text: 'Only the name, scope and timestamps are read. The secret value is never fetched or shown.' }))));
}
