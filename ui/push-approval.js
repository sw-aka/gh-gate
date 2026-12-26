// "Also approve automatically from now on" beside the Approve button of a pending branch push: the
// choices the daemon accepts as `pushGrant`, one
// sentence saying what they allow and the repository's saved rules. The daemon takes every branch
// name from the reviewed push.
import { isolatedText } from './names.js';
import { noPushRules, rulesList } from './push-rules.js';

const PUSH_LASTS = { 1: 'for 1 hour', 24: 'for 24 hours', '': 'until you remove the rule' };

export function createPushApproval({ h, request, api, onChange }) {
  const req = request();
  const branch = String(req.operation.snapshot.ref).slice('refs/heads/'.length);
  // Read each time: a Refresh can report another default branch.
  const defaultName = () => { const name = request().operation.snapshot.default_branch; return typeof name === 'string' && name ? name : null; };
  const prefix = branch.includes('/') ? `${branch.split('/')[0]}/` : null;
  const shown = isolatedText(branch), shownPrefix = prefix && isolatedText(`${prefix}*`);
  let catalog = null, failed = false, locked = false, excludeDefault = true;

  const select = (name, id, choices) => {
    const element = h('select', { name, id, class: 'form-select' }, choices.map(([value, text]) => h('option', { value, text })));
    element.addEventListener('change', () => changed());
    return element;
  };
  const scope = select('pushScope', 'gg-push-scope', [['none', 'Just this push'], ['branch', `Pushes to this branch (${shown})`],
    ...(prefix ? [['pattern', `Pushes to ${shownPrefix}`]] : []), ['existing', 'Pushes to existing branches'], ['all', 'Pushes to new and existing branches']]);
  const hours = select('pushHours', 'gg-push-hours', [['1', '1 hour'], ['24', '24 hours'], ['', 'Until removed']]);
  hours.value = '24';
  const force = h('input', { type: 'checkbox', name: 'pushForce', onchange: () => changed() });
  const except = h('input', { type: 'checkbox', name: 'pushExcludeDefault', onchange: () => { excludeDefault = except.checked; changed(); } });

  /** The choice as it would be sent, and what it covers. */
  function choice() {
    const value = scope.value, defaultBranch = defaultName();
    // "This branch" on the default branch cannot also leave the default branch out.
    const onDefault = value === 'branch' && branch === defaultBranch;
    const excluded = !onDefault && excludeDefault;
    const includesDefault = !excluded && (value === 'existing' || value === 'all' || onDefault
      || (value === 'pattern' && !!defaultBranch?.startsWith(prefix)));
    return { scope: value, force: force.checked, excludeDefault: excluded, onDefault, includesDefault, hours: hours.value === '' ? null : Number(hours.value),
      defaultName: defaultBranch && isolatedText(defaultBranch) };
  }
  function sentence(c) {
    const what = c.scope === 'branch' ? `create or update the branch ${shown}` : c.scope === 'pattern' ? `create or update any branch matching ${shownPrefix}`
      : c.scope === 'existing' ? 'update any existing branch' : 'create or update any branch';
    const tail = c.excludeDefault ? ', except the default branch' : c.includesDefault ? `, including the default branch${c.defaultName ? ` ${c.defaultName}` : ''}` : '';
    // A default branch is force pushed only by a rule that writes its name out.
    const kept = c.force && c.includesDefault && !c.onDefault ? ' The default branch is never force pushed by this choice.' : '';
    return `From now on, ${PUSH_LASTS[hours.value]}, pushes that ${what}${c.force ? ', force pushes included,' : ''} run without asking you${tail}.${c.force ? kept : ' Force pushes still ask.'}`;
  }
  function warnings(c) {
    if (c.scope === 'none') return [];
    const name = c.defaultName ? ` ${c.defaultName}` : '';
    const forcedDefault = c.force && c.onDefault;
    return [
      forcedDefault ? `Allows force pushes to the default branch${name} without asking you. Commits on GitHub can be lost.`
        : c.force ? 'Allows force pushes without asking you: commits on GitHub can be lost.' : null,
      c.includesDefault && !forcedDefault ? `Allows pushes to the default branch${name} without asking you.` : null,
    ].filter(Boolean);
  }

  const options = h('div', { 'data-push-options': '', class: 'gg-push-options' },
    h('label', { class: 'gg-rule-choice' }, force, h('span', { text: 'Include force pushes' })),
    h('label', { class: 'gg-rule-choice' }, except, h('span', { text: 'Except the default branch' })),
    h('span', { class: 'gg-push-lasts' }, h('label', { for: hours.id, class: 'text-bold mr-2', text: 'For' }), hours));
  const stated = h('p', { class: 'mb-2', 'data-push-sentence': '' });
  const unknown = h('p', { class: 'flash flash-warn mb-2' });
  const warning = h('div', { class: 'flash flash-error mb-2', role: 'alert', 'data-push-warning': '' });
  const note = h('p', { class: 'f6 color-fg-muted mb-2', role: 'status' });
  const existing = h('div');
  const element = h('section', { class: 'gg-push-approval', 'aria-label': 'Automatic approval after this push' },
    h('div', { class: 'gg-push-scope mb-2' }, h('label', { for: scope.id, class: 'text-bold', text: 'Also approve automatically from now on' }), scope),
    options, stated, unknown, warning, note, existing);

  function update() {
    const c = choice(), on = c.scope !== 'none';
    scope.disabled = locked || !catalog;
    force.disabled = hours.disabled = locked;
    except.disabled = locked || c.onDefault;
    except.checked = c.excludeDefault;
    options.hidden = stated.hidden = !on;
    stated.textContent = on ? sentence(c) : '';
    unknown.hidden = !on || !!c.defaultName;
    unknown.textContent = unknown.hidden ? '' : `GitHub did not report the default branch, so force pushes would not be covered${c.excludeDefault ? ', and with “Except the default branch” this rule would cover nothing' : ''}.`;
    const lines = warnings(c), text = lines.join(' ');
    warning.hidden = !text;
    // Rewritten only when it changes, so the alert is not announced again on every redraw.
    if (warning.textContent !== text) warning.textContent = text;
    note.hidden = !failed;
    note.textContent = failed ? 'The automatic approval rules could not be read, so only this push can be approved.' : '';
  }
  function changed() { update(); onChange(); }

  function drawExisting() {
    if (!catalog) { existing.replaceChildren(); return; }
    const rule = catalog.rules.find((entry) => entry.repo === req.repo.toLowerCase());
    const pushes = rule?.pushGrants ?? [], open = existing.querySelector('details')?.open ?? false;
    existing.replaceChildren(h('details', { class: 'f6', open, 'data-existing-rules': '' },
      h('summary', { text: `Rules already saved for ${req.repo}: ${pushes.length ? `${pushes.length} push rule${pushes.length === 1 ? '' : 's'}` : 'no push rules'}` }),
      h('div', { class: 'mt-2' }, rulesList(h, { operations: [], pushGrants: pushes }, catalog, noPushRules(rule?.operations ?? [])))));
  }

  /** Reads the rules again; true when they changed since they were last shown. */
  async function reload() {
    const before = catalog?.revision;
    try { catalog = await api('GET', '/api/automatic-approvals'); failed = false; }
    catch { catalog = null; failed = true; scope.value = 'none'; }
    drawExisting(); changed();
    return !!catalog && before !== undefined && before !== catalog.revision;
  }

  update();
  void reload();
  return {
    element,
    reload,
    setLocked(next) { locked = next; update(); },
    dangerous: () => warnings(choice()).length > 0,
    /** The extra keys of the approve request; none for "Just this push". */
    body() {
      const c = choice();
      return c.scope === 'none' || !catalog ? {} : { pushGrant: { scope: c.scope, force: c.force, excludeDefault: c.excludeDefault, hours: c.hours }, policyRevision: catalog.revision };
    },
    /** The Approve button's text with what will also be allowed. */
    label(base) {
      const c = choice();
      if (c.scope === 'none') return base;
      const target = c.scope === 'branch' ? shown : c.scope === 'pattern' ? shownPrefix : c.scope === 'existing' ? 'existing branches' : 'all branches';
      const including = c.includesDefault && !c.onDefault && c.defaultName ? `, including ${c.defaultName}` : '';
      return `${base} and allow future pushes${c.force ? ' and force pushes' : ''} to ${target}${including}`;
    },
  };
}
