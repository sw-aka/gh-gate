import { hunkRows, lineWords, reviewBody, reviewDiff, reviewLabel } from './review-render.js';

// Passive retained-target inspection. It supplies no executable recovery choice.
export function privateReviewInspectionPanel(evidence, { h, link, revealHidden = value => value }) {
  if (!evidence) return null;
  const visible = value => revealHidden(String(value ?? 'unavailable'));
  const pre = (value, label) => h('pre', { class: 'gg-pre', 'aria-label': label }, visible(value));
  const code = value => h('code', { class: 'gg-mono' }, visible(value));
  const proposal = evidence.approvedProposal, observed = evidence.observedBundle;
  const titles = {
    'exact-pending': 'The private review on GitHub matches what you approved',
    'pending-differs': 'The private review on GitHub differs from what you approved',
    submitted: 'The review is no longer a private pending review',
    'absent-or-inaccessible': 'The retained review is absent or inaccessible',
    'unknown-target': 'No trustworthy created review target is retained',
    unavailable: 'Complete review evidence could not be verified',
  };
  // Where a comment sits, as ui/pending-reviews.js says it: an outdated comment keeps the whole range it was written on.
  const anchor = comment => {
    if (comment.subject_type === 'file') return 'Comment on the whole file';
    const at = lineWords({ line: comment.line, side: comment.side, startLine: comment.start_line, startSide: comment.start_side ?? comment.side });
    if (at) return at;
    const then = lineWords({ line: comment.original_line, side: comment.side, startLine: comment.original_start_line, startSide: comment.start_side ?? comment.side });
    if (then) return `${then} when written; not in the current diff`;
    return 'Line not known: see the code below';
  };
  const hunk = (comment, label) => comment.subject_type === 'file' ? null : reviewDiff(h, hunkRows(comment.diff_hunk, {
    line: comment.line ?? comment.original_line, side: comment.side, startLine: comment.start_line ?? comment.original_start_line, startSide: comment.start_side ?? comment.side,
  }), { label, side: comment.side });
  const body = (value, label) => reviewBody(h, value, { label, render: false });
  const prepared = (proposal?.comments ?? []).map((comment, i) => h('article', { class: 'Box mb-3 min-width-0' },
    h('div', { class: 'Box-header' }, h('strong', null, `${i + 1}. `, code(comment.path)), ' · ', visible(anchor(comment))),
    h('div', { class: 'Box-body' },
      comment.file?.previous_filename ? h('p', { class: 'f6' }, 'Renamed from ', code(comment.file.previous_filename)) : null,
      body(comment.body, `Approved private comment ${i + 1} full body`),
      reviewDiff(h, comment.rows ?? [], { label: `Approved private comment ${i + 1} saved diff`, side: comment.side, note: (proposal?.comments ?? []).findIndex((c) => c.rows?.some((row) => row.selected)) === i }),
      h('details', null, h('summary', { class: 'f6', text: 'Technical details' }),
        pre(JSON.stringify({ ...comment, body: undefined, rows: undefined }, null, 2), `Approved private comment ${i + 1} evidence`)))));
  const current = (observed?.comments ?? []).map((comment, i) => {
    const { body, diff_hunk: _hunk, ...identity } = comment;
    return h('article', { class: 'Box mb-3 min-width-0' },
      h('div', { class: 'Box-header' }, h('strong', null, `${i + 1}. `, code(comment.path)), ' · ', visible(anchor(comment))),
      h('div', { class: 'Box-body' }, reviewBody(h, body, { label: `Observed review comment ${i + 1} full body`, render: false }),
        hunk(comment, `Observed review comment ${i + 1} code`),
        h('details', null, h('summary', { class: 'f6', text: 'Technical details' }),
          pre(JSON.stringify(identity, null, 2), `Observed review comment ${i + 1} evidence`))));
  });
  return h('section', { class: 'Box mt-3 min-width-0', 'aria-label': 'Read-only private review outcome' },
    h('div', { class: 'Box-header' }, h('h3', { class: 'Box-title', text: titles[evidence.state] ?? titles.unavailable })),
    h('div', { class: 'Box-body' },
      h('p', { class: 'f6', text: 'This check only reads. It does not create, publish or discard a review; any later change needs its own approval.' }),
      evidence.target ? link(evidence.target.url, 'Open the retained review on GitHub') : null,
      evidence.headChanged || evidence.baseChanged ? h('p', { class: 'flash flash-warn mt-3', text: 'The pull request got new commits (or a new base) after your approval. What you approved below stays on the commits you reviewed; this check does not approve publishing it on newer code.' }) : null,
      proposal ? h('div', { class: 'mt-3' }, h('h4', { class: 'f5', text: 'What you approved' }),
        h('p', { class: 'f6' }, 'Head ', code(proposal.commit), ' · base ', code(proposal.baseCommit)),
        body(proposal.body, 'Originally approved private summary'),
        h('p', { class: 'f6 text-bold', text: `${prepared.length} comment${prepared.length === 1 ? '' : 's'}` }), prepared) : null,
      observed ? h('div', { class: 'mt-3' }, h('h4', { class: 'f5', text: 'What GitHub has now' }),
        h('p', { class: 'f6' }, 'Review owner ', code(observed.review?.user?.login),
          ' · ', reviewLabel(observed.review?.state), ' · commit ', code(observed.review?.commit_id)),
        body(observed.review?.body, 'Currently observed review summary'),
        h('p', { class: 'f6 text-bold', text: `${current.length} comment${current.length === 1 ? '' : 's'}` }), current,
        h('details', null, h('summary', { class: 'f6', text: 'Technical details' }),
          pre(JSON.stringify({ ...observed, comments: undefined, review: { ...observed.review, body: undefined } }, null, 2), 'Observed review and PR evidence'))) : null,
      evidence.diagnostics?.length ? h('ul', { class: 'f6' }, evidence.diagnostics.map(text => h('li', null, visible(text)))) : null));
}
