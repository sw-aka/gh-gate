// Passive text-only evidence. Save, dispatch and approval belong to the parent app.
export function releaseAssetEditPanel(req, { h, revealHidden = value => value }, draft = req?.operation?.draft) {
  if (req?.type !== 'release.edit-asset') return null;
  const saved = req.operation?.snapshot?.releaseAssetEdit;
  if (!saved || !saved.asset || !saved.release || !saved.repository) return null;
  const asset = saved.asset;
  const visible = value => revealHidden(String(value ?? '(none)'));
  const code = value => h('code', { class: 'gg-mono' }, visible(value));
  const changed = draft?.name !== asset.name;
  const proposedName = draft?.['new-name'] ?? asset.name;
  const proposedLabel = draft && Object.hasOwn(draft, 'label') ? draft.label : asset.label;
  const renamed = proposedName !== asset.name, relabeled = proposedLabel !== asset.label;
  const size = bytes => typeof bytes !== 'number' ? '' : bytes < 1000 ? `${bytes} bytes` : bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
  const fact = (label, ...values) => h('p', { class: 'f6 mb-1' }, `${label}: `, ...values.flatMap((v, i) => i ? [' · ', v] : [v]));
  const unsaved = !changed && JSON.stringify(draft ?? {}) !== JSON.stringify(req.operation.draft ?? {});
  const statement = changed ? ['The selected asset changed to ', code(draft?.name), '. Save to load that asset and review its new name and label.']
    : renamed || relabeled
    ? [renamed ? ['Renames release asset ', code(asset.name), ' to ', code(proposedName)] : ['Updates release asset ', code(asset.name)],
      relabeled ? [renamed ? ' and sets' : ': sets', ' its display label to ', code(proposedLabel)] : null, '. The file itself is not changed.']
    : ['Keeps the name and display label of release asset ', code(asset.name), '. The file itself is not changed.'];
  return h('section', { class: 'Box mb-3 gg-release-asset-edit', 'aria-label': 'Release asset metadata context' },
    h('div', { class: 'Box-body' },
      h('p', { class: 'mb-2' }, ...statement),
      unsaved ? h('p', { class: 'f6 color-fg-attention', text: 'The proposed name or label has unsaved changes. Save and review before approval.' }) : null,
      renamed && !changed ? h('p', { class: 'flash flash-warn', text: 'Renaming changes its download URL; links that use the old filename stop working.' }) : null,
      req.releaseAssetEditOutcome?.outcome === 'uncertain' ? h('p', { class: 'flash flash-warn', text: 'This change was not confirmed. The asset ID identifies the existing asset; it does not prove the rename or label change succeeded. Check the release before preparing any new request.' }) : null,
      changed ? h('p', { class: 'flash flash-warn', text: 'The existing asset selector has changed. Save to load the selected asset before approving. The asset below is still the previous selection.' }) : null,
      h('p', { class: 'f6 color-fg-muted mb-0' }, 'Release ', code(saved.release.tag_name), ' · ', code(asset.name), asset.label ? [' (', visible(asset.label), ')'] : null, ` · ${size(asset.size)} · `, visible(asset.content_type)),
      h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
        fact('Repository', code(saved.repository.full_name)), fact('Repository ID', code(saved.repository.id)), fact('Repository node ID', code(saved.repository.node_id)),
        fact('Release ID', code(saved.release.id)), fact('Release node ID', code(saved.release.node_id)),
        h('p', { class: 'f6 mb-1' }, 'Pinned asset ID: ', code(asset.id), ' · Node ID: ', code(asset.node_id)),
        fact('Canonical asset API URL', code(asset.url)),
        fact('Current download URL', code(asset.browser_download_url)),
        h('p', { class: 'f6 mb-1' }, 'Size in bytes: ', code(asset.size), ' · Content type: ', code(asset.content_type)),
        fact('Digest', code(asset.digest ?? 'Not supplied by GitHub; no binary hash proof is available')),
        h('p', { class: 'f6 color-fg-muted', text: 'Approval sends one PATCH for this asset ID; the bytes are not uploaded or replaced. Confirmation requires the same asset ID and binary metadata. The daemon checks the complete asset list, name collisions and immutable-release state again before sending. Download counts are excluded because readers can change them.' }))));
}
