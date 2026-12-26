import { markedText } from './names.js';
// Compare raw lines before revealing hidden characters. Keep line endings in the
// tokens so adding/removing the final newline is a real change too.
export function changedTextLines(before, after) {
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const rows = [];
  let old = 0, next = 0;
  const push = (kind, text) => rows.push({ kind, text, old: kind === '+' ? '' : ++old, next: kind === '-' ? '' : ++next });
  for (let i = 0; i < start; i++) push(' ', a[i]);
  const n = endA - start, m = endB - start;
  // Bound quadratic work for entirely rewritten large documents. The fallback
  // still retains every removed/added byte, plus the common prefix and suffix.
  const coarse = n > 0 && m > 0 && (n + 1) * (m + 1) > 1_000_000;
  if (coarse) {
    for (let i = start; i < endA; i++) push('-', a[i]);
    for (let j = start; j < endB; j++) push('+', b[j]);
  } else {
    const width = m + 1, lengths = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) lengths[i * width + j] = a[start + i] === b[start + j]
        ? lengths[(i + 1) * width + j + 1] + 1
        : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { push(' ', a[start + i++]); j++; }
      else if (i < n && (j === m || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) push('-', a[start + i++]);
      else push('+', b[start + j++]);
    }
  }
  for (let i = endA; i < a.length; i++) push(' ', a[i]);
  return { rows, coarse };
}

// Use the file diff renderer and its exact split/unified table styling.
// `resolved`: the request already ran or was closed, so the columns say what it
// asked for ("Before", "Requested") rather than what approval would do.
export function textDiff(before, after, { h, revealHidden, icon, renderDiff, resolved = false }, label, state = { layout: 'split', expanded: new Set() }) {
  before = String(before); after = String(after);
  if (state.before !== before || state.after !== after) {
    state.before = before; state.after = after; state.expanded.clear();
  }
  const { rows, coarse } = changedTextLines(before, after);
  const add = rows.filter(row => row.kind === '+').length, del = rows.filter(row => row.kind === '-').length;
  // Mark a missing final newline only when the two values end differently, so the
  // final newline is part of the change; otherwise the marker is noise.
  const showLineEndings = before.endsWith('\n') !== after.endsWith('\n') && !!before && !!after;
  const body = h('div', { class: 'gg-diff-wrap', role: 'region', tabindex: '0', 'aria-label': `${markedText(label)} diff lines` });
  const buttons = ['split', 'unified'].map(layout => h('button', { type: 'button',
    'aria-pressed': String(state.layout === layout), onclick: () => {
      state.layout = layout;
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String((i === 0 ? 'split' : 'unified') === layout)));
      render();
    } }, layout === 'split' ? 'Side by side' : 'Inline'));
  function render() {
    const hunks = [];
    let lines = [], oldCursor = 0, newCursor = 0, oldOffset = 0, newOffset = 0;
    const flush = () => {
      if (!lines.length) return;
      const old = lines.filter(line => line.o), next = lines.filter(line => line.n);
      const oldStart = old.length ? oldOffset + 1 : oldOffset;
      const newStart = next.length ? newOffset + 1 : newOffset;
      hunks.push({ header: `@@ -${oldStart},${old.length} +${newStart},${next.length} @@`, lines }); lines = [];
    };
    const push = row => {
      if (!lines.length) { oldOffset = oldCursor; newOffset = newCursor; }
      if (row.old) oldCursor = row.old;
      if (row.next) newCursor = row.next;
      lines.push({ t: row.kind === '+' ? 'add' : row.kind === '-' ? 'del' : 'ctx',
        o: row.old || undefined, n: row.next || undefined, s: row.text.replace(/\n$/, ''), open: !row.text.endsWith('\n') });
      if (showLineEndings && !row.text.endsWith('\n')) lines.push({ t: 'meta', s: '\\ No newline at end of value', metaSide: row.kind === '-' ? 'o' : row.kind === '+' ? 'n' : undefined });
    };
    for (let i = 0; i < rows.length;) {
      if (rows[i].kind !== ' ' || !(add + del)) { push(rows[i++]); continue; }
      let end = i;
      while (end < rows.length && rows[end].kind === ' ') end++;
      const head = i === 0 ? i : Math.min(i + 3, end);
      const tail = end === rows.length ? end : Math.max(head, end - 3);
      const key = `${head}:${tail}`;
      for (; i < head; i++) push(rows[i]);
      if (tail > head && !state.expanded.has(key)) {
        flush();
        oldCursor = rows[tail - 1].old; newCursor = rows[tail - 1].next;
        hunks.push({ header: `Show ${tail - head} unchanged lines`, lines: [], expand: () => {
          state.expanded.add(key); render(); body.focus();
        } });
      } else for (; i < tail; i++) push(rows[i]);
      for (i = tail; i < end; i++) push(rows[i]);
    }
    flush();
    const table = renderDiff({ hunks, notes: [], oneLine: !/\n/.test(before + after) }, state.layout, label);
    // One thead: the visible Current / After approval row goes above the table's own column headers, if any.
    if (state.layout === 'split' && hunks.some(hunk => hunk.lines.length)) {
      const row = h('tr', null, h('th', { colspan: '2', scope: 'colgroup', text: resolved ? 'Before' : 'Current' }), h('th', { colspan: '2', scope: 'colgroup', text: resolved ? 'Requested' : 'After approval' }));
      if (table.tHead) table.tHead.prepend(row); else table.prepend(h('thead', null, row));
    }
    body.replaceChildren(table);
  }
  render();
  return h('section', { class: 'Box gg-file gg-text-diff', 'aria-label': `${markedText(label)} diff` },
    h('div', { class: 'gg-file-header gg-text-diff-header' }, icon('file-diff', 'octicon-muted'),
      h('span', { class: 'gg-file-path flex-auto' }, revealHidden(label)),
      h('span', { class: 'f6 text-bold color-fg-success', text: `+${add}` }),
      h('span', { class: 'f6 text-bold color-fg-danger', text: `−${del}` }),
      !(add + del) ? h('span', { class: 'f6 color-fg-muted', text: 'Unchanged' }) : null,
      h('div', { class: 'gg-diff-layout', role: 'group', 'aria-label': `${markedText(label)} diff layout` }, buttons)),
    coarse ? h('p', { class: 'f6 color-fg-muted p-2 mb-0', text: 'Large replacement: showing all removed and added lines between the matching start and end.' }) : null,
    body);
}
