import { contextFollowupControl } from './context-followups.js';
import { lineWords } from './review-render.js';
import { markedLines } from './names.js';

// Advisory content. Optional preparation creates a separate request; it never approves.
// Pass { document } to render in a detached document or a test, without app globals.
export function reviewContextPanel(context, { document: doc = globalThis.document, onPrepare } = {}) {
  const node = (tag, attrs = {}, ...children) => {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) if (value != null) el.setAttribute(key, String(value));
    for (const child of children.flat()) if (child != null) el.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    return el;
  };
  // Defense in depth for persisted/mock context as well as the daemon-sanitized response.
  const text = (value, max = 4096) => markedLines((typeof value === 'string' ? value : '').slice(0, max)).slice(0, max);
  const safeLink = (value, label) => {
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(value)) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return null;
      return node('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', class: 'Link--primary' }, label);
    } catch { return null; }
  };
  // Relative time ("3 days ago"), the exact time on hover.
  const relative = (date) => {
    let d = (date.getTime() - Date.now()) / 1000;
    const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    for (const [unit, n] of [['second', 60], ['minute', 60], ['hour', 24], ['day', 30], ['month', 12], ['year', Infinity]]) {
      if (Math.abs(d) < n) return format.format(Math.round(d), unit);
      d /= n;
    }
    return date.toISOString();
  };
  const time = (value, label = '') => {
    const iso = typeof value === 'string' && value.length <= 64 ? new Date(value) : null;
    return iso && Number.isFinite(iso.getTime())
      ? node('time', { datetime: iso.toISOString(), title: iso.toISOString() }, `${label}${relative(iso)}`)
      : node('span', {}, `${label}Time unavailable`);
  };
  const notice = (message) => node('p', { class: 'flash flash-warn f6 mt-2', role: 'status' }, text(message));
  const status = (s) => {
    if (s?.status === 'complete') return null;
    const labels = { complete: 'Loaded', partial: 'Partial context', unavailable: 'Context unavailable', 'not-applicable': 'Not applicable' };
    return node('span', { class: `Label ml-2${s?.status === 'complete' ? ' Label--secondary' : ''}` }, labels[s?.status] ?? 'Context unavailable');
  };
  const notices = (s) => {
    const messages = (Array.isArray(s?.notices) ? s.notices : []).slice(0, 8).map(notice);
    // A failed/malformed response must never look like a successfully empty conversation.
    if (s?.status !== 'complete' && s?.status !== 'not-applicable') messages.unshift(notice('Feedback may be missing. Check GitHub before deciding.'));
    return messages;
  };
  const reviewStates = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', COMMENTED: 'Commented', DISMISSED: 'Dismissed', PENDING: 'Pending (not submitted)' };
  const canPrepare = typeof onPrepare === 'function' && /^[0-9a-f]{64}$/.test(context?.contextRevision ?? '');
  const prepareControl = (selection, label, reply = false) => canPrepare
    ? contextFollowupControl({ document: doc, onPrepare, selection, label, reply }) : null;
  const entry = (item, review = false, followup = {}) => {
    const author = text(item.author, 255) || 'Deleted or unknown user';
    const heading = node('div', { class: 'Box-header d-flex flex-wrap flex-items-center f6' },
      node('strong', {}, author), node('span', { class: 'mx-2' }, review ? 'reviewed' : 'commented'),
      review ? node('span', { class: 'Label mr-2' }, reviewStates[item.state] ?? 'Review state unknown') : null,
      review && !item.submittedAt ? node('span', {}, item.state === 'PENDING' ? 'Not submitted' : 'Submission time unavailable') : time(review ? item.submittedAt : item.createdAt));
    return node('article', { class: 'Box mb-2', 'aria-label': `${review ? 'Review' : 'Comment'} by ${author}` }, heading,
      node('div', { class: 'Box-body' },
        node('div', { class: 'gg-review-body' }, text(item.body) || '(No text)'),
        item.bodyTruncated ? notice('Body shortened for display. Open GitHub for the full text.') : null,
        review && item.commit ? node('p', { class: 'f6 mt-2 mb-0' }, 'On commit ', node('code', { title: text(item.commit, 64) }, text(item.commit, 64).slice(0, 7))) : null,
        item.updatedAt && item.updatedAt !== item.createdAt ? node('p', { class: 'f6 color-fg-muted mt-2 mb-0' }, time(item.updatedAt, 'Updated ')) : null,
        safeLink(item.url, 'View on GitHub'),
        followup.edit && item.canEdit === true && /^[1-9]\d{0,15}$/.test(item.id ?? '')
          ? prepareControl({ action: 'edit-comment', commentId: item.id }, 'Prepare edit request') : null,
        followup.replyThreadId ? prepareControl({ action: 'reply-thread', threadId: followup.replyThreadId, commentId: item.id }, 'Prepare reply…', true) : null));
  };
  const timeline = (s, title, review = false) => {
    const items = (Array.isArray(s?.items) ? s.items : []).slice(0, 90);
    return node('section', { class: 'mb-3', 'aria-label': title },
      node('h3', { class: 'h4 mb-2' }, title, status(s)), ...notices(s),
      items.length ? node('ol', { class: 'list-style-none ml-0', 'aria-label': `${title} timeline` },
        ...items.map(item => node('li', { class: 'TimelineItem py-2' }, node('div', { class: 'TimelineItem-body' }, entry(item, review, { edit: !review && s?.status === 'complete' })))))
        : s?.status === 'complete' ? node('p', { class: 'color-fg-muted f6' }, `No ${review ? 'reviews' : 'conversation comments'} found in this read.`) : null);
  };
  const positiveLine = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const diffSide = value => ['LEFT', 'RIGHT'].includes(value) ? value : null;
  // "Now: Lines 11 to 12 (new code)", in words; "not in the current diff" when GitHub gives no line.
  // A side GitHub did not give is said as not known, never assumed from the other end.
  const sideNote = (side) => side === 'LEFT' ? ' (old code)' : side === 'RIGHT' ? ' (new code)' : ' (side not known)';
  const threadLocation = (label, start, end, startSide, endSide) => {
    const first = positiveLine(start), last = positiveLine(end), firstSide = diffSide(startSide), lastSide = diffSide(endSide);
    if (first === null && firstSide === null) return `${label}: ${last === null ? 'line not known' : lineWords({ line: last, side: lastSide }) + (lastSide ? '' : ' (side not known)')}`;
    if (first !== null && last !== null && firstSide && lastSide) return `${label}: ${lineWords({ line: last, side: lastSide, startLine: first, startSide: firstSide })}`;
    return `${label}: Line ${first ?? 'not known'}${sideNote(firstSide)} to line ${last ?? 'not known'}${sideNote(lastSide)}`;
  };
  const thread = (item) => {
    const state = item.resolved === true ? 'Resolved' : item.resolved === false ? 'Unresolved' : 'Resolution unknown';
    const location = threadLocation('Now', item.startLine, item.line, item.startSide, item.side);
    const original = threadLocation('When written', item.originalStartLine, item.originalLine, item.startSide, item.side);
    const summary = node('summary', { class: 'Box-header' }, node('code', {}, text(item.path, 1024) || 'Path unavailable'),
      node('span', { class: 'Label ml-2' }, state), item.outdated === true ? node('span', { class: 'Label ml-2' }, 'Outdated') : null,
      item.outdated == null ? node('span', { class: 'Label ml-2' }, 'Outdated state unknown') : null);
    const complete = context.threads?.status === 'complete' && item.comments?.status === 'complete';
    const comments = (Array.isArray(item.comments?.items) ? item.comments.items : []).slice(0, 10);
    const canReply = comment => {
      if (!complete || !positiveLine(comment.databaseId) || !Object.hasOwn(comment, 'replyToDatabaseId')) return false;
      const rootId = comment.replyToDatabaseId === null ? comment.databaseId : comment.replyToDatabaseId;
      const roots = comments.filter(c => c.databaseId === rootId && c.replyToDatabaseId === null);
      return roots.length === 1 && positiveLine(rootId) !== null;
    };
    const details = node('details', { class: 'Box mb-2' }, summary,
      node('div', { class: 'Box-body' }, node('p', { class: 'f6 color-fg-muted' },
        `${location} · ${original}`),
      item.resolvedBy ? node('p', { class: 'f6' }, `Resolved by ${text(item.resolvedBy, 255)}`) : null,
      ...notices(item.comments), ...comments.map(c => entry(c, false, { replyThreadId: canReply(c) ? item.id : null })),
      complete && typeof item.resolved === 'boolean'
        ? prepareControl({ action: item.resolved ? 'unresolve-thread' : 'resolve-thread', threadId: item.id }, item.resolved ? 'Prepare reopen request' : 'Prepare resolve request') : null,
      item.comments?.status === 'complete' && !item.comments.items.length ? node('p', { class: 'f6 color-fg-muted' }, 'No comments returned for this thread.') : null));
    // Native details/summary supports keyboard navigation. Keep unresolved and unknown visible.
    details.open = item.resolved !== true;
    return details;
  };
  if (!context) return node('section', { class: 'Box mb-3', 'aria-label': 'GitHub review context' }, notice('GitHub context has not been loaded. Feedback may be missing.'));
  const threadSection = context.threads;
  const threadItems = (Array.isArray(threadSection?.items) ? threadSection.items : []).slice(0, 30);
  return node('section', { class: 'Box mb-3 gg-review-context', 'aria-label': 'GitHub review context', 'data-context-revision': text(context.contextRevision, 64) },
    node('div', { class: 'Box-header d-flex flex-wrap flex-items-center f6' },
      node('span', { class: 'flex-auto color-fg-muted mr-2' }, time(context.fetchedAt, 'Fetched ')),
      safeLink(context.target?.url, 'Open conversation on GitHub')),
    node('div', { class: 'Box-body' },
      canPrepare ? node('p', { class: 'f6 color-fg-muted mt-0' }, 'The buttons below prepare separate requests. Each one needs its own approval; your edits here stay unchanged.') : null,
      timeline(context.conversation, 'Conversation'), timeline(context.reviews, 'Reviews', true),
      node('section', { 'aria-label': 'Code review threads' }, node('h3', { class: 'h4 mb-2' }, 'Code review threads', status(threadSection)), ...notices(threadSection),
        ...threadItems.map(thread), threadSection?.status === 'complete' && !threadItems.length ? node('p', { class: 'f6 color-fg-muted' }, 'No code review threads found in this read.') : null),
      node('details', { class: 'f6 color-fg-muted mt-3' }, node('summary', {}, 'Technical details'),
        node('p', { class: 'mt-2 mb-0' }, 'Read-only context. Feedback may change after this read. This does not change the approval revision.'),
        /^[0-9a-f]{64}$/.test(context.contextRevision ?? '') ? node('p', { class: 'mt-1 mb-0' }, 'Context revision: ', node('code', {}, context.contextRevision)) : null)));
}
