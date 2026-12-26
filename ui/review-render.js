// Shared display parts of the pull request review screens: one diff table for the code a comment
// attaches to, comment and review bodies (exact plain text; existing context is rendered as Markdown
// only when the rendering hides nothing), and plain words for GitHub's review enums and diff sides.
// No network calls of its own: Markdown goes through the page's renderer (app.js renderMarkdown: the
// daemon renders it, DOMPurify sanitizes the result).
import { diffLineEnds, HIDDEN_RE, markedText, nameDisplay } from './names.js';

let reviewMarkdownRender = null;
// One Markdown call per body: panels are rebuilt on every edit. Failures are kept too, so a body
// that cannot be rendered is not asked for again on every keystroke.
const reviewRenders = new Map();
function reviewRendered(source, repo) {
  const key = `${repo}\n${source}`;
  if (!reviewRenders.has(key)) reviewRenders.set(key, reviewMarkdownRender(source, repo));
  return reviewRenders.get(key);
}
/** app.js hands over its sanitizing renderer once: (text, repo) => Promise<DocumentFragment>. */
export function setReviewMarkdown(render) { reviewRenders.clear(); reviewMarkdownRender = typeof render === 'function' ? render : null; }

let reviewTimeEl = null;
/** app.js hands over its relative time element (relative text, the exact time on hover). */
export function setReviewTime(fn) { reviewTimeEl = typeof fn === 'function' ? fn : null; }
/** A GitHub time as relative text with the exact time on hover; unparseable values stay as text. */
export function reviewTime(h, iso, revealHidden = (s) => s) {
  const d = new Date(typeof iso === 'string' ? iso : NaN);
  if (Number.isNaN(d.getTime())) return h('span', null, revealHidden(String(iso ?? 'at an unknown time')));
  return reviewTimeEl ? reviewTimeEl(iso) : h('time', { datetime: d.toISOString(), title: d.toISOString(), text: d.toLocaleString() });
}

/** GitHub's review events and states in the words GitHub shows. */
export const REVIEW_LABELS = Object.freeze({
  APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment',
  APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', COMMENTED: 'Commented',
  DISMISSED: 'Dismissed', PENDING: 'Pending (not submitted)',
});
export const reviewLabel = (value) => REVIEW_LABELS[value] ?? String(value ?? 'Unknown');
/** The submitted state a pending review takes for each event. */
export const SUBMITTED_STATE = Object.freeze({ APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' });

/** GitHub's reaction contents with their emoji and name. */
export const REACTIONS = Object.freeze({
  '+1': ['👍', 'Thumbs up'], '-1': ['👎', 'Thumbs down'], laugh: ['😄', 'Laugh'], hooray: ['🎉', 'Hooray'],
  confused: ['😕', 'Confused'], heart: ['❤️', 'Heart'], rocket: ['🚀', 'Rocket'], eyes: ['👀', 'Eyes'],
});
export const reactionChoices = () => Object.fromEntries(Object.entries(REACTIONS).map(([key, [emoji, name]]) => [key, `${emoji} ${name}`]));

/** "new code" for RIGHT, "old code" for LEFT. */
export const sideWords = (side) => side === 'LEFT' ? 'old code' : side === 'RIGHT' ? 'new code' : null;
const reviewLineNumber = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;

/**
 * Where a comment sits, in words: "Line 12 (new code)", "Lines 11 to 12 (new code)",
 * "Line 3 (old code) to line 5 (new code)". Null when there is no line.
 */
export function lineWords({ line, side, startLine, startSide } = {}) {
  const end = reviewLineNumber(line), start = reviewLineNumber(startLine);
  if (end === null) return null;
  const words = (s) => sideWords(s) ? ` (${sideWords(s)})` : '';
  if (start !== null && startSide && side && startSide !== side) return `Line ${start}${words(startSide)} to line ${end}${words(side)}`;
  if (start !== null && start !== end) return `Lines ${start} to ${end}${words(side ?? startSide)}`;
  return `Line ${end}${words(side)}`;
}

/**
 * Rows of the standard diff table from a GitHub diff hunk (the code above a review comment). GitHub
 * ends the hunk at the commented line, so the target is found by its line number on its side, else
 * the last line is the target. A file-level comment (`fileLevel`) marks nothing.
 */
export function hunkRows(hunk, { line, side, startLine, startSide, fileLevel = false } = {}) {
  const rows = [];
  let old = null, next = null;
  for (const text of String(hunk ?? '').split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) { old = Number(header[1]); next = Number(header[2]); continue; }
    if (text === '\\ No newline at end of file') { rows.push({ kind: 'metadata', old: null, new: null, text }); continue; }
    if (old === null) { rows.push({ kind: 'context', old: null, new: null, text, unnumbered: true }); continue; } // text before any hunk header: shown as it is
    const kind = text[0] === '+' ? 'addition' : text[0] === '-' ? 'deletion' : 'context';
    rows.push({ kind, old: kind === 'addition' ? null : old++, new: kind === 'deletion' ? null : next++, text: ' +-'.includes(text[0] ?? '') && text ? text.slice(1) : text });
  }
  if (fileLevel || !rows.length || rows.every((row) => row.unnumbered)) return rows;
  const end = reviewLineNumber(line), start = reviewLineNumber(startLine) ?? end;
  // A line on the old side is a deletion or context row; on the new side an addition or context row.
  const on = (row, s) => s === 'LEFT' ? (row.kind === 'addition' ? null : row.old) : (row.kind === 'deletion' ? null : row.new);
  let marked = false;
  if (end !== null) {
    const first = rows.findIndex((row) => on(row, startSide ?? side) === start);
    const last = rows.findLastIndex((row) => on(row, side) === end);
    if (first >= 0 && last >= first) {
      for (let i = first; i <= last; i++) if (rows[i].kind !== 'metadata') rows[i].selected = true;
      marked = true;
    }
  }
  if (!marked) {
    const last = [...rows].reverse().find((row) => row.kind !== 'metadata');
    if (last) last.selected = true;
  }
  return rows;
}

/**
 * The standard diff table of the review screens: Old and New line numbers, the code, and the target
 * lines highlighted. `rows` are { kind, old, new, text, selected }.
 */
export function reviewDiff(h, rows, { label = 'Code', note = true, side = null } = {}) {
  // A selected row is read out by its line on the comment's side ("Selected line 9 (new code)").
  const selectedName = (row) => {
    const left = side === 'LEFT' ? row.kind !== 'addition' : row.kind === 'deletion';
    return `Selected line ${left ? row.old : row.new} (${left ? 'old' : 'new'} code)`;
  };
  label = markedText(label);
  const list = Array.isArray(rows) ? rows : [], { revealText } = nameDisplay(h);
  const ends = diffLineEnds(list, (row) => String(row.text ?? ''), (row) => row.kind === 'metadata', (row) => ({ deletion: 'old', addition: 'new' })[row.kind]);
  const selected = list.some((row) => row.selected);
  const table = h('div', { class: 'gg-diff-wrap gg-review-diff', tabindex: '0', role: 'region', 'aria-label': label },
    h('table', { class: 'gg-diff', 'aria-label': label },
      h('thead', null, h('tr', null, h('th', { scope: 'col', text: 'Old' }), h('th', { scope: 'col', text: 'New' }), h('th', { scope: 'col', text: 'Code' }))),
      h('tbody', null, list.map((row) => h('tr', {
        class: `${row.kind === 'addition' ? 'is-add' : row.kind === 'deletion' ? 'is-del' : row.kind === 'metadata' ? 'is-meta' : ''}${row.selected ? ' gg-inline-selected' : ''}`.trim(),
        ...(row.selected ? { 'data-selected': 'true', 'aria-label': selectedName(row) } : {}),
      }, h('td', { class: 'gg-num', text: row.old ?? '' }), h('td', { class: 'gg-num', text: row.new ?? '' }),
      h('td', { class: 'gg-code', 'data-marker': { addition: '+', deletion: '-', context: ' ', metadata: ' ' }[row.kind] ?? ' ' }, revealText(ends.text(row))))))));
  if (!list.length) return h('p', { class: 'f6 color-fg-muted', text: 'No code is shown for this comment.' });
  return note && selected ? [h('p', { class: 'f6 color-fg-muted mb-1', text: typeof note === 'string' ? note : 'Highlighted lines are where the comment goes.' }), table] : table;
}

// What a rendering can hide, seen in the source itself: an HTML comment or any raw HTML tag (the
// sanitizer drops some, and a details block starts closed) and a Markdown image (drawn as its alt
// text, its address unseen). A "<" before a letter, "/", "!" or "?" counts, also inside code: a
// text that is shown plain too often is safe, one that is rendered too often is not.
const REVIEW_RAW_HTML_RE = /<[A-Za-z/!?]/;
const REVIEW_IMAGE_RE = /!\[/;
/** True when the Markdown source has something a rendering can hide. Such a text is never rendered. */
export function reviewSourceCanHide(source) {
  const text = String(source ?? '');
  return REVIEW_RAW_HTML_RE.test(text) || REVIEW_IMAGE_RE.test(text);
}
// Letters and digits only: Markdown's markers are punctuation, so punctuation is not compared.
const reviewComparable = (text) => String(text ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
// The only markers made of letters or digits, which a rendering draws instead of writing them: a
// known language name after a code fence, the number of an ordered list item and the x of a ticked
// task. Anything else the rendering leaves out (a link address, a link definition, any other word
// after a fence, a shortened commit id or URL) counts as lost. The language names are a short fixed
// list, so a fence cannot carry a word of the writer's choosing out of sight.
const REVIEW_FENCE_LANGUAGE_RE = /^([ \t>]*(?:`{3,}|~{3,}))[ \t]*(?:bash|c|cpp|cs|csharp|css|diff|dockerfile|go|graphql|html|ini|java|javascript|js|json|jsx|kotlin|md|markdown|php|py|python|rb|ruby|rs|rust|scss|sh|shell|sql|swift|text|toml|ts|tsx|txt|typescript|xml|yaml|yml|zsh)[ \t]*\r?$/gm;
const reviewSourceComparable = (source) => reviewComparable(String(source ?? '')
  .replace(REVIEW_FENCE_LANGUAGE_RE, '$1')
  .replace(/^([ \t>]*)\d{1,9}[.)](?=[ \t\r]|$)/gm, '$1')
  .replace(/^([ \t>]*[-*+][ \t]+)\[[xX]\](?=[ \t])/gm, '$1'));
/**
 * True when the rendered fragment shows less than the Markdown source: the source has raw HTML or an
 * image, the rendering holds an image, media or a closed block, or its text has not exactly the
 * letters and digits of the source in the same order. The caller then keeps the plain text.
 */
export function reviewRenderingHides(source, fragment) {
  if (reviewSourceCanHide(source)) return true;
  if (!fragment || typeof fragment.querySelector !== 'function') return true;
  if (fragment.querySelector('img, .gg-image-ref, picture, video, audio, details, [hidden], .gg-hidden-char')) return true;
  if (HIDDEN_RE.test(fragment.textContent ?? '')) return true;
  // Also what only an attribute holds: an entity there is a real character after rendering.
  if ([...fragment.querySelectorAll('[alt], [title], [href]')].some((el) => ['alt', 'title', 'href'].some((name) => HIDDEN_RE.test(el.getAttribute(name) ?? '')))) return true;
  return reviewSourceComparable(source) !== reviewComparable(fragment.textContent);
}

/**
 * A comment or review body. It starts as plain text in the normal font (hidden characters marked).
 * Existing content shown as context (the comment replied to, the text before an edit) is replaced by
 * its sanitized rendering when the page has a Markdown renderer, the text has no hidden characters
 * and the rendering hides nothing (reviewRenderingHides); the exact source then stays under a
 * "Markdown source" disclosure. A failed rendering keeps the plain text. `render: false` keeps the
 * exact plain text: every text the request itself publishes or changes passes it, so approval never
 * rests on a rendering, and so does text the human is still editing (its editor has its own Preview
 * tab, and a rendering per keystroke would call the daemon each time).
 */
export function reviewBody(h, text, { repo, label = 'Comment text', empty = '(No text)', render = true, focusable = false } = {}) {
  const source = String(text ?? ''), { revealText } = nameDisplay(h);
  const el = h('div', { class: `gg-review-body${focusable ? ' gg-value-preview' : ''}`, 'aria-label': markedText(label), 'data-review-body': '', ...(focusable ? { tabindex: '0', role: 'region' } : {}) },
    source.trim() ? revealText(source) : h('span', { class: 'color-fg-muted', text: empty }));
  if (render && reviewMarkdownRender && source.trim() && !HIDDEN_RE.test(source) && !reviewSourceCanHide(source) && typeof repo === 'string') {
    reviewRendered(source, repo).then((rendered) => {
      if (reviewRenderingHides(source, rendered)) return;
      const fragment = rendered.cloneNode(true);
      // The exact source stays one click away wherever something is rendered.
      el.replaceChildren(h('div', { class: 'markdown-body' }, fragment),
        h('details', { class: 'gg-review-source f6 mt-1' }, h('summary', { class: 'color-fg-muted', text: 'Markdown source' }),
          h('div', { class: 'gg-review-source-text' }, revealText(source))));
      el.dataset.reviewBody = 'markdown';
    }).catch(() => {});
  }
  return el;
}
