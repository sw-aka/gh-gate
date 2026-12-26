/** Human-only generated content and selection editor; no HTML from GitHub is trusted. */
export function releaseNotesPanel(req, draft, selection, { h, revealHidden, textComparison, onSelection, regenerate, disabled, dirty }) {
  const review = req.operation?.releaseNotes;
  if (!review) return null;
  const before = req.operation.snapshot;
  const pre = (value) => h('pre', { class: 'gg-pre' }, revealHidden(typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  const input = (key, label) => h('label', { class: 'd-block mb-2' }, label,
    h('input', { class: 'form-control width-full', 'aria-label': label, value: selection[key], disabled: disabled || dirty,
      oninput: event => { selection[key] = event.target.value; onSelection(); } }));
  const label = text => h('p', { class: 'f6 text-bold mb-1', text });
  return h('section', { class: 'Box p-3 mb-3', 'aria-label': 'Generated release notes review' },
    h('p', { class: 'mb-3' }, 'Creates release ', revealHidden(String(req.operation.target)), ' with the title and notes below. GitHub generated them from the changes since the previous release; approving uses this exact text and does not generate again.'),
    review.predecessor ? h('a', { href: `#/r/${review.predecessor}`, text: 'Previous review request' }) : null,
    review.successor ? h('a', { href: `#/r/${review.successor}`, text: 'Open replacement review' }) : null,
    review.generated ? h('div', null,
      review.generated.title === String(draft.title ?? '') ? h('p', { class: 'f6 color-fg-muted' }, 'Title: as generated, ', h('strong', null, revealHidden(review.generated.title)))
        : textComparison(review.generated.title, String(draft.title ?? ''), 'Title: generated → final'),
      textComparison(review.generated.body, String(draft.body ?? ''), 'Notes: generated → final')) : h('p', { class: 'flash flash-warn', text: 'Notes have not been generated yet, so this cannot be approved.' }),
    review.previousGenerated && review.generated ? h('div', null,
      textComparison(review.previousGenerated.title, review.generated.title, 'Title: previous → regenerated'),
      textComparison(review.previousGenerated.body, review.generated.body, 'Notes: previous → regenerated')) : null,
    // Regenerating is the exception: behind a disclosure, below the text it would replace.
    h('details', { class: 'mt-3', 'data-regenerate-notes': '', open: selection.repo !== req.repo || selection.tag !== req.operation.target || selection.target !== (req.operation.draft.target ?? '') || selection.start !== (req.operation.draft['notes-start-tag'] ?? '') },
      h('summary', { class: 'f6', text: 'Regenerate notes or change the release' }),
      h('div', { class: 'mt-2' },
        input('repo', 'Release repository'), input('tag', 'Release tag'), input('target', 'Generation target branch or SHA (blank: default)'), input('start', 'Previous tag (blank: GitHub automatic range)'),
        h('p', { class: 'f6', text: dirty ? 'Save your edits to the title and notes before changing these.' : 'After changing these, regenerate to get new notes. Your edits to the title and notes are kept unless you clear them.' }),
        h('button', { type: 'button', class: 'btn', disabled: disabled || dirty, onclick: () => regenerate(false), text: 'Regenerate notes and review replacement' }),
        h('button', { type: 'button', class: 'btn ml-2', disabled: disabled || dirty, onclick: () => regenerate(true), text: 'Clear overrides and regenerate' }))),
    h('details', { class: 'mt-3' }, h('summary', { text: 'Technical details' }),
      h('p', { class: 'f6', text: before.tag ? 'Existing tag: creation requires the reviewed tag identity.' : 'Possible additional effect: create the release tag at the pinned target commit when creating or publishing this release.' }),
      h('p', { class: 'f6', text: 'Generation is a separate GitHub call that stores nothing; approval never generates again. Regenerating creates a linked replacement request and checks identities and policy again.' }),
      textComparison(JSON.stringify(review.original, null, 2), JSON.stringify(review.intent, null, 2), 'Original → saved generation intent'),
      label('Original caller intent'), pre(review.original),
      label('Saved generation intent'), pre(review.intent),
      label('Saved final release intent'), pre({ repo: req.repo, tag: req.operation.target, fields: req.operation.draft }),
      label('Repository, acting account, tag and resolved source/range pins'), pre({ repository: before.repository, actor: before.actor, tag: before.tag, source: before.target_ref, targetSHA: before.target_sha, range: before.notesRange }),
      label('Manual overrides kept during regeneration'), pre(review.overrides),
      review.generated ? [label('Generated title and notes'), pre(review.generated)] : null));
}
