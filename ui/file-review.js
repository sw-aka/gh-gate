import { nameDisplay } from './names.js';
import { registerScreen } from './screen.js';
import { reviewDiff } from './review-render.js';

// The comment is posted by the pinned viewer: the shared identity line names it, the panel does not.
registerScreen('pr.review-file-comment', {
  identity: (req) => {
    const viewer = req?.operation?.snapshot?.fileReview?.viewer;
    return req?.operation?.snapshot?.actor || !viewer?.login ? {} : { actor: viewer };
  },
  fields: { body: { label: 'Comment' }, path: { label: 'File' }, commit: { label: 'Head commit when reviewed' } },
});

/** "Changes after approval" rows of the whole-file comment: the comment, said once. */
export function fileReviewChanges(req, draft) {
  const saved = req?.operation?.snapshot?.fileReview;
  if (req?.type !== 'pr.review-file-comment' || !saved) return [];
  const selected = draft?.path === saved.path && draft?.commit === saved.commit;
  return [[`Public comment on the whole file ${saved.path}`, undefined, selected ? draft.body : 'Save changes to load the selected file']];
}
// Passive text-only evidence. The parent owns the editor, Save and approval.
export function fileReviewPanel(req, { h, revealHidden = s => s }, draft = req?.operation?.draft) {
  if (req?.type !== 'pr.review-file-comment') return null;
  const op = req.operation, saved = op?.snapshot?.fileReview, pr = op?.snapshot?.pr, file = saved?.file;
  if (!saved || !pr || !file) return null;
  const bytes = value => new TextEncoder().encode(value).length;
  const invalid = typeof file.patch !== 'string' || bytes(file.patch) > 1024 * 1024 || !Array.isArray(file.rows) || file.rows.length > 20000 ||
    typeof draft?.body !== 'string' || bytes(draft.body) > 65536 || bytes(JSON.stringify(op.snapshot)) > 4 * 1024 * 1024;
  const visible = value => revealHidden(String(value ?? 'unavailable'));
  const code = value => h('code', { class: 'gg-mono' }, visible(value));
  // Comment target paths: isolated in <bdi>, with the right-to-left and decomposed (NFD) notes
  // shown for push paths, so a look-alike name cannot pass for another file.
  const { isolated, notes } = nameDisplay(h);
  const pathCode = (value) => [h('code', { class: 'gg-mono' }, isolated(String(value ?? 'unavailable'))), ...notes(value, { path: true })];
  const pre = (value, label) => h('pre', { class: 'gg-pre', 'aria-label': label }, visible(value));
  if (invalid) return h('section', { class: 'Box mb-3 gg-file-review', 'aria-label': 'Public whole-file review context' },
    h('p', { class: 'flash flash-warn', text: 'Complete file evidence is missing or exceeds display bounds. Refresh GitHub state and review the complete file before approving.' }));
  const changed = draft.commit !== saved.commit || draft.path !== saved.path;
  const dirtyBody = draft.body !== op.draft?.body;
  const disclosureIdentity = JSON.stringify(['file-review-patch', req.repo, pr.id, pr.node_id, saved.commit,
    file.filename, file.previous_filename ?? null, file.sha, file.status, file.patchFingerprint]);
  const raw = { repository: pr.base?.repo, pr: { id: pr.id, node_id: pr.node_id, number: pr.number, url: pr.url, html_url: pr.html_url, state: pr.state, merged: pr.merged, draft: pr.draft, head: pr.head, base: { sha: pr.base?.sha, ref: pr.base?.ref }, changed_files: pr.changed_files },
    viewer: saved.viewer, commit: saved.commit, path: saved.path,
    file: Object.fromEntries(Object.entries(file).filter(([key]) => !['patch', 'rows'].includes(key))), filesFingerprint: saved.filesFingerprint, pendingReviewAbsent: saved.pendingReviewAbsent };
  // Navigation uses bounded selectors, never a response URL or Markdown body.
  const link = typeof req.repo === 'string' && req.repo.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) && /^[1-9]\d{0,9}$/.test(op.target)
    ? h('a', { href: `https://github.com/${req.repo.toLowerCase()}/pull/${op.target}/files`, target: '_blank', rel: 'noopener noreferrer', text: 'View pull request files on GitHub' }) : null;
  return h('section', { class: 'Box mb-3 gg-file-review', 'aria-label': 'Public whole-file review context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, pathCode(file.filename)), h('span', { class: 'Label ml-2' }, visible(file.status))),
    h('div', { class: 'Box-body' },
      h('p', { class: 'mb-2', 'aria-label': 'Public file comment effect', text: 'Posts one public comment on this whole file. People with access to the pull request can read it, and GitHub may notify them.' }),
      changed ? h('p', { class: 'flash flash-warn', text: 'The file or commit differs from the saved evidence below. Save the file change to load fresh context at the original commit. A changed commit requires a new request.' }) : null,
      dirtyBody ? h('p', { class: 'f6', text: 'The comment has unsaved changes. Save them before approving.' }) : null,
      h('p', { class: 'f6 color-fg-muted' }, 'Pull request: ', visible(pr.title)),
      file.previous_filename ? h('p', { class: 'f6' }, 'Renamed from: ', pathCode(file.previous_filename)) : null,
      // The comment itself is in the changes table and its editor; it is not repeated here.
      h('h3', { class: 'f6', text: 'Changes in this file' }),
      reviewDiff(h, file.rows, { label: 'Changes in the commented file' }),
      link,
      h('details', { class: 'f6 color-fg-muted mt-2', 'data-review-disclosure': disclosureIdentity }, h('summary', { text: 'Technical details' }),
        h('p', { class: 'mb-1' }, 'Acting account ID: ', code(saved.viewer?.id), ' · ', code(saved.viewer?.node_id)),
        h('p', { class: 'mb-1' }, 'Head commit when reviewed: ', code(saved.commit), ' · base: ', code(pr.base?.sha)),
        h('p', { class: 'mb-1' }, 'File blob SHA: ', code(file.sha)),
        h('p', { class: 'mb-1' }, 'Saved patch SHA-256: ', code(file.patchFingerprint)),
        h('p', { class: 'mb-1', text: 'Before posting, gh-gate checks that this account has no pending review; after posting, it checks that the comment is public.' }),
        pre(file.patch, 'Exact whole-file review patch (full plain text)'),
        pre(JSON.stringify(raw, null, 2), 'Exact whole-file review identities and file evidence'))));
}
