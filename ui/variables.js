export function variablePanel(req, { h, revealHidden = value => [value] }, draft = req?.operation?.draft) {
  if (!['variable.set', 'variable.delete'].includes(req?.type)) return null;
  const saved = req.operation.snapshot.variable;
  if (!saved) return null;
  const selected = String(draft.name).toUpperCase() === saved.name && (draft.env ?? null) === saved.env;
  const deleting = req.type === 'variable.delete';
  const text = value => h('pre', { class: 'gg-pre' }, ...revealHidden(String(value)));
  const code = value => h('code', { class: 'gg-mono' }, ...revealHidden(String(value)));
  const name = code(String(draft.name).toUpperCase());
  const named = draft.env === undefined ? ['repository variable ', name] : ['variable ', name, ' in the environment ', code(draft.env)];
  const action = deleting ? 'Deletes the ' : saved.current ? 'Replaces the value of the ' : 'Creates the ';
  return h('section', { class: 'Box mb-3', 'aria-label': 'Actions variable review' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: deleting ? 'Delete Actions variable' : saved.current ? 'Replace Actions variable value' : 'Create Actions variable' })),
    h('div', { class: 'Box-body' },
      h('p', null, action, ...named, '.',
        deleting ? ' Workflows that read it get an empty value, or a value with the same name from a broader scope.' : ''),
      deleting ? null : h('p', { class: 'f6 color-fg-muted', text: 'Variables are plain text, not secrets: anyone who can read this repository’s Actions variables can see the value.' }),
      !selected ? h('p', { class: 'flash flash-warn', text: 'Save changes to load the selected variable and review its current value.' }) : null,
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('div', { class: 'mt-2 f6' },
          h('p', {}, 'Scope: ', ...(draft.env === undefined ? ['repository'] : ['environment ', code(draft.env)]), '. GitHub stores names in uppercase; names are case-insensitive.'),
          h('p', { text: 'Environment variables override repository variables with the same name for jobs using that environment. Values are visible in this approval request.' }),
          selected && !deleting ? h('div', null,
            h('p', { class: 'mb-1', text: 'Current value on GitHub:' }), text(saved.current?.value ?? '(variable does not exist or is not readable)'),
            h('p', { class: 'mb-1', text: 'Value after approval:' }), text(draft.body ?? '')) : null,
          h('p', { text: 'Uncertain writes are never retried automatically.' })))));
}
