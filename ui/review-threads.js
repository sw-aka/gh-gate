import { nameDisplay } from './names.js';
import { registerScreen } from './screen.js';
import { hunkRows, lineWords, reviewBody, reviewDiff } from './review-render.js';

registerScreen(['pr.thread-resolve', 'pr.thread-unresolve'], {
  fields: { thread: { label: 'Thread ID' }, commit: { label: 'Head commit when reviewed' } },
});
// Read-only review display. No network calls, event handlers, or approval controls.
export function reviewThreadPanel(req, { h, revealHidden }) {
  const saved = req.operation?.snapshot?.reviewThread;
  if (!saved || !['pr.thread-resolve', 'pr.thread-unresolve'].includes(req.type)) return null;
  const thread = saved.thread;
  if (!thread) return null;
  const visible = (value) => revealHidden(String(value ?? 'unknown'));
  // h flattens arrays; spreading dense hidden text can exceed JS argument limits.
  const code = (value) => h('code', { class: 'gg-mono' }, visible(value));
  // Comment target paths: isolated in <bdi>, with the right-to-left and decomposed (NFD) notes
  // shown for push paths, so a look-alike name cannot pass for another file.
  const { isolated, notes } = nameDisplay(h);
  const pathCode = (value) => [h('code', { class: 'gg-mono' }, isolated(String(value ?? 'unavailable'))), ...notes(value, { path: true })];
  const location = (start, end) => lineWords({ line: end, side: thread.diffSide, startLine: start, startSide: thread.startDiffSide ?? thread.diffSide }) ?? 'Line unknown';
  const safeLink = (raw, label, comment = false) => {
    // Even HTTPS links must identify this exact PR; do not promote hostile body links.
    if (typeof raw !== 'string' || typeof req.repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(req.repo) || !/^[1-9]\d*$/.test(req.operation.target)) return null;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password || url.search ||
          url.pathname.toLowerCase() !== `/${req.repo}/pull/${req.operation.target}`.toLowerCase() ||
          (comment ? !/^#discussion_r[1-9]\d*$/.test(url.hash) : Boolean(url.hash))) return null;
      return h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', text: label });
    } catch { return null; }
  };
  const resolve = saved.kind === 'resolve';
  // The header names the lines the diff below highlights: where the thread was written. Where the
  // current diff has them on other lines, a note says so (the words ui/inline-reviews.js uses).
  const fileThread = thread.subjectType === 'FILE';
  const written = lineWords({ line: thread.originalLine, side: thread.diffSide, startLine: thread.originalStartLine, startSide: thread.startDiffSide ?? thread.diffSide });
  // GitHub may leave out the original line. The diff then marks the last line of the reviewed code
  // (GitHub ends it at the commented line), which need not be the current line the header can name:
  // the header says its line is the current one, and the note above the code says what is marked.
  const unplaced = !fileThread && !written;
  const where = fileThread ? 'Thread on the whole file'
    : !written ? (thread.line != null ? `${location(thread.startLine, thread.line)} in the current diff` : location(thread.startLine, thread.line))
      : thread.line == null ? `${written} when reviewed; not in the current diff` : `${written} in original review`;
  const moved = !fileThread && written && thread.line != null && (thread.line !== thread.originalLine || (thread.startLine ?? null) !== (thread.originalStartLine ?? null));
  // "line 14", "lines 14 to 15"; the sides are named only for a range that starts in the old code and ends in the new.
  const crossSide = Boolean(thread.startDiffSide && thread.diffSide && thread.startDiffSide !== thread.diffSide);
  const nowWords = moved ? lineWords({ line: thread.line, startLine: thread.startLine, ...(crossSide ? { side: thread.diffSide, startSide: thread.startDiffSide } : {}) }) : null;
  const comments = thread.comments ?? [];
  const hunks = [];
  for (const entry of comments) if (!hunks.includes(entry.diffHunk || '')) hunks.push(entry.diffHunk || '');
  // The code the thread is on, in the standard table with the thread's original lines marked.
  const hunk = (value) => value ? reviewDiff(h, hunkRows(value, { line: thread.originalLine, side: thread.diffSide, startLine: thread.originalStartLine, startSide: thread.startDiffSide ?? thread.diffSide, fileLevel: thread.subjectType === 'FILE' }),
    { label: `Code the thread is on in ${thread.path}`, side: thread.diffSide,
      note: unplaced ? 'The highlighted line is where the thread was written: the last line of the code that was reviewed.' : 'Highlighted lines are where the thread is.' })
    : h('p', { class: 'f6 color-fg-muted', text: 'No code is shown for this comment.' });
  const children = [
    h('p', { class: 'mb-2', text: resolve ? 'Marks this review thread as resolved. GitHub collapses resolved threads on the pull request.'
      : 'Marks this review thread as unresolved, so it shows as open again on the pull request.' }),
    thread.resolvedBy ? h('p', { class: 'f6' }, 'Resolved by: ', visible(thread.resolvedBy)) : null,
    thread.isOutdated ? h('p', { class: 'flash flash-warn', text: 'Outdated thread: the code below is what was reviewed then, not the current file.' })
      : nowWords ? h('p', { class: 'f6 color-fg-muted', 'data-current-line': '', text: `In the current diff this is ${nowWords[0].toLowerCase()}${nowWords.slice(1)}. The code below is what was reviewed.` }) : null,
    // GitHub shows the code once above the thread; a later comment's different hunk is shown with it.
    hunks.length ? hunk(hunks[0]) : null,
    h('div', { class: 'gg-review-thread-comments', 'aria-label': 'Complete saved review thread' },
      comments.map((entry, index) => h('article', { class: 'Box mb-2', 'aria-label': `Review thread comment ${index + 1}` },
        h('div', { class: 'Box-header f6' }, h('strong', null, visible(entry.author ?? 'Deleted author')),
          entry.replyTo ? h('span', { class: 'Label ml-2', text: 'Reply' }) : h('span', { class: 'Label ml-2', text: 'First comment' })),
        h('div', { class: 'Box-body' },
          reviewBody(h, entry.body, { repo: req.repo, label: `Text of thread comment ${index + 1}` }),
          index > 0 && (entry.diffHunk || '') !== (comments[index - 1].diffHunk || '') ? hunk(entry.diffHunk) : null,
          safeLink(entry.url, 'View comment on GitHub', true))))),
    safeLink(req.operation.snapshot.pr?.html_url, 'View pull request on GitHub'),
    h('details', { class: 'f6 color-fg-muted mt-2' }, h('summary', { text: 'Technical details' }),
      h('p', { class: 'mb-1' }, 'Thread ID: ', code(thread.id)),
      h('p', { class: 'mb-1' }, 'Head commit when reviewed: ', code(saved.commit)),
      thread.subjectType === 'FILE' ? null : h('p', { class: 'mb-1' }, `Where it was written: ${location(thread.originalStartLine, thread.originalLine)}.`),
      thread.startDiffSide && thread.startDiffSide !== thread.diffSide ? h('p', { class: 'mb-1', text: 'The range starts in the old code and ends in the new code.' }) : null,
      comments.map((entry, index) => h('p', { class: 'mb-1' }, `Comment ${index + 1}: ID `, code(entry.id),
        ' · updated ', visible(entry.updatedAt),
        ' · written on commit ', code(entry.originalCommit ?? 'unavailable'),
        entry.commit !== entry.originalCommit ? [' · now on commit ', code(entry.commit ?? 'unavailable')] : null,
        entry.replyTo ? [' · reply to ', code(entry.replyTo)] : null)))
  ];
  return h('section', { class: 'Box mb-3 gg-review-thread', 'aria-label': 'Review thread resolution context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title' }, pathCode(thread.path)),
      h('p', { class: 'f6 color-fg-muted mt-2 mb-0', 'data-thread-location': '', text: where })),
    h('div', { class: 'Box-body' }, children));
}
