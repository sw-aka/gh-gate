import { actionFlagSpecs } from './actions.ts';
import { OPERATIONS } from '../shared/operations.ts';
import { nativeCommandSpellings, NATIVE_LOCAL_COMMANDS, NATIVE_LOCAL_GROUPS, NATIVE_READ_COMMANDS } from '../shared/native-commands.ts';
import { projectFlagSpecs } from './projects.ts';
import { SECRET_SET_ENABLED } from '../shared/secret-input.ts';

export interface FlagSpec { long: string; short?: string; kind: 'string' | 'list' | 'array' | 'bool' }

const TEMPLATE_FLAGS: FlagSpec[] = [{ long: 'template', short: 'T', kind: 'string' }, { long: 'template-values', kind: 'string' }, { long: 'template-values-file', kind: 'string' }];

const PR_CREATE_FLAGS: FlagSpec[] = [
  ...TEMPLATE_FLAGS,
  { long: 'title', short: 't', kind: 'string' },
  { long: 'body', short: 'b', kind: 'string' },
  { long: 'body-file', short: 'F', kind: 'string' },
  { long: 'base', short: 'B', kind: 'string' },
  { long: 'head', short: 'H', kind: 'string' },
  { long: 'head-repo', kind: 'string' },
  { long: 'no-maintainer-edit', kind: 'bool' },
  { long: 'draft', short: 'd', kind: 'bool' },
  { long: 'reviewer', short: 'r', kind: 'list' },
  { long: 'assignee', short: 'a', kind: 'list' },
  { long: 'label', short: 'l', kind: 'list' },
  { long: 'milestone', short: 'm', kind: 'string' },
  { long: 'project', short: 'p', kind: 'list' },
  { long: 'repo', short: 'R', kind: 'string' },
  { long: 'fill', short: 'f', kind: 'bool' },
  { long: 'fill-first', kind: 'bool' },
  { long: 'fill-verbose', kind: 'bool' },
  { long: 'json', kind: 'bool' },
  { long: 'no-wait', kind: 'bool' },
  { long: 'dry-run', kind: 'bool' },
  { long: 'help', short: 'h', kind: 'bool' },
];

/** Mirrors gh repo create; -h is --homepage there, so help has no short alias. */
const REPO_CREATE_FLAGS: FlagSpec[] = [
  { long: 'public', kind: 'bool' }, { long: 'private', kind: 'bool' }, { long: 'internal', kind: 'bool' },
  { long: 'description', short: 'd', kind: 'string' }, { long: 'homepage', short: 'h', kind: 'string' },
  { long: 'add-readme', kind: 'bool' }, { long: 'gitignore', short: 'g', kind: 'string' }, { long: 'license', short: 'l', kind: 'string' },
  { long: 'disable-issues', kind: 'bool' }, { long: 'disable-wiki', kind: 'bool' },
  { long: 'template', short: 'p', kind: 'string' }, { long: 'include-all-branches', kind: 'bool' },
  ...['help', 'no-wait', 'dry-run', 'json'].map((long): FlagSpec => ({ long, kind: 'bool' })),
];

/** Mirrors the supported subset of gh repo edit; -h is --homepage there, so help has no short alias. */
const REPO_EDIT_FLAGS: FlagSpec[] = [
  { long: 'description', short: 'd', kind: 'string' }, { long: 'add-topic', kind: 'list' }, { long: 'remove-topic', kind: 'list' },
  ...OPERATIONS['repo.edit'].fields.filter(f => !['description', 'add-topic', 'remove-topic', 'default-branch'].includes(f.key)).map((f): FlagSpec => ({ long: f.key, ...(f.key === 'homepage' ? { short: 'h' } : {}), kind: f.kind === 'boolean' ? 'bool' : 'string' })),
  { long: 'default-branch', kind: 'string' }, { long: 'repo', short: 'R', kind: 'string' },
  ...['help', 'no-wait', 'dry-run', 'json'].map((long): FlagSpec => ({ long, kind: 'bool' })),
];

const boolFlags = (...names: string[]): FlagSpec[] => names.map(long => ({ long, ...(long === 'help' ? { short: 'h' } : {}), kind: 'bool' }));
const repoFlag: FlagSpec = { long: 'repo', short: 'R', kind: 'string' };
const common = () => [repoFlag, ...boolFlags('help', 'no-wait', 'dry-run', 'json')];

/** Parser definitions and native completion hints. Native arguments go to gh unchanged. No I/O. */
export function cliFlagSpecs(command: string): FlagSpec[] {
  if (command === 'skill.publish') return ['dry-run', 'fix', 'help'].map(long => ({ long, kind: 'bool' }));
  // Verified against installed gh 2.102.0 help and the checked-in baseline.
  // --help has no -h alias in these commands. Git clone flags after -- belong to git.
  if (command === 'repo.clone') return [{ long: 'no-upstream', kind: 'bool' }, { long: 'upstream-remote-name', short: 'u', kind: 'string' }, { long: 'help', kind: 'bool' }];
  if (command === 'repo.set-default') return [{ long: 'unset', short: 'u', kind: 'bool' }, { long: 'view', short: 'v', kind: 'bool' }, { long: 'help', kind: 'bool' }];
  if (command === 'pr.checkout' || command === 'pr.co') return [
    { long: 'branch', short: 'b', kind: 'string' }, { long: 'detach', kind: 'bool' }, { long: 'force', short: 'f', kind: 'bool' },
    { long: 'recurse-submodules', kind: 'bool' }, { long: 'worktree', kind: 'string' }, repoFlag, { long: 'help', kind: 'bool' },
  ];
  const actions = actionFlagSpecs(command);
  if (actions) return actions;
  if (command === 'pr.create') return PR_CREATE_FLAGS;
  if (command === 'repo.create') return REPO_CREATE_FLAGS;
  if (command === 'repo.edit') return REPO_EDIT_FLAGS;
  if (command === 'repo.fork') return [...common(), ...['org', 'owner', 'fork-name', 'remote-name'].map(long => ({ long, kind: 'string' as const })), ...boolFlags('clone', 'remote', 'default-branch-only')];
  if (command === 'issue.develop') return [...common(), { long: 'name', short: 'n', kind: 'string' }, { long: 'base', short: 'b', kind: 'string' }, { long: 'branch-repo', kind: 'string' }, { long: 'checkout', short: 'c', kind: 'bool' }, { long: 'list', short: 'l', kind: 'bool' }, { long: 'worktree', kind: 'string' }];
  if (command === 'repo.sync') return [...common(), { long: 'source', short: 's', kind: 'string' }, { long: 'branch', short: 'b', kind: 'string' }, { long: 'force', kind: 'bool' }];
  if (command === 'git.push' || command === 'tag.push') return [repoFlag,
    ...(command === 'git.push' ? [{ long: 'set-upstream', short: 'u', kind: 'bool' } satisfies FlagSpec] : []),
    ...boolFlags('force-with-lease', 'help', 'no-wait', 'dry-run', 'json')];
  if (command.startsWith('project.')) return projectFlagSpecs(command);
  if (command === 'release.delete') return [...common(), ...boolFlags('cleanup-tag'), { long: 'yes', short: 'y', kind: 'bool' }];
  if (command === 'release.upload') return [...common(), ...boolFlags('clobber')];
  if (['repo.archive', 'repo.unarchive', 'repo.delete', 'repo.rename', 'repo.autolink.delete'].includes(command)) return [...common(), { long: 'yes', short: 'y', kind: 'bool' }];
  if (command === 'repo.autolink.create') return [...common(), { long: 'numeric', short: 'n', kind: 'bool' }];
  if (command === 'repo.deploy-key.add') return [...common(), { long: 'title', short: 't', kind: 'string' }, { long: 'allow-write', short: 'w', kind: 'bool' }];
  if (command === 'repo.deploy-key.delete') return common();

  if (command === 'secret.set') return SECRET_SET_ENABLED ? [...common(),
    { long: 'body', short: 'b', kind: 'string' }, { long: 'env', short: 'e', kind: 'string' }, { long: 'app', short: 'a', kind: 'string' }] : [];
  if (command === 'secret.delete') return [...common(), { long: 'env', short: 'e', kind: 'string' }, { long: 'app', short: 'a', kind: 'string' }];
  if (command === 'variable.set' || command === 'variable.delete') return [
    { long: 'env', short: 'e', kind: 'string' }, ...(command === 'variable.set' ? [{ long: 'body', short: 'b', kind: 'string' } as FlagSpec, { long: 'body-file', short: 'F', kind: 'string' } as FlagSpec] : []), ...common()];
  if (command === 'stack.create' || command === 'stack.sync') return [{ long: 'file', kind: 'string' }, repoFlag, ...boolFlags('force-with-lease', 'help', 'no-wait', 'dry-run', 'json')];
  if (command === 'templates') return [repoFlag, ...boolFlags('help')];
  if (command === 'stack.view') return [repoFlag, ...boolFlags('json', 'help')];
  if (command === 'pr.links') return [repoFlag, ...boolFlags('json', 'help')];
  if (command === 'test') return boolFlags('json', 'no-wait', 'help');
  if (command === 'doctor') return boolFlags('json', 'help');
  if (command === 'status') return boolFlags('wait', 'json', 'help');
  // recover deliberately has no -h alias in the current CLI.
  if (command === 'recover') return [{ long: 'prepare', kind: 'string' }, ...['json', 'no-wait', 'help'].map((long): FlagSpec => ({ long, kind: 'bool' }))];
  if (command === 'capabilities') return boolFlags('json', 'daemon', 'help');
  if (command === 'approvals' || command === 'list') return [repoFlag, ...boolFlags('json', 'help')];
  if (command === 'approvals.request') return [repoFlag, { long: 'allow', kind: 'list' }, { long: 'revoke', kind: 'list' }, { long: 'allow-push', kind: 'array' },
    { long: 'revoke-push', kind: 'list' }, { long: 'reason', kind: 'string' }, ...boolFlags('json', 'help', 'no-wait', 'dry-run')];
  if (command === 'api' || command === 'repo.read') return [{ long: 'jq', short: 'q', kind: 'string' }, ...boolFlags('paginate', 'no-wait', 'dry-run', 'help')];
  if (command === 'fetch' || command === 'repo.fetch') return [repoFlag, { long: 'apply', kind: 'string' }, ...boolFlags('tags', 'no-tags', 'prune', 'help', 'no-wait', 'dry-run', 'json')];
  if (command === 'pull') return [repoFlag, ...boolFlags('ff-only', 'ff', 'no-ff', 'rebase', 'help', 'dry-run', 'json')];
  if (command === 'clone') return boolFlags('help', 'dry-run', 'json');
  if (command === 'completion') return [{ long: 'shell', short: 's', kind: 'string' }, ...boolFlags('help')];
  if (command === '') return boolFlags('help');
  const spec = OPERATIONS[command];
  if (!spec) return [];
  const short: Record<string, string> = { title: 't', body: 'b', label: 'l', assignee: 'a', milestone: 'm', project: 'p' };
  const flags: FlagSpec[] = spec.fields.filter(f => command !== 'label.create' || f.key !== 'name').map(f => ({ long: f.key, short: short[f.key], kind: f.kind === 'boolean' ? 'bool' : f.kind === 'list' ? 'list' : 'string' }));
  flags.push({ long: 'body-file', short: 'F', kind: 'string' }, ...common());
  if (['issue.comment', 'pr.comment'].includes(command)) flags.push(...boolFlags('edit-last', 'delete-last', 'create-if-none', 'yes'));
  if (command === 'issue.create') flags.push(...TEMPLATE_FLAGS);
  if (command === 'issue.close') flags.push({ long: 'duplicate-of', kind: 'string' });
  if (command === 'pr.review-start') flags.push({ long: 'comments-file', kind: 'string' });
  if (['issue.close', 'pr.close', 'issue.reopen', 'pr.reopen'].includes(command)) flags.find((f) => f.long === 'comment')!.short = 'c';
  if (command === 'pr.review') flags.push(...['approve', 'comment', 'request-changes'].map((long, i): FlagSpec => ({ long, short: ['a', 'c', 'r'][i], kind: 'bool' })));
  if (command === 'pr.ready') flags.push(...boolFlags('undo'));
  if (command === 'issue.delete') flags.push({ long: 'yes', short: 'y', kind: 'bool' });
  if (command.startsWith('discussion.') && flags.some(f => f.long === 'category')) flags.find(f => f.long === 'category')!.short = 'c';
  if (['issue.close', 'issue.lock', 'pr.lock'].includes(command)) flags.find(f => f.long === 'reason')!.short = 'r';
  if (command === 'pr.edit') flags.find(f => f.long === 'base')!.short = 'B';
  if (command === 'pr.merge') {
    flags.push(...['merge', 'squash', 'rebase'].map((long, i): FlagSpec => ({ long, short: ['m', 's', 'r'][i], kind: 'bool' })));
    flags.find(f => f.long === 'subject')!.short = 't';
  }
  if (command === 'stack.merge') flags.push({ long: 'messages-file', kind: 'string' });
  if (command.startsWith('label.')) {
    for (const [key, alias] of [['color', 'c'], ['description', 'd'], ['name', 'n'], ['force', 'f']]) { const flag = flags.find(f => f.long === key); if (flag) flag.short = alias; }
  }
  if (['label.delete', 'release.delete', 'release.delete-asset'].includes(command)) flags.push({ long: 'yes', short: 'y', kind: 'bool' });
  if (command.startsWith('release.')) {
    for (const [key, alias] of [['draft', 'd'], ['prerelease', 'p']]) { const flag = flags.find(f => f.long === key); if (flag) flag.short = alias; }
    const latest = flags.find(f => f.long === 'latest'); if (latest) latest.kind = 'bool';
    const bodyFile = flags.find(f => f.long === 'body-file'); if (bodyFile) delete bodyFile.short;
    if (['release.create', 'release.edit'].includes(command)) flags.push({ long: 'notes', short: 'n', kind: 'string' }, { long: 'notes-file', short: 'F', kind: 'string' });
  }
  return flags;
}

interface CompletionNode { flags: FlagSpec[]; suggestions: FlagSpec[]; children: string[]; leaf: boolean }

// Command names only, checked against gh 2.102.0. These groups already forward
// to caller gh. Do not inspect installed extensions/aliases or parse their
// opaque arguments with gate flag definitions.
const NATIVE_GROUP_CHILDREN: Record<typeof NATIVE_LOCAL_GROUPS[number], string[]> = {
  auth: ['login', 'logout', 'refresh', 'setup-git', 'status', 'switch', 'token'],
  config: ['clear-cache', 'get', 'list', 'set'],
  alias: ['delete', 'import', 'list', 'set'],
  extension: ['browse', 'create', 'exec', 'install', 'list', 'remove', 'search', 'upgrade'],
};

function completionNodes(): Map<string, CompletionNode> {
  const nodes = new Map<string, CompletionNode>();
  const add = (path: string[], key: string, leaf = true) => {
    for (let i = 0; i <= path.length; i++) {
      const name = path.slice(0, i).join(' ');
      if (!nodes.has(name)) nodes.set(name, { flags: [], suggestions: [], children: [], leaf: false });
      if (i < path.length && !nodes.get(name)!.children.includes(path[i])) nodes.get(name)!.children.push(path[i]);
    }
    const flags = cliFlagSpecs(key), fields = OPERATIONS[key]?.fields;
    const suggestions = flags.filter(f => !(key === 'pr.create' && f.long === 'project') &&
      !(key === 'tag.push' && f.long === 'force-with-lease') &&
      !(fields && !fields.some(f => f.key === 'body') && ['body-file', 'notes', 'notes-file'].includes(f.long)));
    Object.assign(nodes.get(path.join(' '))!, { flags, suggestions, leaf });
  };
  add([], '', false);
  if (SECRET_SET_ENABLED) add(['secret', 'set'], 'secret.set');
  for (const sub of ['list', 'view', 'field-list', 'item-list']) add(['project', sub], 'project.read');
  for (const key of [...Object.keys(OPERATIONS).filter(k => k !== 'project.read'), 'pr.create']) add(key === 'repo.read' ? ['api'] : key === 'repo.fetch' ? ['fetch'] : key === 'git.push' ? ['push'] : key.split('.'), key);
  for (const helper of ['approvals', 'capabilities', 'test', 'doctor', 'status', 'recover', 'cancel', 'open', 'help', 'version', 'pull', 'clone']) add([helper], helper);
  add(['approvals', 'request'], 'approvals.request');
  for (const command of [...NATIVE_LOCAL_COMMANDS, ...NATIVE_READ_COMMANDS]) {
    const key = (NATIVE_LOCAL_COMMANDS as readonly string[]).includes(command) ? command.replaceAll(' ', '.') : 'native.opaque';
    for (const spelling of nativeCommandSpellings(command)) add(spelling.split(' '), key);
  }
  for (const group of ['skill', 'skills']) add([group, 'publish'], 'skill.publish');
  for (const group of NATIVE_LOCAL_GROUPS) {
    for (const sub of NATIVE_GROUP_CHILDREN[group]) add([group, sub], 'native.opaque');
  }
  add(['release', 'new'], 'release.create');
  add(['companion'], 'companion', false);
  add(['companion', 'serve'], 'companion');
  add(['stack', 'view'], 'stack.view');
  add(['pr', 'links'], 'pr.links');
  add(['templates'], 'templates', false);
  for (const kind of ['issue', 'pr']) add(['templates', kind], 'templates');
  add(['completion'], 'completion', false);
  for (const shell of ['bash', 'zsh']) add(['completion', shell], 'completion.shell');
  return nodes;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const flagNames = (specs: FlagSpec[]) => [...new Set(specs.flatMap(f => [`--${f.long}`, ...(f.short ? [`-${f.short}`] : [])]))];
const array = (values: string[]) => `(${values.map(quote).join(' ')})`;

/** Static script only: completion never executes gh-gate, Git, gh or a shell command. */
export function completionScript(shell: 'bash' | 'zsh'): string {
  const cases = [...completionNodes()].map(([path, node]) => `      ${quote(path)})
        _gg_children=${array(node.children)}
        _gg_flags=${array(flagNames(node.flags))}
        _gg_values=${array(flagNames(node.flags.filter(f => f.kind !== 'bool')))}
        _gg_suggestions=${array(flagNames(node.suggestions))}
        _gg_leaf=${node.leaf ? 1 : 0} ;;`).join('\n');
  const literalWords = `  local -a _gg_words=()
  local _gg_raw_word _gg_plain _gg_pos _gg_state _gg_ch _gg_next
  local _gg_single="'" _gg_double='"' _gg_backslash='\\' _gg_dollar='$' _gg_tick='\`'
  # Shell completion words retain quote/backslash syntax. Decode only literal
  # quoting; never ask the shell to evaluate a word or expand computed text.
  for _gg_raw_word in "\${_gg_raw[@]}"; do
    _gg_plain=''; _gg_state=0
    for ((_gg_pos=0; _gg_pos<\${#_gg_raw_word}; _gg_pos++)); do
      _gg_ch=\${_gg_raw_word:_gg_pos:1}
      if (( _gg_state == 1 )); then
        if [[ "$_gg_ch" == "$_gg_single" ]]; then _gg_state=0; else _gg_plain+="$_gg_ch"; fi
      elif [[ "$_gg_ch" == "$_gg_backslash" ]]; then
        (( _gg_pos + 1 < \${#_gg_raw_word} )) || return 0
        _gg_next=\${_gg_raw_word:_gg_pos+1:1}
        if (( _gg_state == 0 )) || [[ "$_gg_next" == "$_gg_double" || "$_gg_next" == "$_gg_backslash" || "$_gg_next" == "$_gg_dollar" || "$_gg_next" == "$_gg_tick" || "$_gg_next" == $'\\n' ]]; then
          [[ "$_gg_next" == $'\\n' ]] || _gg_plain+="$_gg_next"
          ((_gg_pos+=1))
        else
          _gg_plain+="$_gg_ch"
        fi
      elif [[ "$_gg_ch" == "$_gg_dollar" || "$_gg_ch" == "$_gg_tick" ]]; then
        # Expansions (including ANSI-C quoting) are opaque. Stop rather than
        # mistake a computed flag for an ordinary positional argument.
        return 0
      elif (( _gg_state == 2 )); then
        if [[ "$_gg_ch" == "$_gg_double" ]]; then _gg_state=0; else _gg_plain+="$_gg_ch"; fi
      elif [[ "$_gg_ch" == "$_gg_single" ]]; then
        _gg_state=1
      elif [[ "$_gg_ch" == "$_gg_double" ]]; then
        _gg_state=2
      else
        _gg_plain+="$_gg_ch"
      fi
    done
    _gg_words+=("$_gg_plain")
  done`;
  const bashWords = `  COMPREPLY=()
  local -a _gg_raw=("\${COMP_WORDS[@]:1:COMP_CWORD}")
${literalWords}
  _gg_raw=("\${_gg_words[@]}"); _gg_words=()
  local _gg_part _gg_join=0 _gg_last _gg_replaced_prefix=''
  # Readline may split an unquoted '=' into a separate word. Join those literal
  # pieces so --title=--draft is treated as a value, never a new flag.
  for _gg_part in "\${_gg_raw[@]}"; do
    _gg_last=$((\${#_gg_words[@]} - 1))
    if [[ "$_gg_part" == '=' ]] && (( _gg_last >= 0 )); then
      _gg_replaced_prefix=\${_gg_words[_gg_last]}
      _gg_words[_gg_last]="\${_gg_words[_gg_last]}="; _gg_join=1
    elif (( _gg_join )); then
      _gg_replaced_prefix=\${_gg_words[_gg_last]}
      _gg_words[_gg_last]="\${_gg_words[_gg_last]}$_gg_part"; _gg_join=0
    else
      _gg_replaced_prefix=''
      _gg_words+=("$_gg_part")
    fi
  done`;
  const zshWords = `  setopt localoptions ksharrays
  local -a _gg_raw=("\${words[@]:1:$((CURRENT-1))}")
${literalWords}`;
  return `# gh-gate ${shell} completion: generated from the installed CLI flag definitions.
# Local syntax only. No daemon, credentials, repository inspection or subprocesses.
# Regenerate this file after updating gh-gate.
_gh_gate_complete() {
${shell === 'bash' ? bashWords : zshWords}
  local -a _gg_children _gg_flags _gg_values _gg_suggestions _gg_candidates=()
  local _gg_path='' _gg_expect=0 _gg_shell_set=0 _gg_i _gg_word _gg_flag _gg_name _gg_found _gg_leaf _gg_tail _gg_char _gg_prefix
  # Each iteration loads only the flags for the already recognized command.
  for ((_gg_i=0; _gg_i<\${#_gg_words[@]}; _gg_i++)); do
    case "$_gg_path" in
${cases}
      *) return 0 ;;
    esac
    _gg_word=\${_gg_words[_gg_i]}
    if (( _gg_i == \${#_gg_words[@]} - 1 )); then
      # A shell option cannot be mixed with the legacy positional shell.
      [[ "$_gg_path" == completion && "$_gg_shell_set" == 1 ]] && _gg_children=()
      if (( _gg_expect == 2 )); then
        _gg_children=('bash' 'zsh'); _gg_suggestions=()
      elif (( _gg_expect )); then
        return 0
      elif [[ "$_gg_path" == completion ]]; then
        _gg_prefix=''
        case "$_gg_word" in
          --shell=*) _gg_prefix='--shell=' ;;
          -s=*) _gg_prefix='-s=' ;;
          -s?*) _gg_prefix='-s' ;;
        esac
        if [[ -n "$_gg_prefix" ]]; then
          _gg_children=("\${_gg_prefix}bash" "\${_gg_prefix}zsh"); _gg_suggestions=()
        fi
      fi
      for _gg_name in "\${_gg_children[@]}" "\${_gg_suggestions[@]}"; do
        [[ "$_gg_name" == "$_gg_word"* ]] && _gg_candidates+=("$_gg_name")
      done
${shell === 'bash' ? `      # Bash passes Readline's replacement word as $2. On Bash 3.2 this
      # can be only 'ba' even when COMP_WORDS retains '--shell=ba' whole.
      # It also respects quoted '=' and customized COMP_WORDBREAKS.
      if (( $# >= 2 )); then
        _gg_replaced_prefix=''
        if [[ "$_gg_word" == *"$2" ]]; then _gg_replaced_prefix=\${_gg_word%"$2"}; fi
      fi
      for _gg_name in "\${_gg_candidates[@]}"; do COMPREPLY+=("\${_gg_name#"$_gg_replaced_prefix"}"); done` : '      (( ${#_gg_candidates[@]} )) && compadd -Q -- "${_gg_candidates[@]}"'}
      return 0
    fi
    if (( _gg_expect )); then _gg_expect=0; continue; fi
    [[ "$_gg_word" == '--' ]] && return 0
    if [[ "$_gg_word" == --* ]]; then
      _gg_flag=\${_gg_word%%=*}
      _gg_found=0
      for _gg_name in "\${_gg_flags[@]}"; do [[ "$_gg_name" == "$_gg_flag" ]] && _gg_found=1; done
      (( _gg_found )) || return 0
      [[ "$_gg_path" == completion && "$_gg_flag" == --shell ]] && _gg_shell_set=1
      if [[ "$_gg_word" != *=* ]]; then
        for _gg_name in "\${_gg_values[@]}"; do [[ "$_gg_name" == "$_gg_flag" ]] && _gg_expect=1; done
        [[ "$_gg_path" == completion && "$_gg_flag" == --shell ]] && _gg_expect=2
      fi
      continue
    fi
    if [[ "$_gg_word" == -?* ]]; then
      _gg_flag=\${_gg_word:0:2}
      _gg_found=0
      for _gg_name in "\${_gg_flags[@]}"; do [[ "$_gg_name" == "$_gg_flag" ]] && _gg_found=1; done
      (( _gg_found )) || return 0
      _gg_found=0
      for _gg_name in "\${_gg_values[@]}"; do [[ "$_gg_name" == "$_gg_flag" ]] && _gg_found=1; done
      if (( _gg_found )); then
        [[ "$_gg_path" == completion && "$_gg_flag" == -s ]] && _gg_shell_set=1
        [[ "$_gg_word" == "$_gg_flag" ]] && _gg_expect=1
        [[ "$_gg_path" == completion && "$_gg_word" == -s ]] && _gg_expect=2
      else
        # Recognize boolean bundles; leave mixed value bundles to the user.
        _gg_tail=\${_gg_word:2}
        if [[ -n "$_gg_tail" && "$_gg_word" != *=* && "$_gg_tail" != *[!a-zA-Z]* ]]; then
          while [[ -n "$_gg_tail" ]]; do
            _gg_char="-\${_gg_tail:0:1}"; _gg_tail=\${_gg_tail:1}; _gg_found=0
            for _gg_name in "\${_gg_flags[@]}"; do [[ "$_gg_name" == "$_gg_char" ]] && _gg_found=1; done
            (( _gg_found )) || return 0
            for _gg_name in "\${_gg_values[@]}"; do [[ "$_gg_name" == "$_gg_char" ]] && return 0; done
          done
        fi
      fi
      continue
    fi
    _gg_found=0
    for _gg_name in "\${_gg_children[@]}"; do
      if [[ "$_gg_word" == "$_gg_name" ]]; then
        _gg_path="\${_gg_path:+$_gg_path }$_gg_word"; _gg_found=1; break
      fi
    done
    if (( ! _gg_found && ! _gg_leaf )); then return 0; fi
  done
}
${shell === 'bash' ? 'complete -F _gh_gate_complete gh-gate' : 'compdef _gh_gate_complete gh-gate'}
`;
}
