// "Changes after approval" rows for repository administration, repository sync, Actions variables
// and secret deletion. Plain data: changeTable() in
// ui/app.js renders the rows with the shared table of ui/screen.js.
import { changeRow, registerScreen, removed } from './screen.js';
import { repoEditPreview } from './repo-edit.js';

const rcApps = { actions: 'Actions', dependabot: 'Dependabot', codespaces: 'Codespaces' };
const rcPlural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const rcShort = (sha) => String(sha ?? '').slice(0, 7);

/** Types whose delete row comes from here instead of the generic "Result" row in ui/app.js. */
export function ownDeleteRow(type) { return ['repo.delete', 'repo.autolink.delete', 'repo.deploy-key.delete', 'secret.delete', 'variable.delete', 'release.delete', 'release.delete-asset'].includes(type); }

export function repoScreenChanges(req, draft = req?.operation?.draft ?? {}) {
  const snap = req?.operation?.snapshot ?? {};
  if (snap.repoAdmin) return repoAdminChanges(req, draft, snap.repoAdmin);
  if (snap.repoSync) return repoSyncChanges(req, draft, snap.repoSync);
  if (snap.variable && ['variable.set', 'variable.delete'].includes(req.type)) return variableChanges(req, draft, snap.variable);
  if (snap.secretDelete && req.type === 'secret.delete') return secretDeleteChanges(req, draft, snap.secretDelete);
  if (/^release\./.test(req.type)) return releaseChanges(req, draft, snap);
  return [];
}

function repoAdminChanges(req, draft, saved) {
  const repo = saved.repository ?? {}, resource = saved.resource;
  const selected = !resource || resource.id === draft.id;
  const pending = 'Save changes to load the selected resource';
  switch (req.type) {
    case 'repo.delete': return [changeRow('Repository', req.repo, removed('Deleted, with its code, issues, pull requests, wiki, releases and settings'))];
    case 'repo.archive': return [changeRow('State', repo.archived ? 'Archived (read-only)' : 'Active', 'Archived (read-only)', { tone: 'remove' })];
    case 'repo.unarchive': return [changeRow('State', repo.archived ? 'Archived (read-only)' : 'Active', 'Active')];
    case 'repo.autolink.create': return [changeRow('Autolink', undefined, `${draft['key-prefix'] ?? ''}<num> links to ${draft['url-template'] ?? ''}${draft.numeric === true ? ' (digits only)' : ''}`, { absent: 'Does not exist' })];
    case 'repo.autolink.delete': return [changeRow('Autolink', resource ? `${resource.key_prefix}<num> links to ${resource.url_template}` : undefined, selected ? removed('Deleted') : pending)];
    case 'repo.deploy-key.add': return [changeRow('Deploy key', undefined, `${draft.title ?? '(untitled)'}: ${draft['allow-write'] === true ? 'read and write access' : 'read-only access'}`, { absent: 'Does not exist', tone: draft['allow-write'] === true ? 'remove' : undefined })];
    case 'repo.deploy-key.delete': return [changeRow('Deploy key', resource ? `${resource.title}: ${resource.read_only ? 'read-only access' : 'read and write access'}` : undefined, selected ? removed('Deleted; anything that uses it loses access') : pending)];
    default: return [];
  }
}

function repoSyncChanges(req, draft, saved) {
  const { evidence: e, comparison: c } = saved;
  if (!e || !c) return [];
  const unsaved = JSON.stringify(saved.intent) !== JSON.stringify(draft);
  const after = (value) => unsaved ? 'Save changes to load the new comparison' : value;
  const branch = String(e.destinationRef?.ref ?? '').replace(/^refs\/heads\//, '');
  const commits = (list) => list.map(rcShort).join(', ');
  const rows = [changeRow(`Branch ${branch} in ${e.destination?.full_name}`, `At ${rcShort(e.destinationRef?.sha)}`, after(`At ${rcShort(e.sourceRef?.sha)}, the tip of ${branch} in ${e.source?.full_name}`))];
  if (c.removedCommits?.length) rows.push(changeRow(`Commits only in ${e.destination?.full_name}`, `${rcPlural(c.removedCommits.length, 'commit')}: ${commits(c.removedCommits)}`, after('Removed from the branch'), { tone: 'remove' }));
  if (c.addedCommits?.length) rows.push(changeRow(`Commits from ${e.source?.full_name}`, undefined, after(`${rcPlural(c.addedCommits.length, 'commit')} added: ${commits(c.addedCommits)}`), { absent: 'Not on the branch' }));
  return rows;
}

function variableChanges(req, draft, saved) {
  const selected = String(draft.name).toUpperCase() === saved.name && (draft.env ?? null) === saved.env;
  const what = `Variable ${String(draft.name ?? saved.name).toUpperCase()}${draft.env !== undefined ? ` (environment ${draft.env})` : ''}`;
  if (!selected) return [changeRow(what, undefined, 'Save changes to load the selected variable', { absent: 'Not loaded' })];
  const current = saved.current ? saved.current.value : undefined;
  if (req.type === 'variable.delete') return [changeRow(what, current ?? '(does not exist or is not readable)', removed('Deleted'))];
  return [changeRow(what, current, draft.body ?? '', { absent: 'Does not exist' })];
}

function secretDeleteChanges(req, draft, saved) {
  const selected = String(draft.name).toUpperCase() === saved.name && (draft.app ?? 'actions') === saved.app && (draft.env ?? null) === saved.env;
  const app = rcApps[draft.app ?? 'actions'] ?? String(draft.app);
  const scope = draft.env === undefined ? 'repository scope' : `environment ${draft.env}`;
  const what = `${app} secret ${String(draft.name).toUpperCase()}`;
  if (!selected) return [changeRow(what, undefined, 'Save changes to load the selected secret', { absent: 'Not loaded' })];
  return [changeRow(what, saved.current ? `Exists (${scope}); value hidden` : 'Not found', removed('Deleted; the value cannot be restored'))];
}

// Settings that repo.edit sends to GitHub as they are, other than the ones with their own rows.
const RC_EDIT_OWN_ROWS = ['description', 'add-topic', 'remove-topic', 'default-branch', 'accept-visibility-change-consequences'];
const RC_UNAVAILABLE = 'Unavailable; save or refresh';

/** repo.edit rows: description, visibility and every requested setting (topics and the default branch have their own rows). */
export function repoEditChanges(req, draft = req?.operation?.draft ?? {}) {
  const preview = repoEditPreview(req?.operation?.snapshot, draft);
  if (!preview) return [];
  const { saved } = preview, repo = saved.repository, rows = [];
  const label = (key) => req.operation.spec.fields.find((f) => f.key === key)?.label ?? key;
  if (draft.description !== undefined) rows.push(changeRow('Description', repo.description || undefined, draft.description === '' ? null : draft.description, { absent: 'None' }));
  for (const [key, value] of Object.entries(draft)) {
    if (RC_EDIT_OWN_ROWS.includes(key)) continue;
    const now = key === 'visibility' ? saved.settings?.visibility ?? repo.visibility : saved.settings?.[key];
    // The daemon saves null for a setting GitHub did not return.
    rows.push(changeRow(label(key), now ?? RC_UNAVAILABLE, value, now == null ? { keep: true } : {}));
  }
  return rows;
}

/** True when a requested repo.edit setting has no current value to compare, so approval must wait. */
export function repoEditUnavailable(req, draft = req?.operation?.draft ?? {}) {
  if (req?.type !== 'repo.edit') return false;
  const saved = req.operation?.snapshot?.repoEdit;
  if (!saved?.repository) return false;
  return Object.keys(draft).some((key) => !RC_EDIT_OWN_ROWS.includes(key) && (key === 'visibility' ? (saved.settings?.visibility ?? saved.repository.visibility) == null : saved.settings?.[key] == null));
}

// What an omitted option of these operations means, instead of "Leave unchanged" (rule 5): these are
// parameters of one action, not settings of an existing object.
const RC_UNSET = {
  'pr.merge': { 'match-head-commit': 'Not set by the agent; the merge is pinned to the reviewed head anyway' },
  'secret.delete': { env: 'Repository scope (no environment)' },
  'variable.set': { env: 'Repository scope (no environment)' },
  'variable.delete': { env: 'Repository scope (no environment)' },
  'repo.sync': { branch: 'The source repository\u2019s default branch' },
  'workflow.run': { ref: 'The repository\u2019s default branch', inputs: 'No inputs; the workflow defaults apply' },
  'run.rerun': { job: 'Not set' },
  'cache.delete': { cache: 'Not set', ref: 'Any branch or tag' },
  'issue.develop': { base: 'The repository\u2019s default branch' },
  'repo.deploy-key.add': { title: 'No title' },
  'label.clone': { edits: 'No per-label edits' },
};
export function optionUnsetText(type, key, req = null, draft = req?.operation?.draft ?? {}) {
  if (key === 'latest' && req) return rcLatest(req, draft).unset;
  return RC_UNSET[type]?.[key] ?? null;
}

/** Display text of a choice value where GitHub's own name differs from the stored value. */
export function repoChoiceText(type, key, value) {
  if (key === 'app' && ['secret.delete'].includes(type)) return rcApps[value] ?? value;
  return value;
}

const rcSize = (bytes) => typeof bytes !== 'number' ? 'size unknown' : bytes < 1000 ? `${bytes} bytes` : bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
const rcReleaseState = (release) => release.draft ? 'Draft (not public)' : release.prerelease ? 'Published as a pre-release' : 'Published';

/**
 * What a release request does to the repository's "Latest" release: `row` for the changes table (null
 * when it does not touch it) and `unset`, what leaving "Mark latest" out means. GitHub documents that a
 * newly published release becomes the latest unless make_latest says otherwise, and that a draft or a
 * pre-release cannot be the latest.
 */
function rcLatest(req, draft) {
  const release = req.type === 'release.edit' ? req.operation?.snapshot?.release : null;
  if (req.type !== 'release.create' && !release) return { row: null, unset: null };
  const after = (key) => Object.hasOwn(draft, key) ? draft[key] === true : release?.[key] === true;
  const barred = after('draft') ? 'a draft' : after('prerelease') ? 'a pre-release' : null;
  if (barred) {
    // A published release that becomes a draft or pre-release stops being the latest, if it was.
    const named = draft.latest !== undefined || (release && !release.draft && !release.prerelease);
    return { row: named ? `Not this release: ${barred} cannot be the latest` : null, unset: `Not set: ${barred} cannot be the latest release` };
  }
  if (draft.latest === 'true') return { row: 'This release', unset: null };
  if (draft.latest === 'false') return { row: 'Not this release', unset: null };
  if (draft.latest === 'legacy') return { row: 'Chosen by GitHub from the creation dates and version numbers', unset: null };
  if (!release || release.draft) return { row: 'This release: GitHub\u2019s default for a newly published release', unset: 'Not set: GitHub makes this release the latest' };
  if (release.prerelease) return { row: 'Possibly this release: GitHub decides when it stops being a pre-release', unset: 'Not set: GitHub may make this release the latest' };
  return { row: null, unset: 'Leave unchanged' };
}
/** The "Latest release" row. The daemon does not read which release is the latest now. */
const rcLatestRows = (req, draft) => {
  const { row } = rcLatest(req, draft);
  return row ? [changeRow('Latest release', undefined, row, { absent: 'Not checked', tone: 'edit' })] : [];
};

function releaseChanges(req, draft, snap) {
  const tag = String(req.operation.target), release = snap.release;
  if (req.type === 'release.delete') {
    if (!release) return [];
    const assets = snap.assets ?? release.assets ?? [];
    const rows = [changeRow(`Release ${tag}`, `${release.name || tag}, ${rcPlural(assets.length, 'asset')}`, removed('Deleted'))];
    if (draft['cleanup-tag'] === true && snap.tag) rows.push(changeRow(`Tag ${tag}`, `At ${rcShort(snap.tag.commit ?? snap.tag.sha)}`, removed('Deleted')));
    return rows;
  }
  if (req.type === 'release.delete-asset') {
    const asset = snap.asset;
    if (!asset) return [];
    return [changeRow(`Asset ${draft.name ?? asset.name} on release ${tag}`, draft.name === asset.name ? `${asset.name}, ${rcSize(asset.size)}` : 'Save changes to load the selected asset', removed('Deleted'))];
  }
  if (req.type === 'release.create') {
    const after = { ...draft, prerelease: draft.prerelease === true, draft: draft.draft === true };
    const rows = [changeRow(`Release ${tag}`, undefined, rcReleaseState(after), { absent: 'Does not exist' })];
    if (!snap.tag) rows.push(changeRow(`Tag ${tag}`, undefined, after.draft ? 'Created when the release is published' : `Created at ${rcShort(snap.target_sha)}`, { absent: 'Does not exist' }));
    return [...rows, ...rcLatestRows(req, draft)];
  }
  if (req.type === 'release.edit' && release) {
    if (!Object.hasOwn(draft, 'draft') && !Object.hasOwn(draft, 'prerelease')) return rcLatestRows(req, draft);
    const after = { ...release, ...(Object.hasOwn(draft, 'draft') ? { draft: draft.draft === true } : {}), ...(Object.hasOwn(draft, 'prerelease') ? { prerelease: draft.prerelease === true } : {}) };
    return [changeRow('Release state', rcReleaseState(release), rcReleaseState(after)), ...rcLatestRows(req, draft)];
  }
  return [];
}

/** The approve button's words where the options decide what runs (rule 4), or null for the default. */
export function approveLabelFor(req, draft = req?.operation?.draft ?? {}) {
  const snap = req?.operation?.snapshot ?? {};
  if (req?.type === 'release.create') return draft.draft === true ? 'Approve: create draft release' : 'Approve: create and publish release';
  if (req?.type === 'release.edit' && snap.release?.draft && draft.draft === false) return 'Approve: publish release';
  if (req?.type === 'release.upload' && (req.operation?.releaseUpload?.items ?? []).some((item) => item?.old)) return 'Approve: replace and upload assets';
  return null;
}

/** Sidebar fields that pick what a destructive request acts on; shown behind "Change target" (rule 6). */
export function targetFieldKeys(type) {
  return { 'pr.review-dismiss': ['review'], 'pr.review-discard': ['review'], 'pr.review-comment-delete': ['comment'], 'stack.merge': ['pulls'], 'repo.sync': ['destination', 'source', 'branch'], 'release.delete-asset': ['name'], 'secret.delete': ['name', 'app', 'env'], 'variable.delete': ['name', 'env'], 'repo.autolink.delete': ['id'], 'repo.deploy-key.delete': ['id'], 'run.delete': ['run-id'] }[type] ?? [];
}

// The confirmation is typed by the human beside Approve; the hint says only what to type.
registerScreen('repo.delete', { fields: { confirm: { hint: 'Type the repository name exactly as shown to enable Approve.' } } });

// The asset deletion states what is lost (F2); the generic sentence names no asset.
registerScreen('release.delete-asset', { notice: (req, draft) => {
  const asset = req.operation?.snapshot?.asset, name = draft?.name ?? asset?.name;
  if (!name) return 'Deletes the release asset. This cannot be undone.';
  return `Deletes ${name}${asset && asset.name === name ? ` (${rcSize(asset.size)})` : ''} from release ${req.operation.target}. Its download link stops working. This cannot be undone.`;
} });

const rcLabelText = (label) => `${label.name}, color #${label.color}${label.description ? `, ${label.description}` : ''}`;

/** Rows for label and milestone requests; their previews below show the complete objects. */
export function labelMilestoneChanges(req, draft = req?.operation?.draft ?? {}) {
  const snap = req?.operation?.snapshot ?? {}, label = snap.label, milestone = snap.milestone;
  switch (req?.type) {
    case 'label.create': {
      const updating = snap.labelCreate?.action === 'update' && label;
      const name = draft.name ?? req.operation.target;
      const after = { name: updating ? label.name : name, color: draft.color ?? label?.color, description: draft.description ?? (updating ? label.description : '') };
      return updating
        ? [changeRow(`Label ${label.name}`, rcLabelText(label), `Updated: ${rcLabelText(after)}`, { tone: 'edit' })]
        : [changeRow(`Label ${name}`, undefined, `Created: ${rcLabelText(after)}`, { absent: 'Does not exist' })];
    }
    case 'label.edit': {
      if (!label) return [];
      return [['name', 'Name'], ['color', 'Color'], ['description', 'Description']].filter(([key]) => Object.hasOwn(draft, key))
        .map(([key, what]) => changeRow(what, key === 'color' ? `#${label.color}` : label[key] || undefined, key === 'color' ? `#${draft.color}` : draft[key] === '' ? null : draft[key]));
    }
    case 'label.delete':
      return label ? [changeRow(`Label ${label.name}`, rcLabelText(label), removed('Deleted, and removed from every issue and pull request that has it'))] : [];
    case 'milestone.create':
      return [changeRow(`Milestone ${draft.title ?? ''}`, undefined, `Created, open${draft['due-on'] ? `, due ${draft['due-on']}` : ', no due date'}`, { absent: 'Does not exist' })];
    case 'milestone.edit': {
      if (!milestone) return [];
      const rows = [];
      if (Object.hasOwn(draft, 'title')) rows.push(changeRow('Title', milestone.title, draft.title));
      // The description editor below compares the full text; the table names the change in one line.
      if (Object.hasOwn(draft, 'body') && (draft.body ?? '') !== (milestone.description ?? '')) rows.push(changeRow('Description', milestone.description ? 'Current text' : undefined, draft.body === '' ? null : 'Changed, compared below', { absent: 'None', tone: draft.body === '' ? undefined : 'edit' }));
      if (Object.hasOwn(draft, 'due-on')) rows.push(changeRow('Due date', milestone.due_on ?? undefined, draft['due-on'] === '' ? null : draft['due-on'], { absent: 'No due date' }));
      return rows;
    }
    case 'milestone.close': case 'milestone.reopen':
      return milestone ? [changeRow(`Milestone ${milestone.title}`, milestone.state, req.type === 'milestone.close' ? 'closed' : 'open', { keep: true, tone: 'edit' })] : [];
    case 'milestone.delete': {
      if (!milestone) return [];
      const open = milestone.open_issues, closed = milestone.closed_issues;
      const counted = Number.isSafeInteger(open) && Number.isSafeInteger(closed);
      const items = counted ? rcPlural(open + closed, 'issue or pull request', 'issues and pull requests') : 'its issues and pull requests';
      return [changeRow(`Milestone ${milestone.title}`, `${milestone.state}${counted ? `, used by ${items} (${closed} closed, ${open} open)` : ''}`, removed(`Deleted; ${counted ? `the ${items}` : items} lose the milestone and keep their state`))];
    }
    default: return [];
  }
}
