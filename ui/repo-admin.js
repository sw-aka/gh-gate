import { isResolved } from './screen.js';
// The SHA256 fingerprint GitHub lists for a deploy key, computed in the page from the public key text.
function keyFingerprint(h, key) {
  const el = h('code', { class: 'gg-mono', 'data-key-fingerprint': '', text: 'Computing' });
  try {
    const bytes = Uint8Array.from(atob(String(key).split(' ')[1] ?? ''), c => c.charCodeAt(0));
    if (!bytes.length || !globalThis.crypto?.subtle) throw new Error('unavailable');
    globalThis.crypto.subtle.digest('SHA-256', bytes).then(digest => {
      el.textContent = `SHA256:${btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/=+$/, '')}`;
    }, () => { el.textContent = 'Unavailable'; });
  } catch { el.textContent = 'Unavailable'; }
  return el;
}
export function repoAdminPanel(req, { h, revealHidden = value => [value] }, draft = req?.operation?.draft) {
  const saved = req?.operation?.snapshot?.repoAdmin;
  if (!saved) return null;
  const text = value => h('pre', { class: 'gg-pre' }, ...revealHidden(String(value)));
  const code = value => h('code', { class: 'gg-mono' }, ...revealHidden(String(value)));
  const kv = rows => h('dl', { class: 'gg-kv mb-3' }, ...rows.filter(Boolean).map(([label, value]) => [h('dt', { text: label }), h('dd', null, value)]));
  const repo = saved.repository, resource = saved.resource;
  const selected = !resource || resource.id === draft.id;
  const lifecycle = ['repo.archive', 'repo.unarchive', 'repo.delete'].includes(req.type);
  const rename = req.type === 'repo.rename';
  const renameChanged = rename && draft['new-name'] !== saved.destination?.name;
  const writeKey = req.type === 'repo.deploy-key.add' && draft['allow-write'];
  // The daemon accepts only req.repo, typed exactly, as the deletion confirmation. GitHub's own
  // spelling of the name (which can have capitals) is shown once, as information, never as the
  // name to type.
  const githubName = req.type === 'repo.delete' && typeof repo.full_name === 'string' && repo.full_name !== req.repo ? repo.full_name : null;
  // The instruction to type the name is shown only while typing it can still lead to approval:
  // not on a finished request (its box is read-only), and not when the agent submitted the
  // confirmation itself (the daemon then refuses approval whatever is typed).
  const canConfirm = req.status === 'pending' && !Object.hasOwn(req.operation?.original ?? {}, 'confirm');
  const prefix = draft['key-prefix'] ?? resource?.key_prefix, template = draft['url-template'] ?? resource?.url_template;
  const summary = {
    'repo.rename': () => ['Renames ', code(repo.full_name), ' to ', code(saved.destination?.full_name ?? '(refresh to load)'), '. Code, issues, pull requests, visibility and collaborator permissions move with it.'],
    'repo.archive': () => ['Archives ', code(repo.full_name), '. It becomes read-only: code, issues, pull requests and releases can no longer be changed until someone unarchives it.'],
    'repo.unarchive': () => ['Unarchives ', code(repo.full_name), '. It becomes active again, and collaborators and automation regain the write access they had before.'],
    'repo.delete': () => ['Permanently deletes ', code(req.repo), githubName ? [' (shown on GitHub as ', code(githubName), ')'] : null, ' with its code, issues, pull requests, wiki, releases and settings.'],
    'repo.autolink.create': () => ['Adds an autolink: references such as ', code(`${prefix ?? ''}123`), ' in issues, pull requests and commits link to ', code(String(template ?? '').replace('<num>', '123')), '.'],
    'repo.autolink.delete': () => ['Deletes the autolink for ', code(prefix ?? '(unknown)'), '. Existing and new references with this prefix stop linking to ', code(template ?? '(unknown)'), '.'],
    'repo.deploy-key.add': () => ['Adds the deploy key ', code(draft.title ?? '(untitled)'), writeKey ? ' with read and write access.' : ' with read-only access.', ' Whoever holds the matching private key can ', writeKey ? 'clone and push to this repository.' : 'clone this repository.'],
    'repo.deploy-key.delete': () => ['Removes the deploy key ', code(resource?.title ?? '(unknown)'), ' from this repository. Deployments that use it may stop working.'],
  }[req.type]?.() ?? [];
  const warning = {
    'repo.rename': 'GitHub redirects the old web and Git URLs only until someone reuses the old name. GitHub Pages URLs and Actions references to this repository may break; update integrations and links.',
    'repo.delete': 'Links and integrations that use this repository will break.',
  }[req.type];
  const renameTable = rename ? h('table', { class: 'width-full mb-3', 'aria-label': 'Repository name change' },
    h('thead', null, h('tr', null, ...['Field', 'Current', (isResolved(req) ? 'Requested' : 'After approval')].map(value => h('th', { text: value })))),
    h('tbody', null, ...[
      ['Repository', repo.full_name, saved.destination?.full_name],
      ['Web URL', repo.html_url, saved.destination?.html_url],
      ['Git URL', `${repo.html_url}.git`, `${saved.destination?.html_url}.git`],
    ].map(([label, before, after]) => h('tr', null, h('th', { scope: 'row', class: 'f6', text: label }), h('td', null, code(before)), h('td', null, code(after)))))) : null;
  const technical = [
    h('p', { text: `Repository ID: ${repo.id}` }),
    rename ? h('p', { text: saved.actor ? `Acting GitHub account: ${saved.actor.login} · ID ${saved.actor.id}` : 'Refresh to load the acting GitHub account.' }) : null,
    rename ? h('p', null, 'SSH Git URL: ', code(`git@github.com:${repo.full_name}.git`), ' → ', code(`git@github.com:${saved.destination?.full_name}.git`)) : null,
    rename ? h('p', { text: `Owner (${repo.owner?.login}), visibility (${repo.visibility}) and Repository ID stay the same. Saved destination lookup: ${saved.destination?.availability ?? 'missing; refresh required'}. Both source and destination must remain allowed by policy.` }) : null,
    rename ? h('p', { text: 'Your local Git remotes and configuration are not changed. The gate allowlist and automatic-approval rules are not changed.' }) : null,
    req.type === 'repo.delete' ? h('p', { text: 'This approval never deletes a different repository after a rename or transfer.' }) : null,
    req.type === 'repo.autolink.create' ? h('p', { text: 'Only the first <num> in the URL is replaced.' }) : null,
    req.type === 'repo.deploy-key.add' ? h('p', { text: 'GitHub may remove the key if the token that created it is revoked.' }) : null,
    lifecycle ? h('div', null, h('p', { text: 'Current repository on GitHub:' }), text(JSON.stringify(repo, null, 2))) : null,
    resource && selected ? h('div', null, h('p', { text: 'Resource to delete:' }), text(JSON.stringify(resource, null, 2))) : null,
    !lifecycle && !rename && !resource ? h('div', null, h('p', { text: 'Exact creation contents:' }),
      ...req.operation.spec.fields.filter(f => draft[f.key] !== undefined).map(f => h('div', null, h('p', { class: 'mb-0', text: f.label }), text(draft[f.key])))) : null,
  ];
  return h('section', { class: 'Box mb-3', 'aria-label': 'Repository administration review' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: rename ? 'New name' : resource || req.type.includes('autolink') || req.type.includes('deploy-key') ? 'Repository setting' : 'Repository' })),
    h('div', { class: 'Box-body' },
      h('p', null, ...summary),
      // Consequences are in the red notice (ui/risk.js); rename and delete details add to it, as plain text.
      warning ? h('p', { class: 'mb-3', text: warning }) : null,
      githubName && canConfirm ? h('p', { 'data-confirm-name': '' }, 'To confirm, type ', code(req.repo), ' exactly as written here; the name as GitHub shows it is not accepted.') : null,
      renameChanged ? h('p', { class: 'flash flash-warn' }, 'Unsaved new name (not approved): ', text(draft['new-name']), 'Save changes to load fresh destination evidence and review the updated name and URLs.') : null,
      rename && req.status === 'failed' && req.operation.steps?.length ? h('p', { class: 'flash flash-warn', text: 'The rename may already have applied. Inspect both names on GitHub; this request cannot replay the mutation.' }) : null,
      renameTable,
      lifecycle ? kv([
        repo.description ? ['Description', revealHidden(String(repo.description))] : null,
        repo.visibility || typeof repo.private === 'boolean' ? ['Visibility', String(repo.visibility ?? (repo.private ? 'private' : 'public'))] : null,
        repo.default_branch ? ['Default branch', code(repo.default_branch)] : null,
      ]) : null,
      req.type === 'repo.deploy-key.add' ? kv([['Fingerprint', keyFingerprint(h, draft.key)], ['Access', writeKey ? 'Read and write' : 'Read-only']]) : null,
      resource && !selected ? h('p', { class: 'flash flash-warn', text: 'Save changes to load the selected resource before approving.' }) : null,
      resource && selected ? kv([
        resource.title !== undefined ? ['Title', revealHidden(String(resource.title))] : null,
        resource.fingerprint ? ['Fingerprint', code(resource.fingerprint)] : null,
        resource.read_only !== undefined ? ['Access', resource.read_only ? 'Read-only' : 'Read and write'] : null,
        resource.key_prefix !== undefined ? ['Reference prefix', code(resource.key_prefix)] : null,
        resource.url_template !== undefined ? ['URL template', code(resource.url_template)] : null,
      ]) : null,
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }), h('div', { class: 'mt-2 f6' }, ...technical))));
}
