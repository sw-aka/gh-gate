import { nameDisplay } from './names.js';
import { registerScreen } from './screen.js';
import { hunkRows, lineWords, reviewBody, reviewDiff, sideWords } from './review-render.js';

// The target line options in words: "New code" and "Old code", not RIGHT and LEFT. Changing them only
// takes effect after Save changes, which reloads the highlighted lines.
const INLINE_TARGET_HINT = 'Changing the file, lines or sides needs Save changes; the highlighted lines then reload.';
const INLINE_SIDES = { LEFT: 'Old code', RIGHT: 'New code' };
registerScreen('pr.review-comment', {
  fields: {
    path: { label: 'File', hint: INLINE_TARGET_HINT }, line: { label: 'Last line' },
    side: { label: 'Code side of the last line', choices: INLINE_SIDES },
    'start-line': { label: 'First line', hint: 'Leave unticked for a single line.' }, 'start-side': { label: 'Code side of the first line', choices: INLINE_SIDES },
    commit: { label: 'Head commit the comment is written on' },
  },
});
registerScreen(['pr.review-reply', 'pr.review-comment-edit', 'pr.review-comment-delete'], {
  fields: { comment: { label: 'Comment ID', hint: 'Changing it needs Save changes; the comment shown then reloads.' }, commit: { label: 'Head commit when reviewed' } },
});

/** "Changes after approval" rows of the inline comment requests (the edit's text has its own diff; the delete row is in app.js). */
export function inlineReviewChanges(req, draft) {
  const inline = req?.operation?.snapshot?.inline;
  if (!inline) return [];
  const where = inline.comment?.subject_type === 'file' ? 'file' : lineWords({ line: inline.line, side: inline.side, startLine: inline.start_line, startSide: inline.start_side })?.toLowerCase();
  if (inline.kind === 'new') return [[`Review comment on ${inline.path}${where ? `, ${where}` : ''}`, undefined, draft?.body]];
  if (inline.kind === 'reply') return [[`Reply in the thread on ${inline.path}`, undefined, draft?.body]];
  return [];
}

// Inline review context is deliberately read-only. The shared operation editor owns drafts;
// only saving a retargeted draft can replace this daemon-validated code selection.
export function inlineReviewPanel(req, { h, revealHidden, link }) {
  const inline = req.operation?.snapshot.inline;
  if (!inline) return null;
  const startSide = inline.start_side ?? inline.side;
  const location = lineWords({ line: inline.line, side: inline.side, startLine: inline.start_line, startSide }) ?? 'Line unknown';
  const short = (sha) => h('code', { class: 'gg-sha', title: String(sha ?? ''), text: String(sha ?? '').slice(0, 7) });
  const { isolated, name, notes } = nameDisplay(h);
  // A file path: isolated so its direction cannot leak, with the right-to-left and decomposed notes.
  const pathCode = (text) => [h('code', { class: 'gg-mono' }, isolated(text)), ...notes(text, { path: true })];
  const comment = inline.comment;
  const fileLevel = comment?.subject_type === 'file';
  const header = h('div', { class: 'Box-header' },
    h('h2', { class: 'Box-title' }, pathCode(inline.path)),
    h('p', { class: 'f6 color-fg-muted mt-2 mb-0', text: fileLevel ? 'Comment on the whole file' : `${location}${comment ? ' in original review' : ''}` }));
  const notice = 'People with access to the pull request can read it, and GitHub may notify them.';
  // The delete's consequence is the red notice under the title; it is not said again here.
  const effect = inline.kind === 'new' ? `Posts a public review comment on these lines. ${notice}`
    : inline.kind === 'reply' ? `Posts a public reply in this review thread. ${notice}`
      : inline.kind === 'delete' ? null
        : 'Replaces the text of this review comment. The new text is public on the pull request.';
  const children = [
    effect ? h('p', { class: 'mb-2' }, effect) : null,
    req.operation.snapshot.pr?.title ? h('p', { class: 'f6 color-fg-muted mb-2' }, 'Pull request: ', name(req.operation.snapshot.pr.title, { free: true })) : null,
    inline.file?.previous_filename ? h('p', { class: 'f6 color-fg-muted mb-2' }, 'Renamed from ', pathCode(inline.file.previous_filename)) : null,
  ];
  const technical = [h('p', { class: 'f6 mb-1' }, 'Head commit when reviewed: ', short(inline.commit))];
  if (inline.kind === 'new') {
    children.push(reviewDiff(h, inline.rows ?? [], { label: `Code the comment goes on in ${inline.path}`, side: inline.side }));
  } else if (comment) {
    technical.push(h('p', { class: 'f6 mb-1' }, `Comment ${comment.id} was written on commit `, short(comment.original_commit_id ?? comment.commit_id)));
    const thread = inline.thread ?? [comment];
    if (thread.length > 1) technical.push(h('p', { class: 'f6 mb-1', text: `Comments in the thread: ${thread.map((entry) => entry.id).join(', ')}` }));
    if (inline.outdated) children.push(h('p', { class: 'flash flash-warn', text: 'Outdated thread: the code below is what was reviewed then, not the current file.' }));
    else if (inline.current_line != null && inline.current_line !== inline.line) children.push(h('p', { class: 'f6 color-fg-muted', text: `In the current diff this is line ${inline.current_line}. The code below is what was reviewed.` }));
    children.push(fileLevel ? h('p', { class: 'f6 color-fg-muted', text: 'The comment is on the whole file; no lines are marked.' })
      : reviewDiff(h, hunkRows(comment.diff_hunk, { line: comment.original_line ?? inline.line, side: comment.side ?? inline.side, startLine: comment.original_start_line ?? inline.start_line, startSide: comment.start_side ?? inline.start_side }),
        { label: `Code the comment is on in ${inline.path}`, side: comment.side ?? inline.side }));
    const mark = { reply: ['Replying to', ''], delete: ['Will be deleted', ' Label--danger'], edit: ['Will be edited', ' Label--attention'] }[inline.kind] ?? ['Will be edited', ' Label--attention'];
    children.push(h('div', { class: 'gg-inline-thread mt-3', 'aria-label': 'Reviewed comment thread' },
      thread.map((entry) => h('article', { class: `Box mb-2${entry.id === comment.id ? ' border-color-accent-emphasis' : ''}`, 'aria-label': `Review comment ${entry.id}` },
        h('div', { class: 'Box-header f6' }, h('strong', null, name(entry.author, { free: true })), entry.id === comment.id ? h('span', { class: `Label ml-2${mark[1]}`, text: mark[0] }) : null),
        h('div', { class: 'Box-body' }, reviewBody(h, entry.body, { repo: req.repo, label: `Text of review comment ${entry.id}` }),
          entry.html_url ? h('p', { class: 'f6 mt-2 mb-0' }, link(entry.html_url, 'View comment on GitHub')) : null)))));
  }
  if (inline.side && !fileLevel) technical.push(h('p', { class: 'f6 mb-1', text: `GitHub side: ${inline.side} (${sideWords(inline.side)})` }));
  children.push(h('details', { class: 'f6 color-fg-muted mt-2' }, h('summary', { text: 'Technical details' }), technical));
  return h('section', { class: 'Box mb-3 gg-inline-review', 'aria-label': 'Inline review context' }, header, h('div', { class: 'Box-body' }, children));
}
