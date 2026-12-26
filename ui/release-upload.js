/** Dedicated human upload editor. Byte changes are never sent until Save and reprepare. */
export function uploadEditorState(req) {
  return { repo: req.repo, tag: req.operation.target, clobber: req.operation.draft.clobber === true,
    assets: (req.operation.assets ?? []).map((a, index) => ({ index, name: a.name, label: a.label ?? '', selected: true })) };
}
export function uploadEditorDirty(req, state) { return JSON.stringify(state) !== JSON.stringify(uploadEditorState(req)); }
export function uploadEditorBody(req, state) {
  if (state.assets.some(a => a.selected && (a.loading || a.error))) throw new Error('Finish replacing bytes before saving');
  return { revision: req.operation.revision, repo: state.repo, tag: state.tag, draft: { clobber: state.clobber }, assets: state.assets.filter(a => a.selected).map(({ index, name, label, data }) => ({ index, name, label, ...(data !== undefined ? { data } : {}) })) };
}
export function releaseUploadPanel(req, state, { h, revealHidden, textComparison, changed, disabled, download, isCurrent }) {
  if (req.type !== 'release.upload') return null;
  const op = req.operation, review = op.releaseUpload;
  const pre = value => h('pre', { class: 'gg-pre' }, revealHidden(typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  const field = (object, key, label) => h('label', { class: 'd-block mb-2' }, label,
    h('input', { class: 'form-control width-full', 'aria-label': label, value: object[key], disabled,
      oninput: e => { object[key] = e.target.value; changed(); } }));
  const items = review?.items ?? [], replaced = items.filter(item => item?.old).length, count = op.assets?.length ?? 0;
  const technical = [];
  const summary = [`Uploads ${count} ${count === 1 ? 'file' : 'files'} to release `, revealHidden(String(op.target)), '.',
    replaced ? ` ${replaced === 1 ? '1 file replaces an existing asset' : `${replaced} files replace existing assets`} with the same name: the old file is deleted first and is lost if the upload fails. This cannot be undone.` : ''];
  return h('section', { class: 'Box p-3 mb-3', 'aria-label': 'Release upload review' },
    h('p', { class: 'mb-3' }, summary),
    review?.predecessor ? h('a', { href: `#/r/${review.predecessor}`, text: 'Previous upload review' }) : null,
    review?.successor ? h('a', { href: `#/r/${review.successor}`, text: 'Open replacement upload review' }) : null,
    h('details', { class: 'mb-2', 'data-change-target': '', open: state.repo !== req.repo || state.tag !== op.target },
      h('summary', { class: 'f6', text: 'Change target' }), h('div', { class: 'mt-2' }, field(state, 'repo', 'Release repository'), field(state, 'tag', 'Release tag'))),
    h('label', { class: 'd-block mb-3' }, h('input', { type: 'checkbox', checked: state.clobber, disabled, 'aria-label': 'Clobber existing assets', onchange: e => { state.clobber = e.target.checked; changed(); } }), ' Replace existing assets with the same name (deletes the old file first)'),
    ...state.assets.map((edit, i) => {
      const asset = op.assets[i], item = review?.items?.[i], old = item?.old;
      const status = h('p', { class: 'f6', text: edit.error ?? (edit.loading ? 'Reading replacement bytes…' : edit.data !== undefined ? 'New file chosen. Save to review it before approving.' : '') });
      technical.push(h('p', { class: 'f6 text-bold mb-1' }, revealHidden(asset.name)),
        old ? pre({ oldAssetId: old.id, oldName: old.name, oldLabel: old.label, size: old.size, digest: old.digest, updatedAt: old.updated_at, retainedSHA256: item.oldContent.available ? item.oldContent.asset.sha256 : null }) : null,
        pre({ destinationName: asset.name, label: asset.label ?? '', newSize: asset.size, newSHA256: asset.sha256 }));
      return h('section', { class: 'border rounded-2 p-3 mb-3', 'aria-label': `Upload file ${i + 1}` },
        h('h2', { class: 'f5' }, revealHidden(asset.name)),
        h('p', { class: 'f6 mb-2' }, item ? old ? ['Replaces the existing ', revealHidden(old.name), ': it is deleted, then this file is uploaded.'] : 'New asset; nothing is deleted.' : 'Not prepared yet. Save or refresh to check for assets with the same name.',
          ` ${asset.size} bytes${old ? `, current file ${old.size} bytes` : ''}.`),
        item?.oldContent?.available && item.oldContent.text !== undefined && item.text !== undefined
          ? textComparison(item.oldContent.text, item.text, `${asset.name}: current → new`)
          : h('div', null, old ? h('p', { class: 'f6', text: item?.oldContent?.available ? 'The current file is binary or too large to show. Download it to review.' : item?.oldContent?.reason ?? 'The current file is not available until preparation finishes.' }) : null,
            item?.text !== undefined ? h('details', null, h('summary', { text: old ? 'New file contents (current contents not available)' : 'File contents' }), pre(item.text)) : h('p', { class: 'f6', text: 'The new file is binary or too large to show. Download it to review.' })),
        h('button', { type: 'button', class: 'btn btn-sm mr-2', onclick: () => download(i, false), text: 'Download new file' }),
        item?.oldContent?.available ? h('button', { type: 'button', class: 'btn btn-sm', onclick: () => download(i, true), text: 'Download current file' }) : null,
        h('label', { class: 'd-block mt-3' }, h('input', { type: 'checkbox', checked: edit.selected, disabled, 'aria-label': `Include file ${i + 1}`, onchange: e => { edit.selected = e.target.checked; changed(); } }), ' Include this file'),
        field(edit, 'name', `Asset name ${i + 1}`), field(edit, 'label', `Display label ${i + 1}`),
        h('label', { class: 'd-block' }, 'Use a different file ', h('input', { type: 'file', disabled, 'aria-label': `Replace file ${i + 1}`, onchange: async e => {
          const file = e.target.files?.[0]; if (!file || !isCurrent()) return;
          const generation = (edit.readGeneration ?? 0) + 1; edit.readGeneration = generation;
          edit.loading = true; delete edit.error; changed(); status.textContent = 'Reading replacement bytes…';
          try {
            if (file.size > 32 * 1024 * 1024) throw new Error('Replacement file exceeds 32 MiB');
            const data = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('Could not read replacement file')); reader.readAsDataURL(file); });
            if (!isCurrent() || edit.readGeneration !== generation) return;
            edit.data = data; status.textContent = `${file.size} replacement bytes selected. Save and review the new hash before approval.`;
          } catch (error) { if (edit.readGeneration === generation) { edit.error = error.message; status.textContent = error.message; } }
          finally { if (edit.readGeneration === generation) { edit.loading = false; if (isCurrent()) changed(); } }
        } })), status);
    }),
    h('details', { class: 'mt-2' }, h('summary', { text: 'Technical details' }),
      h('p', { class: 'f6', text: 'Replacing deletes each pinned old asset before uploading its replacement. No atomic rollback and no automatic retry.' }),
      h('p', { class: 'f6', text: 'Limits: 1-10 files and 32 MiB of new files in total; 32 MiB of current files for review; text shown up to 256 KiB per file.' }),
      ...technical,
      h('p', { class: 'f6 text-bold mb-1', text: 'Repository, acting account and release' }), pre({ repository: op.snapshot.repository, actor: op.snapshot.actor, release: op.snapshot.release }),
      h('p', { class: 'f6 text-bold mb-1', text: 'Original upload intent' }), pre(review?.original ? { ...review.original, assets: review.original.assets.map(({ blobId, ...asset }) => asset) } : undefined)));
}
