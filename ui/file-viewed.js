import { nameDisplay } from './names.js';
import { registerScreen, isResolved } from './screen.js';
import { reviewDiff } from './review-render.js';

// The viewing mark belongs to the pinned account: the identity line names it, the panel does not.
registerScreen(['pr.file-viewed', 'pr.file-unviewed'], {
  identity: (req) => {
    const viewer = req?.operation?.snapshot?.fileViewed?.viewer;
    return viewer?.login ? { actor: viewer } : {};
  },
  fields: { path: { label: 'File' }, commit: { label: 'Head commit when reviewed' } },
});
// Passive review evidence only. Opening the patch never marks a file viewed.
export function fileViewedPanel(req, { h, revealHidden = value => value, link: _link }, draft = req?.operation?.draft) {
  if (!['pr.file-viewed', 'pr.file-unviewed'].includes(req?.type)) return null;
  const op = req.operation, saved = op?.snapshot?.fileViewed, pr = op?.snapshot?.pr, file = saved?.file;
  if (saved?.version !== 1 || !pr || !file || !saved.viewer || !saved.repository) return null;
  const visible = value => revealHidden(String(value ?? 'unavailable')), code = value => h('code', { class: 'gg-mono wb-break-word' }, visible(value));
  // Comment target paths: isolated in <bdi>, with the right-to-left and decomposed (NFD) notes
  // shown for push paths, so a look-alike name cannot pass for another file.
  const { isolated, notes } = nameDisplay(h);
  const pathCode = (value) => [h('code', { class: 'gg-mono wb-break-word' }, isolated(String(value ?? 'unavailable'))), ...notes(value, { path: true })];
  const pre = (value, label) => h('pre', { class: 'gg-pre gg-value-preview', tabindex: '0', role: 'region', 'aria-label': label }, visible(value));
  const states = { VIEWED: 'Viewed', UNVIEWED: 'Not viewed', DISMISSED: 'Changed since viewed' };
  const bounded = typeof file.patch === 'string' && new TextEncoder().encode(file.patch).length <= 1024 * 1024 && Array.isArray(file.rows) && file.rows.length <= 20000 &&
    Array.isArray(saved.files) && saved.files.length < 3000 && new TextEncoder().encode(JSON.stringify(op.snapshot)).length <= 4 * 1024 * 1024 && Object.hasOwn(states, saved.before) && ['VIEWED', 'UNVIEWED'].includes(saved.after);
  if (!bounded) return h('section', { class: 'Box mb-3', 'aria-label': 'Changed file viewing state' }, h('p', { class: 'flash flash-warn', text: 'Complete file viewing evidence is missing or exceeds display bounds. Refresh and inspect the complete file before approving.' }));
  const dirty = !draft || draft.commit !== saved.commit || draft.path !== saved.path || Object.keys(draft).some(key => !['commit', 'path'].includes(key));
  const expected = { repository: req.repo?.toLowerCase(), repositoryId: saved.repository.id, repositoryNodeId: saved.repository.node_id, prId: pr.id, prNodeId: pr.node_id,
    prNumber: pr.number, url: pr.html_url, viewerId: saved.viewer.id, viewerNodeId: saved.viewer.node_id, path: saved.path, commit: saved.commit };
  const retained = req.fileViewedOutcome?.observedTarget, retainedMatches = retained && Object.entries(expected).every(([key, value]) => value !== undefined && retained[key] === value);
  const canonical = typeof req.repo === 'string' && req.repo.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) &&
    /^[1-9]\d{0,9}$/.test(op.target) && Number(op.target) <= 2147483647 && pr.number === Number(op.target) && pr.html_url === `https://github.com/${req.repo.toLowerCase()}/pull/${op.target}`;
  const navigation = canonical ? h('a', { href: `${pr.html_url}/files`, target: '_blank', rel: 'noopener noreferrer', text: 'Inspect pull request files on GitHub' }) : null;
  const identity = JSON.stringify(['file-viewed-patch', req.repo, pr.id, pr.node_id, saved.commit, file.filename, file.previous_filename, file.sha, file.patchFingerprint]);
  const viewing = saved.after === 'VIEWED';
  return h('section', { class: 'Box mb-3 gg-file-viewed', 'aria-label': 'Changed file viewing state' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, pathCode(file.filename)), h('span', { class: 'Label ml-2' }, visible(file.status))),
    h('div', { class: 'Box-body' },
      req.fileViewedOutcome?.outcome === 'uncertain' ? h('p', { class: 'flash flash-warn' }, 'Viewing state is uncertain. This request cannot be retried. ', retainedMatches && canonical ? navigation : 'Inspect the originally reviewed PR before preparing a new request.') : null,
      h('p', { class: 'mb-2' }, viewing ? 'Marks this file as viewed, like ticking “Viewed” on the Files changed tab. ' : 'Clears the viewed mark on this file, so it shows as not viewed on the Files changed tab. ',
        'It posts nothing and does not review the pull request.'),
      h('p', { class: 'f6 color-fg-muted' }, 'Pull request: ', visible(pr.title)),
      file.previous_filename ? h('p', { class: 'f6' }, 'Renamed from: ', pathCode(file.previous_filename)) : null,
      saved.before === 'DISMISSED' ? h('p', { class: 'flash flash-warn', text: 'GitHub reports new changes since this account last viewed the file. The complete current patch is shown below.' }) : null,
      dirty ? h('p', { class: 'flash flash-warn', text: 'File selection has unsaved changes. Save to load fresh file evidence at the original commit. Changing the commit requires a new request.' }) : null,
      h('h3', { class: 'f6', text: 'Changes in this file' }),
      reviewDiff(h, file.rows, { label: 'Changes in this file' }),
      !req.fileViewedOutcome?.outcome ? navigation : null,
      h('details', { class: 'f6 color-fg-muted mt-2', 'data-review-disclosure': identity }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'mb-1' }, 'Before: ', visible(states[saved.before]), dirty ? null : [(isResolved(req) ? ' · Requested: ' : ' · After approval: '), visible(states[saved.after])]),
        h('p', { class: 'mb-1' }, 'Head commit when reviewed: ', code(saved.commit), ' · base: ', code(pr.base?.sha)),
        h('p', { class: 'mb-1', text: `All ${saved.files.length} changed file${saved.files.length === 1 ? '' : 's'} matched between GitHub's two APIs. The viewing marks of the other files stay as they are.` }),
        h('p', { class: 'mb-1', text: 'Right before the change, gh-gate checks that the pull request head is still the reviewed one, then confirms the result twice. GitHub cannot make the change conditional on the head, so a push in between can leave the outcome uncertain. New commits to the file can clear the mark again.' }),
        pre(file.patch, 'Complete changed file patch'),
        pre(JSON.stringify({ repository: saved.repository, pr, viewer: saved.viewer, commit: saved.commit, path: saved.path, before: saved.before, after: saved.after,
          file: Object.fromEntries(Object.entries(file).filter(([key]) => !['patch', 'rows'].includes(key))), files: saved.files, filesFingerprint: saved.filesFingerprint }, null, 2), 'Verified file viewing evidence'))));
}
