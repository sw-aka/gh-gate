// Passive saved evidence only. Save/Refresh, approval and dispatch belong to the app.
const safeName = name => typeof name === 'string' && /^[A-Za-z0-9_./-]{1,255}$/.test(name) && !name.startsWith('-') && !name.includes('..')
  && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
const opaque = value => typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value);
/** Saved proof only. Dirty destination selectors have a separate Save guard. */
export function branchRenameNeedsRefresh(req) {
  if (req?.type !== 'branch.rename') return false;
  const saved = req.operation?.snapshot?.branchRename, repository = saved?.repository, source = saved?.source;
  const proof = saved?.network, ref = proof?.ref, association = proof?.associatedPullRequests;
  return !(repository?.fork === false && Number.isSafeInteger(repository.id) && repository.id > 0 && opaque(repository.node_id)
    && typeof repository.full_name === 'string' && typeof req.repo === 'string' && repository.full_name.toLowerCase() === req.repo.toLowerCase()
    && safeName(source?.name) && /^[0-9a-f]{40}$/.test(source?.sha ?? '') && opaque(source?.commitNodeId) && opaque(source?.ref?.node_id)
    && source.ref.ref === `refs/heads/${source.name}` && proof?.isFork === false && proof.forkCount === 0 && proof.parent === null
    && opaque(ref?.id) && ref.id === source.ref.node_id && ref.name === source.name && ref.prefix === 'refs/heads/' && ref.oid === source.sha && ref.commitNodeId === source.commitNodeId
    && ref.repository?.id === repository.id && ref.repository?.node_id === repository.node_id && ref.repository?.full_name === repository.full_name
    && association?.totalCount === 0 && Array.isArray(association.nodes) && association.nodes.length === 0 && association.pageInfo?.hasNextPage === false && association.pageInfo?.endCursor === null);
}
export function branchRenamePanel(req, { h, revealHidden = value => value, link }, draft = req?.operation?.draft) {
  if (req?.type !== 'branch.rename') return null;
  const saved = req.operation?.snapshot?.branchRename;
  if (!saved?.source || !saved.destination || !saved.repository || !Array.isArray(saved.openPulls)) return null;
  const visible = value => revealHidden(String(value ?? '(unavailable)'));
  const code = value => h('code', { class: 'gg-mono wb-break-word' }, visible(value));
  const changed = draft?.['new-name'] !== saved.destination.name;
  const eligible = !branchRenameNeedsRefresh(req);
  const disclosureIdentity = JSON.stringify(['branch-rename', saved.repository.id, saved.repository.node_id,
    saved.source.ref?.node_id, saved.source.name, saved.source.sha, saved.destination.name]);
  const branchLink = (name, label) => {
    // Derive navigation from bounded selectors. Response URLs never become arbitrary links.
    if (typeof req.repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) || !safeName(name)) return null;
    const url = `https://github.com/${req.repo.toLowerCase()}/tree/${name}`;
    return typeof link === 'function' ? link(url, label) : h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: label });
  };
  return h('section', { class: 'Box mb-3 min-width-0 gg-branch-rename', 'aria-label': 'Remote branch rename context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Branch rename' })),
    h('div', { class: 'Box-body min-width-0' },
      h('p', null, 'Renames the branch ', code(saved.source.name), ' to ', code(saved.destination.name), ' on GitHub.'),
      req.branchRenameOutcome?.outcome === 'uncertain' ? h('p', { class: 'flash flash-warn', text: 'The rename attempt was not confirmed. It may already have applied. Inspect both remote names before preparing a new request; this request will not be retried.' }) : null,
      changed ? h('p', { class: 'flash flash-warn' }, 'The new name has unsaved changes. Save to check the new name; the plan below still uses the previous name. ',
        'Unsaved destination (not approved): ', code(draft?.['new-name'])) : null,
      eligible
        ? h('p', { class: 'f6', text: 'No forks, and no open pull requests use either name.' })
        : h('p', { class: 'flash flash-warn', text: 'Fork-network proof is missing. Explicitly Refresh and review fresh network and head-ref evidence before approval. An empty local PR list does not exclude outgoing PRs to another repository.' }),
      (() => { const links = [branchLink(saved.source.name, 'Inspect source branch on GitHub'), branchLink(saved.destination.name, 'Inspect destination branch on GitHub')].filter(Boolean);
        return links.length ? h('p', { class: 'f6' }, ...links.flatMap((item, i) => i ? [' · ', item] : [item])) : null; })(),
      h('details', { class: 'mt-3', 'aria-label': 'Verified branch identity evidence', 'data-review-disclosure': `${disclosureIdentity}:context` }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('div', { class: 'mt-2' },
          h('p', { class: 'f6' }, 'Current remote name: ', code(saved.source.name), ' · Saved new remote name: ', code(saved.destination.name)),
          h('p', { class: 'f6' }, 'Pinned commit: ', code(saved.source.sha)),
          h('p', { class: 'f6' }, 'Repository: ', code(saved.repository.full_name), ' · ID: ', code(saved.repository.id), ' · Node ID: ', code(saved.repository.node_id)),
          h('p', { class: 'f6' }, 'Saved source ref: ', code(saved.source.ref?.ref), ' · Source node ID: ', code(saved.source.ref?.node_id)),
          h('p', { class: 'f6' }, 'Default branch: ', code(saved.repository.default_branch)),
          h('p', { class: 'f6', text: 'The old exact Git ref must be absent and the new name must retain the pinned commit before completion is confirmed. The new ref may have a different node ID.' }),
          eligible ? h('p', { class: 'f6', text: 'The source is not the default branch and is unprotected. Eligible fork-network scope: nonfork repository; GitHub reports zero forks in the whole network. The exact head-ref open-PR association is also explicitly empty. Fork networks are unsupported even if the token cannot see an outgoing PR.' }) : null,
          h('p', { class: 'f6', text: `Both destination branch and exact ref were absent. The complete scan checked ${saved.openPulls.length} open pull requests; none uses either name as its head in this repository or its base.` }),
          h('p', { class: 'f6', text: 'Local branch names, local upstream/tracking configuration, scripts and cached old URLs are not changed.' }),
          h('p', { class: 'f6' }, 'Saved source URL: ', code(saved.source.html_url)),
          h('p', { class: 'f6' }, 'Proposed destination URL: ', code(saved.destination.html_url)),
          h('details', { 'data-review-disclosure': `${disclosureIdentity}:open-pulls` }, h('summary', { class: 'f6', text: `Complete open-PR ref context (${saved.openPulls.length})` }),
            h('pre', { class: 'gg-pre wb-break-word', 'aria-label': 'Complete saved open pull request ref identities' }, visible(JSON.stringify(saved.openPulls, null, 2))))))));
}
