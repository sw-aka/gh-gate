import { isResolved } from './screen.js';
const reqSettingFields = draft => Object.entries(draft ?? {}).filter(([key]) => !['description', 'add-topic', 'remove-topic', 'default-branch', 'accept-visibility-change-consequences'].includes(key));
/** The visibility acknowledgement key (gh repo edit --accept-visibility-change-consequences). Only a tick saved from the page counts. */
export const REPO_VISIBILITY_ACK = 'accept-visibility-change-consequences';
/** Mirrors changesVisibility in src/shared/repo-edit.ts: an unreadable current visibility counts as a change. */
export function repoEditChangesVisibility(snapshot, draft) {
  return draft?.visibility !== undefined && snapshot?.repoEdit?.settings?.visibility !== draft.visibility;
}
/** What GitHub does for this direction of the change, in plain words (GitHub's "Setting repository visibility" page). */
export function visibilityConsequence(repo, from, to) {
  const name = String(repo);
  if (to === 'public') return `I understand that making ${name} public lets anyone on the internet see its code and its whole commit history, including files that were later deleted, and its GitHub Actions history and logs. Anyone can fork it, and those copies stay public even if it is made private again. GitHub turns its private forks into separate private repositories and disables its push rulesets.`;
  if (to === 'private' && from === 'internal') return `I understand that making ${name} private removes access for enterprise members who are not collaborators. GitHub deletes forks owned by people who lose access, and erases its stars and watchers.`;
  if (to === 'private') return `I understand that making ${name} private hides it from everyone without access. GitHub detaches its public forks, which stay public in their own network, and permanently removes the stars and watchers of people who lose access; they do not come back if it is made public again. Features that need a paid plan for private repositories, such as GitHub Pages or code scanning, may stop working.`;
  if (to === 'internal' && from === 'public') return `I understand that making ${name} internal hides it from the public so that only members of the enterprise can see it. GitHub detaches its public forks, which stay public, and erases its stars and watchers.`;
  if (to === 'internal') return `I understand that making ${name} internal lets every member of the enterprise see its code and its whole commit history.`;
  return `I understand the consequences of changing the visibility of ${name} to ${String(to)}, as GitHub documents them.`;
}
// Passive review of a repository settings edit. The fields are edited in the generic form; this
// panel shows what GitHub has now and what it would hold after approval for the current draft.
const REPO_EDIT_MAX_TOPICS = 20;
/** Deep equality that ignores object key order (a toggled field can come back in a different position). */
function repoEditSame(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => repoEditSame(v, b[i]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && repoEditSame(a[k], b[k]));
}

/** Mirrors repoEditPlan in src/shared/repo-edit.ts: topic additions go at the end, removals drop out. */
export function repoEditPreview(snapshot, draft) {
  const saved = snapshot?.repoEdit;
  if (!saved?.repository || !Array.isArray(saved.topics)) return null;
  const list = (key) => Array.isArray(draft?.[key]) ? draft[key] : [];
  const add = list('add-topic'), remove = list('remove-topic'), from = saved.topics;
  const to = [...from, ...add.filter((t) => !from.includes(t))].filter((t) => !remove.includes(t));
  return { saved, from, to, add, remove, alreadyPresent: add.filter((t) => from.includes(t)), alreadyAbsent: remove.filter((t) => !from.includes(t)) };
}

/** Mirrors repoEditChangesNothing in src/shared/repo-edit.ts. */
export function repoEditChangesNothing(snapshot, draft) {
  const preview = repoEditPreview(snapshot, draft);
  if (!preview) return false;
  const repo = preview.saved.repository;
  const description = draft?.description === undefined ? false : (repo.description ?? '') !== draft.description;
  const branch = draft?.['default-branch'] !== undefined && draft['default-branch'] !== repo.default_branch;
  const settingsChanged = reqSettingFields(draft).some(([key, value]) => preview.saved.settings?.[key] !== value);
  return !description && !branch && !settingsChanged && JSON.stringify(preview.from) === JSON.stringify(preview.to);
}

export function repoEditPanel(req, { h, revealHidden = (value) => [value] }, draft = req?.operation?.draft) {
  if (req?.type !== 'repo.edit') return null;
  const preview = repoEditPreview(req.operation?.snapshot, draft);
  if (!preview) return null;
  const { saved, from, to, alreadyPresent, alreadyAbsent } = preview, repo = saved.repository;
  const dirty = !repoEditSame(draft, req.operation.draft);
  const text = (value) => h('pre', { class: 'gg-pre gg-value-preview' }, ...revealHidden(value === null || value === undefined || value === '' ? '(none)' : String(value)));
  const topicList = (topics, label) => topics.length
    ? h('ul', { class: 'gg-topic-list', 'aria-label': label }, topics.map((t) => h('li', { class: 'Label mr-1 mb-1 d-inline-block' }, ...revealHidden(t))))
    : h('p', { class: 'f6 color-fg-muted', text: '(no topics)' });
  const requestedBranch = draft?.['default-branch'];
  const target = saved.targetBranch, display = saved.display;
  const branchLoaded = requestedBranch !== undefined && target?.name === requestedBranch;
  const pulls = display ? `${display.openPullsTargetingDefault}${display.openPullsAtLeast ? ' or more' : ''}` : 'unknown';
  const settings = reqSettingFields(draft);
  const plainSettings = settings.filter(([key]) => key !== 'visibility').length;
  const changing = [draft?.description !== undefined ? 'the description' : null, preview.add.length || preview.remove.length ? 'topics' : null,
    requestedBranch !== undefined ? 'the default branch' : null, draft?.visibility !== undefined ? 'the visibility' : null,
    plainSettings ? `${plainSettings} setting${plainSettings === 1 ? '' : 's'}` : null].filter(Boolean);
  return h('section', { class: 'Box mb-3 gg-repo-edit', 'aria-label': 'Repository settings context' },
    h('div', { class: 'Box-header' }, h('h2', { class: 'Box-title', text: 'Repository settings' })),
    h('div', { class: 'Box-body' },
      h('p', { text: `Updates ${changing.length ? changing.join(', ').replace(/, ([^,]*)$/, ' and $1') : 'nothing'} of this repository. Everything else stays as it is.` }),
      dirty ? h('p', { class: 'flash flash-warn', text: 'The request has unsaved changes. Save and review them before approving.' }) : null,
      repoEditChangesNothing(req.operation.snapshot, draft) ? h('p', { class: 'flash flash-warn', 'data-repo-edit-noop': '', text: 'This request changes nothing on GitHub. Approving it completes without any write; you may prefer to reject it.' }) : null,
      repoEditChangesVisibility(req.operation.snapshot, draft) ? h('div', { class: 'mb-3', 'data-visibility-warning': '' },
        h('strong', { text: 'Repository visibility change' }),
        h('p', { text: 'Making a repository public exposes its contents and GitHub Actions history and logs. Visibility changes may lose stars and watchers, detach forks from the network, disable push rulesets, and affect access to repository features. Internal visibility requires an eligible enterprise organization. These effects may not be reversible.' }),
        h('a', { href: 'https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility', target: '_blank', rel: 'noopener noreferrer', text: 'Review GitHub’s visibility consequences' })) : null,
      // Each requested setting is a row of "Changes after approval" (repoEditChanges in ui/repo-changes.js).
      h('h3', { class: 'f5 mt-2', text: 'Topics' }),
      h('p', { class: 'f6 color-fg-muted mb-1', text: `Current (${from.length}):` }), topicList(from, 'Current topics'),
      h('p', { class: 'f6 color-fg-muted mb-1', text: `${isResolved(req) ? 'Requested' : 'After approval'} (${to.length} of at most ${REPO_EDIT_MAX_TOPICS}):` }), topicList(to, 'Topics after approval'),
      to.length > REPO_EDIT_MAX_TOPICS ? h('p', { class: 'flash flash-error', text: `GitHub allows at most ${REPO_EDIT_MAX_TOPICS} topics. Remove some before approving.` }) : null,
      alreadyPresent.length ? h('p', { class: 'f6 color-fg-muted' }, 'Already present, nothing to add: ', ...revealHidden(alreadyPresent.join(', '))) : null,
      alreadyAbsent.length ? h('p', { class: 'f6 color-fg-muted' }, 'Not present, nothing to remove: ', ...revealHidden(alreadyAbsent.join(', '))) : null,
      requestedBranch !== undefined ? h('div', { class: 'mt-3', 'data-repo-edit-default-branch': '' },
        h('strong', { text: 'Default branch change' }),
        h('p', { class: 'mb-1' }, 'Current default: ', h('code', { class: 'gg-mono' }, ...revealHidden(String(repo.default_branch))), ' → new default: ', h('code', { class: 'gg-mono' }, ...revealHidden(String(requestedBranch)))),
        !branchLoaded ? h('p', { class: 'mb-1', text: 'Save changes to load the selected branch.' })
          : target.missing ? h('p', { class: 'mb-1 color-fg-danger', text: target.renamed ? 'This branch was renamed on GitHub; the request cannot be approved.' : target.unreadable ? 'This branch could not be read on GitHub; press Refresh.' : 'This branch does not exist on GitHub; the request cannot be approved.' })
          : h('p', { class: 'mb-1' }, 'New default branch tip: ', h('code', { class: 'gg-mono', text: target.sha })),
        h('p', { class: 'mb-1' }, 'Open pull requests targeting ', h('code', { class: 'gg-mono' }, ...revealHidden(String(repo.default_branch))), `: ${pulls}. GitHub does NOT retarget them; they keep that branch as their base.`),
        h('p', { class: 'mb-0', text: 'Clones, new pull requests and the repository home page use the new default branch.' })) : null,
      h('details', { class: 'mt-3' }, h('summary', { class: 'f6', text: 'Technical details' }),
        h('div', { class: 'mt-2 f6' },
          h('p', null, 'Repository ID: ', h('code', { class: 'gg-mono', text: String(repo.id) })),
          saved.actor ? h('p', null, 'GitHub account: ', ...revealHidden(saved.actor.login), ` (ID ${saved.actor.id}). Changing accounts requires a fresh review.`) : null,
          h('p', { class: 'color-fg-muted mb-1', text: 'Description on GitHub (hidden characters are shown as <U+XXXX>):' }), text(repo.description),
          draft?.description !== undefined ? h('div', null, h('p', { class: 'color-fg-muted mb-1', text: 'Description after approval:' }), text(draft.description)) : h('p', { class: 'color-fg-muted', text: 'Description unchanged.' }),
          h('p', { class: 'color-fg-muted', text: 'Approval is bound to the description, topics, default branch and requested settings shown here. If any of them (or the new branch tip) changes on GitHub first, the request goes stale and must be refreshed.' })))));
}
