// Human-only saved presentation data. Never derive reviewed labels from dirty editors.
export function repoForkIdentity(req) {
  if (req.type !== 'repo.fork') return null;
  const saved = req.operation?.snapshot?.repoFork?.evidence;
  return saved ? { source: saved.source.full_name, destination: saved.destination } : req.operation?.savedFork ?? null;
}

// The creation time as local text with a machine-readable datetime (this module is also evaluated without imports).
function acceptedTime(h, iso, visible) {
  const d = new Date(typeof iso === 'string' ? iso : NaN);
  return Number.isNaN(d.getTime()) ? visible(iso ?? 'at an unknown time') : h('time', { datetime: d.toISOString(), title: d.toLocaleString(), text: d.toLocaleString() });
}

export function repoForkPanel(req, draft, { h, revealHidden = value => value }) {
  const saved = req.operation?.snapshot?.repoFork;
  if (!saved) return h('p', { class: 'flash flash-error', text: 'Save or refresh to review repository fork creation.' });
  const e = saved.evidence, visible = value => revealHidden(String(value));
  const code = value => h('code', { class: 'gg-mono' }, visible(value));
  const kv = (label, value) => [h('dt', { text: label }), h('dd', {}, value)];
  const branches = saved.intent['default-branch-only'] === true ? 'Default branch only' : 'All branches and tags';
  return h('section', { class: 'Box mb-3', 'aria-label': 'Repository fork plan' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'New fork' })),
    h('div', { class: 'Box-body' },
      h('p', {}, 'Creates the repository ', code(e.destination), ' as a fork of ', code(e.source.full_name), '. Nothing in ', code(e.source.full_name), ' changes.'),
      JSON.stringify(saved.intent) !== JSON.stringify(draft) ? h('p', { class: 'flash flash-warn', text: 'Unsaved changes: save to update this review before approving.' }) : null,
      h('dl', { class: 'gg-kv mb-3' },
        kv('Visibility', visible(e.source.visibility)), kv('Default branch', code(e.source.default_branch)), kv('Copies', branches),
        kv('Description', visible(e.source.description || '(empty)')), kv('Homepage', visible(e.source.homepage || '(empty)'))),
      h('table', { class: 'width-full mb-3', 'aria-label': 'Branches and tags copied' },
        h('thead', {}, h('tr', {}, ...['Branch or tag', 'Commit'].map(text => h('th', { text })))),
        h('tbody', {}, ...e.copiedRefs.map(ref => h('tr', {}, h('th', { scope: 'row' }, code(ref.ref)), h('td', {}, `${ref.type} `, h('code', { class: 'gg-mono gg-sha', title: String(ref.sha) }, String(ref.sha).slice(0, 7))))))),
      h('p', { class: 'flash mb-2', text: `Owners of ${e.owner.login} get access to the copied history. GitHub applies its usual fork settings (issues are normally off); change them afterward with separate requests.` }),
      req.repoFork?.accepted ? h('p', {}, `Returned repository ID ${req.repoFork.accepted.id} · created `, acceptedTime(h, req.repoFork.accepted.created_at, visible)) : null,
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('div', { class: 'mt-2 f6' },
          h('p', {}, `Acting account ID ${e.actor.id} · destination namespace ${e.owner.login} (ID ${e.owner.id}, ${e.owner.type}, ${e.role})`),
          h('p', {}, `Source: ${e.source.full_name} (ID ${e.source.id}, node ${e.source.node_id}); network ID ${e.network.id}`),
          h('p', {}, 'Destination before approval: Absent (404; inaccessible collisions remain possible).'),
          h('p', { text: 'The copied refs point at existing Git objects; no file edits are requested. Source refs are rechecked immediately before POST. GitHub cannot pin a fork POST to these SHAs: movement during creation can cause a changed, unconfirmed fork, never a silent success.' }),
          h('p', { text: 'Wiki, Projects, Discussions, Actions, security, permissions and organization policy are service-managed defaults, not copied settings. No issues, pull requests, release records, secrets or collaborator grants are requested. Private visibility does not promise identical access.' }),
          h('p', { text: 'No local clone or remote is configured; clone separately with caller credentials after confirmation.' }),
          h('p', { text: 'Existing forks are never adopted. A lost POST response leaves attribution uncertain; no automatic replay, rollback or retry of creation.' }),
          h('pre', { class: 'gg-pre' }, visible(`POST /repos/${saved.intent.source}/forks\n${JSON.stringify(e.body, null, 2)}`)),
          req.repoFork?.settings ? h('pre', { class: 'gg-pre' }, visible(JSON.stringify(req.repoFork.settings, null, 2))) : null))));
}
