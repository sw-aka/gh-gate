// Advisory comparison of two views of the same saved GitHub snapshot.
// It never changes the draft, revision or approval contract.
import { projectValueText } from './projects.js';

// repo.create snapshots describe a destination that does not exist yet. Show readable leaves
// instead of the raw nested object. display (selectable lists) is excluded. A view without a
// repoCreate section on either side is "not loaded" and produces no repository rows.
function repoCreateView(rc) {
  const owner = rc.owner ?? {}, template = rc.template ?? null, viewer = rc.viewer ?? {};
  const availability = rc.available === true ? 'Available' : rc.existing?.redirected ? 'Redirects to another repository'
    : rc.existing?.full_name ? `Already exists: ${rc.existing.full_name}` : 'Unavailable';
  return {
    Destination: rc.destination?.full_name ?? null,
    Availability: availability,
    'Acting account': viewer.login ?? null,
    Owner: owner.login ?? null,
    'Owner type': owner.type ?? null,
    'Owner role': owner.role ?? null,
    'Owner can create': owner.canCreate ?? null,
    Template: template ? (template.id != null ? `${template.full_name ?? 'unknown'} (id ${template.id})` : template.full_name ?? null) : null,
    'Template visibility': template && typeof template.private === 'boolean' ? (template.private ? 'Private' : 'Public') : null,
    'Template default branch': template ? template.default_branch ?? null : null,
    '.gitignore': rc.gitignore ?? null,
    License: rc.license ? rc.license.key ?? null : null,
  };
}
function withRepoCreateView(snapshot, drop) {
  const copy = { ...snapshot };
  if (drop) delete copy.repoCreate;
  else copy.repoCreate = repoCreateView(snapshot.repoCreate);
  return copy;
}

const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const PROJECT_DRAFT_KEYS = ['project', 'add-project', 'remove-project'];

/**
 * Project titles (compared exactly, like the daemon) whose membership the human changed between two drafts (added, removed,
 * or moved from one list to the other). Only these are the human's own picker choices.
 */
export function humanProjectTitleChanges(previousDraft, nextDraft) {
  const titles = (draft, key) => new Set((Array.isArray(draft?.[key]) ? draft[key] : []).map((t) => String(t)));
  const changed = new Set();
  for (const key of PROJECT_DRAFT_KEYS) {
    const before = titles(previousDraft, key), after = titles(nextDraft, key);
    for (const t of before) if (!after.has(t)) changed.add(t);
    for (const t of after) if (!before.has(t)) changed.add(t);
  }
  return changed;
}

/**
 * The snapshot without the project add/remove entries whose title the human changed in the draft.
 * Entries for other titles stay, so GitHub-side changes (for example a title now resolving to another
 * project number, or membership changes) still show in the comparison.
 */
export function withoutProjectRequests(snapshot, changedTitles = new Set()) {
  if (!plainObject(snapshot) || !plainObject(snapshot.project)) return snapshot;
  const project = { ...snapshot.project };
  const titleOf = (entry) => String(entry?.project?.title ?? entry?.title ?? '');
  for (const key of ['add', 'remove']) {
    if (!Array.isArray(project[key])) continue;
    const kept = project[key].filter((entry) => !changedTitles.has(titleOf(entry)));
    if (kept.length) project[key] = kept; else delete project[key];
  }
  return { ...snapshot, project };
}

export function stateChanges(previous, current) {
  const plain = plainObject;
  const owner = (plain(current) && plain(current.project) ? current.project.owner : null) ?? (plain(previous) && plain(previous.project) ? previous.project.owner : null);
  const ownerLogin = plain(owner) && typeof owner.login === 'string' ? owner.login : null;
  if (plain(previous) && plain(current) && ('repoCreate' in previous || 'repoCreate' in current)) {
    const loaded = plain(previous.repoCreate) && plain(current.repoCreate);
    previous = withRepoCreateView(previous, !loaded);
    current = withRepoCreateView(current, !loaded);
  }
  const rows = [], limit = 40;
  let visited = 0, truncated = false;
  const labels = { issue: 'Issue', pr: 'Pull request', title: 'Title', body: 'Description',
    state: 'State', state_reason: 'Resolution', locked: 'Locked', labels: 'Labels',
    resolvedLabels: 'Labels to add', assignees: 'Assignees', reviewers: 'Reviewers', teams: 'Teams', milestone: 'Milestone',
    updated_at: 'Last updated', head: 'Head', base: 'Base', sha: 'Commit', ref: 'Branch',
    children: 'Sub-issues', dependency: 'Dependencies', blocked_by: 'Blocked by',
    repoCreate: 'Repository creation', reviewThread: 'Review thread', isResolved: 'Resolved', comments: 'Comments', assets: 'Assets' };
  const name = (key) => labels[key] ?? (/^\d+$/.test(key) ? `Item ${Number(key) + 1}` : key.replace(/_/g, ' '));
  function preview(v) {
    if (v === undefined) return '(not set)';
    if (v === null) return 'None';
    const text = typeof v === 'object' ? '[Changed nested content]' : String(v);
    return text.length > 4000 ? `${text.slice(0, 4000)}… (preview shortened)` : text;
  }
  // GitHub Projects data reads as labelled rows (field and option names, project titles), never as raw
  // paths such as "project → current → optionId". Rows whose readable text did not change are omitted.
  const TYPE_LABEL = { TEXT: 'text', NUMBER: 'number', DATE: 'date', SINGLE_SELECT: 'single select', ITERATION: 'iteration' };
  const where = ownerLogin ? ` (${ownerLogin})` : '';
  const projectRef = (ref) => ref ? `${ref.title ?? 'unknown project'}${ref.number != null ? ` #${ref.number}` : ''}${ref.closed ? ' (closed)' : ''}` : 'None';
  const valueText = (v) => v === undefined ? '(not set)' : projectValueText(v);
  const itemText = (item) => item === undefined ? '(not set)' : item === null ? 'Not in project' : item.isArchived ? 'In project (archived)' : 'In project';
  function projectRows(a, b) {
    const out = [];
    const row = (field, before, after) => { if (before !== after) out.push({ field, before, after }); };
    a = plain(a) ? a : {}; b = plain(b) ? b : {};
    const problem = (p) => p.error ? String(p.message ?? 'GitHub project data could not be read') : 'None';
    row('Project data problem', problem(a), problem(b));
    if (a.project !== undefined || b.project !== undefined) {
      const before = a.project === undefined ? '(not set)' : projectRef(a.project), after = b.project === undefined ? '(not set)' : projectRef(b.project);
      row('Project', before, before === after && a.project?.id !== b.project?.id ? `${after} (a different project on GitHub)` : after);
    }
    // Same shown text but a different GitHub identity (for example an owner, field or option deleted and
    // recreated under the same name) is still a change: the current side says so.
    const identityRow = (field, before, after, x, y, what) => row(field, before, before === after && x !== y ? `${after} (a different ${what} on GitHub)` : after);
    if (a.owner !== undefined || b.owner !== undefined) {
      const text = (o) => o === undefined ? '(not set)' : o ? `${o.login ?? 'unknown'}${o.type ? ` (${o.type === 'User' ? 'user' : 'organization'})` : ''}` : 'None';
      identityRow('Project owner', text(a.owner), text(b.owner), a.owner?.id, b.owner?.id, 'owner');
    }
    const fieldName = b.field?.name ?? a.field?.name ?? 'field';
    if (a.field !== undefined || b.field !== undefined) {
      const text = (f) => f === undefined ? '(not set)' : f ? `${f.name} (${TYPE_LABEL[f.dataType] ?? f.dataType})` : 'None';
      identityRow('Field', text(a.field), text(b.field), a.field?.id, b.field?.id, 'field');
    }
    const valueIdentity = (v) => v?.kind === 'single-select' ? v.optionId : v?.kind === 'iteration' ? v.iterationId : undefined;
    const valueWhat = (v) => v?.kind === 'iteration' ? 'iteration' : 'option';
    if (a.item !== undefined || b.item !== undefined) {
      const before = itemText(a.item), after = itemText(b.item);
      row('Project item', before, before === after && a.item?.id !== b.item?.id ? `${after} (a different item)` : after);
    }
    if (a.current !== undefined || b.current !== undefined) identityRow(`Current value: ${fieldName}`, valueText(a.current), valueText(b.current), valueIdentity(a.current), valueIdentity(b.current), valueWhat(b.current ?? a.current));
    if (a.value !== undefined || b.value !== undefined) identityRow(`Requested value: ${fieldName}`, valueText(a.value), valueText(b.value), valueIdentity(a.value), valueIdentity(b.value), valueWhat(b.value ?? a.value));
    if (a.undo !== undefined || b.undo !== undefined) {
      const text = (u) => u === undefined ? '(not set)' : u ? 'Restore item' : 'Archive item';
      row('Archive action', text(a.undo), text(b.undo));
    }
    // Add and remove requests are matched by title, so a list that grew or shrank never pairs different projects.
    const requests = (verb, key) => {
      const titleOf = (entry) => String(entry?.project?.title ?? entry?.title ?? 'unknown project');
      const byTitle = (list) => new Map((Array.isArray(list) ? list : []).map((entry) => [titleOf(entry), entry]));
      const before = byTitle(a[key]), after = byTitle(b[key]);
      const state = (e) => e === undefined ? '(not set)' : verb === 'Add to project' ? (e?.member === true ? 'Already in project' : 'Will be added') : (e?.item ? 'Will be removed' : 'Not in project');
      for (const title of new Set([...before.keys(), ...after.keys()])) {
        const x = before.get(title), y = after.get(title), shown = y ?? x;
        const number = shown?.project?.number != null ? ` #${shown.project.number}` : '';
        let left = state(x), right = state(y);
        if (x !== undefined && y !== undefined && x.project?.number !== y.project?.number) {
          left += x.project?.number != null ? ` (#${x.project.number})` : ''; right += y.project?.number != null ? ` (#${y.project.number})` : '';
        } else if (left === right && x?.project?.id !== y?.project?.id) right += ' (a different project on GitHub)';
        row(`${verb}: ${title}${number}${where}`, left, right);
      }
    };
    requests('Add to project', 'add');
    requests('Remove from project', 'remove');
    if (a.content !== undefined || b.content !== undefined) {
      const text = (c) => c === undefined ? '(not set)' : c ? `${c.type === 'PullRequest' ? 'Pull request' : 'Issue'} #${c.number}` : 'None';
      const before = text(a.content), after = text(b.content);
      row('Project content', before, before === after && a.content?.id !== b.content?.id ? `${after} (a different item on GitHub)` : after);
    }
    // Page-only display data: only the issue's current memberships are shown (pickers and option lists are not GitHub changes).
    const memberships = (p) => new Map((Array.isArray(p.display?.items) ? p.display.items : []).map((i) => [`${i.projectTitle}${i.projectNumber != null ? ` #${i.projectNumber}` : ''}`, i.isArchived ? 'In project (archived)' : 'In project']));
    const before = memberships(a), after = memberships(b);
    for (const title of new Set([...before.keys(), ...after.keys()])) row(`Project membership: ${title}${where}`, before.get(title) ?? 'Not in project', after.get(title) ?? 'Not in project');
    // Anything else in the bound project data (outside the page-only display) still says that something changed.
    const { display: _a, ...boundA } = a, { display: _b, ...boundB } = b;
    if (!out.length && JSON.stringify(boundA) !== JSON.stringify(boundB)) out.push({ field: 'Other project data', before: 'As previously viewed', after: 'Changed on GitHub; review the item below' });
    return out;
  }
  function visit(a, b, path, depth) {
    if (++visited > 2000) { truncated = true; return; }
    if (Object.is(a, b)) return;
    if (rows.length >= limit) { truncated = true; return; }
    // The project section (raw key "project", which name() leaves unlabelled) has its own readable rows.
    if (path.length === 1 && path[0] === 'project') {
      for (const entry of projectRows(a, b)) {
        if (rows.length >= limit) { truncated = true; break; }
        rows.push(entry);
      }
      return;
    }
    const objects = a !== null && b !== null && typeof a === 'object' && typeof b === 'object';
    if (objects && depth < 8 && Array.isArray(a) === Array.isArray(b)) {
      if (Array.isArray(a)) {
        // JSON snapshots contain dense arrays. Never enumerate or allocate every index
        // just to discover a comparison exceeds its work budget.
        const count = Math.max(a.length, b.length);
        for (let i = 0; i < count && !truncated; i++) visit(a[i], b[i], [...path, name(String(i))], depth + 1);
      } else {
        for (const key in a) {
          if (!Object.hasOwn(a, key)) continue;
          visit(a[key], b[key], [...path, name(key)], depth + 1);
          if (truncated) break;
        }
        if (!truncated) for (const key in b) {
          if (!Object.hasOwn(b, key) || Object.hasOwn(a, key)) continue;
          visit(undefined, b[key], [...path, name(key)], depth + 1);
          if (truncated) break;
        }
      }
      return;
    }
    if (objects && depth >= 8) truncated = true;
    rows.push({ field: path.join(' → ') || 'GitHub state', before: preview(a), after: preview(b) });
  }
  visit(previous, current, [], 0);
  return { rows, truncated };
}

export function stateChangesPanel(changes, { h, revealHidden }) {
  if (!changes?.rows.length && !changes?.truncated) return null;
  const cell = (value) => h('td', null, h('pre', { class: 'gg-pre gg-value-preview' }, revealHidden(value)));
  return h('section', { class: 'Box mb-3', 'aria-label': 'GitHub changes since previous view' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: changes.rows.length ? 'Changed since your previous view' : 'GitHub state comparison shortened' })),
    h('div', { class: 'Box-body' },
      changes.rows.length ? h('p', { text: 'Review these GitHub changes along with the updated operation before approving.' }) : null,
      changes.rows.length ? h('div', { class: 'gg-table-scroll' }, h('table', { class: 'gg-review-table' },
        h('thead', null, h('tr', null, h('th', { text: 'Field' }), h('th', { text: 'Previously viewed' }), h('th', { text: 'Current' }))),
        h('tbody', null, changes.rows.map((row) => h('tr', null, h('th', { scope: 'row', text: row.field }), cell(row.before), cell(row.after)))))) : null,
      changes.truncated ? h('p', { class: 'f6 color-fg-muted mt-2', text: 'This change list is shortened. Review the current item and code sections below for the saved approval context.' }) : null));
}
