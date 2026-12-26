// What to say when a command that only passes on to gh stopped for want of a login. gh-gate does not
// imitate gh's output for them: it names the read that gives the same data as JSON.
import { nativeCommandSpellings } from '../shared/native-commands.ts';

type Make = (repo: string, arg: string | undefined) => string;
const api = (resource: string | ((arg: string | undefined) => string), flags = ''): Make => (repo, arg) => {
  const path = `repos/${repo}/${typeof resource === 'string' ? resource : resource(arg)}`.replace(/\/$/, '');
  return `gh-gate api ${/[?&]/.test(path) ? `'${path}'` : path}${flags}`;
};
const number = (arg: string | undefined) => /(?:^#?|\/)(\d+)$/.exec(arg ?? '')?.[1] ?? 'NUMBER';
const plain = (arg: string | undefined, name: string) => arg && /^[\w./@-]+$/.test(arg) && !arg.startsWith('-') ? arg.split('/').map(encodeURIComponent).join('/') : name;

/** Reads with the same data behind gh-gate. Anything not listed has no such read. */
const INSTEAD: Record<string, Make> = {
  'issue list': api('issues?state=open', ' --paginate'), 'issue status': api('issues?state=open', ' --paginate'),
  'issue view': (repo, arg) => `${api((a) => `issues/${number(a)}`)(repo, arg)} (and ${api((a) => `issues/${number(a)}/comments`, ' --paginate')(repo, arg)})`,
  'pr list': api('pulls?state=open', ' --paginate'), 'pr status': api('pulls?state=open', ' --paginate'),
  'pr view': (repo, arg) => `${api((a) => `pulls/${number(a)}`)(repo, arg)} (and ${api((a) => `issues/${number(a)}/comments`, ' --paginate')(repo, arg)})`,
  'pr diff': api((a) => `pulls/${number(a)}/files`, ' --paginate'),
  'pr checkout': (repo) => `gh-gate fetch origin BRANCH, then git switch BRANCH (${api((a) => `pulls/${number(a)}`)(repo, undefined)} names the branch)`,
  'run watch': (repo, arg) => `gh-gate run view ${number(arg)} -R ${repo}`,
  'run download': (repo) => `${api((a) => `actions/runs/${number(a)}/artifacts`)(repo, undefined)} lists them; gh-gate cannot download them`,
  'workflow list': api('actions/workflows'), 'workflow view': api('actions/workflows'), 'cache list': api('actions/caches'),
  'repo view': api(''), 'repo clone': (repo) => `gh-gate clone ${repo}`,
  'repo read-dir': api((a) => `contents/${plain(a, '')}`), 'repo read-file': api((a) => `contents/${plain(a, 'PATH')}`),
  'release list': api('releases'), 'release view': (repo, arg) => arg && !arg.startsWith('-') ? api((a) => `releases/tags/${plain(a, 'TAG')}`)(repo, arg) : api('releases/latest')(repo, arg),
  'release download': (repo) => `${api('releases')(repo, undefined)} lists the files; gh-gate cannot download them`,
  'label list': api('labels', ' --paginate'),
};
INSTEAD['pr co'] = INSTEAD['pr checkout'];

/** gh's options that take a value and can stand before the item: what follows them is no name. */
const VALUE_FLAGS = new Set(['-R', '--repo', '--json', '-q', '--jq', '-t', '--template', '-L', '--limit', '-s', '--state', '-S', '--search', '-l', '--label', '-a', '--assignee', '-A', '--author', '-B', '--base', '-H', '--head', '-m', '--milestone', '--mention', '--app',
  '-b', '--branch', '-r', '--ref', '-w', '--workflow', '-u', '--upstream-remote-name', '--color', '-O', '--output', '-p', '--pattern', '-D', '--dir', '-n', '--name', '-e', '--exclude', '--order', '--sort', '-k', '--key', '-i', '--interval', '-c', '--commit', '--created', '--event', '--user', '-j', '--job', '--attempt', '--archive']);
/** Those that take none in the commands above; any other option makes the rest unclear. */
const SWITCHES = new Set(['--web', '--comments', '-y', '--yaml', '--log', '--log-failed', '--exit-status', '-v', '--verbose', '--name-only', '--patch', '--draft', '-d', '--all', '--detach', '-f', '--force', '--recurse-submodules', '--compact', '--clobber', '--skip-existing', '--exclude-drafts', '--exclude-pre-releases', '--fail-fast', '--conflict-status', '--no-upstream', '--raw']);
const REPO = /^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:|github\.com\/)?([\w-][\w.-]*\/[\w.-]+?)(?:\.git)?\/?$/;
const URL_ITEM = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull|actions\/runs|releases\/tag)\/([^/?#]+)/;

/** The item and the repository a gh command names itself. `unsure` when an unknown option hides which word is the item. */
export function commandTarget(argv: readonly string[]): { item?: string; repo?: string; unsure: boolean } {
  const command = argv.slice(0, 2).join(' ');
  let item: string | undefined, repo: string | undefined, unsure = false, options = true;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (options && a === '--') { if (command === 'repo clone') break; options = false; continue; }
    if (options && a.startsWith('-') && a.length > 1) {
      const attached = /^(?:-R=?|--repo=)(.+)$/.exec(a);
      if (attached) { repo = attached[1]; continue; }
      if (a.includes('=')) continue;
      // One letter, two meanings: -w opens the browser for a single item, -c shows its comments.
      const switchHere = (a === '-w' && / (?:view|diff)$/.test(command)) || (a === '-c' && /^(?:issue|pr) view$/.test(command));
      if (switchHere) continue;
      if (VALUE_FLAGS.has(a)) { if (a === '-R' || a === '--repo') repo = argv[i + 1]; i++; }
      else if (!SWITCHES.has(a)) unsure = true;
      continue;
    }
    item ??= a;
  }
  const url = URL_ITEM.exec(item ?? '');
  if (url) { repo = url[1]; try { item = decodeURIComponent(url[2]); } catch { item = undefined; } }
  else if (/^repo (?:view|clone)$/.test(command) && item !== undefined) { repo = item; item = undefined; }
  else if (item?.includes('://')) { unsure = true; repo = undefined; item = undefined; }
  const name = repo === undefined ? undefined : REPO.exec(repo)?.[1];
  // A repository that was named but cannot be read must not be replaced by the one of this folder.
  return { ...(item !== undefined && !unsure ? { item } : {}), ...(name ? { repo: name } : {}), unsure: unsure || (repo !== undefined && !name) };
}

/** One line for the agent. `here` is the repository of the working folder, used only when the command names none. */
export function withoutLoginHint(argv: readonly string[], here: string | null): string {
  const match = Object.keys(INSTEAD).find((command) => nativeCommandSpellings(command).some((spelling) => spelling.split(' ').every((part, i) => argv[i] === part)));
  const why = `there is no working GitHub login here, and "${argv.slice(0, 2).join(' ')}" only passes on to gh.`;
  if (!match) return `${why} gh-gate has no read for it. Ask the human if you need it.`;
  const target = commandTarget(argv), repo = target.repo ?? (target.unsure ? null : here);
  return `${why} gh-gate reads GitHub without a login of yours: ${INSTEAD[match](repo ?? 'OWNER/REPO', target.item)}${target.unsure && match.endsWith(' view') ? ' (put in the repository and the number or name you need)' : ''}`;
}
