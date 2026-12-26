/**
 * The Codex command rules file. Rules match the start of a command only, so the hook covers the rest. A rule cannot
 * except a later word and the strictest one wins, so these also forbid `gh pr create --help` and `git push --dry-run`.
 */
const GH = ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/opt/local/bin/gh', '/usr/bin/gh'];
const GIT = ['git', '/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git', '/opt/local/bin/git'];
const METHODS = ['POST', 'PATCH', 'PUT', 'DELETE', 'post', 'patch', 'put', 'delete'];

/** Every built-in gh command that is not a read. A test compares it with gh's own list. */
export const GH_WRITES: Record<string, string> = {
  'agent-task': 'create', alias: 'delete import set', auth: 'login logout refresh setup-git switch token', cache: 'delete',
  codespace: 'code cp create delete edit jupyter logs ports rebuild ssh stop', config: 'clear-cache set', discussion: 'comment create edit',
  extension: 'browse create exec install remove upgrade', gist: 'create delete edit rename', 'gpg-key': 'add delete',
  issue: 'close comment create delete develop edit lock pin reopen transfer unlock unpin', label: 'clone create delete edit',
  pr: 'close comment create edit lock merge ready reopen revert review unlock update-branch',
  project: 'close copy create delete edit field-create field-delete item-add item-archive item-create item-delete item-edit link mark-template unlink',
  release: 'create delete delete-asset edit upload', repo: 'archive create delete edit fork rename sync unarchive', run: 'cancel delete rerun',
  secret: 'delete set', skill: 'publish', 'ssh-key': 'add delete', variable: 'delete set', workflow: 'disable enable run',
};

type Pattern = (string | string[])[];
const rule = (pattern: Pattern, justification: string, match: string[], notMatch: string[] = []) => `prefix_rule(
    pattern = ${JSON.stringify(pattern)},
    decision = "forbidden",
    justification = ${JSON.stringify(justification)},
    match = ${JSON.stringify(match)},${notMatch.length ? `\n    not_match = ${JSON.stringify(notMatch)},` : ''}
)`;

export function codexRules(): string {
  const parts = Object.entries(GH_WRITES).map(([group, list]) => {
    const commands = list.split(' ');
    const why = group === 'auth' || group === 'extension' || group === 'alias' || group === 'config'
      ? 'This belongs to the human. Use gh-gate to read GitHub and to ask for changes.'
      : `GitHub writes need the human's approval. Use gh-gate ${group} with the same options, or ask the human.`;
    return rule([GH, group, commands], why, [`gh ${group} ${commands[0]}`], [`gh ${group} list`]);
  });
  const api = 'This can change GitHub without approval. Use the matching gh-gate command, or gh-gate api to read.';
  parts.push(
    rule([GH, 'repo', ['autolink', 'deploy-key'], ['create', 'delete', 'add']], "GitHub writes need the human's approval. Use gh-gate repo with the same options.", ['gh repo deploy-key add'], ['gh repo deploy-key list']),
    rule([GH, 'api', ['-X', '--method'], METHODS], api, ['gh api -X POST repos/a/b/issues'], ['gh api -X GET search/issues', 'gh api repos/a/b']),
    rule([GH, 'api', METHODS.flatMap(m => [`-X${m}`, `--method=${m}`])], api, ['gh api -XPOST repos/a/b/issues']),
    rule([GIT, ['push', 'send-pack', 'http-push']], 'Publishing a branch needs the human\'s approval. Use gh-gate push, or gh-gate tag push for a tag.', ['git push origin main'], ['git pull', 'git stash push']),
    rule([GIT, ['lfs', 'subtree'], 'push'], 'Publishing needs the human\'s approval. Use gh-gate push.', ['git lfs push origin main'], ['git lfs pull']),
    rule([GIT, 'credential'], 'Git credentials belong to the human.', ['git credential fill']),
  );
  return `# Written by gh-gate. Blocks GitHub writes that skip the human's approval.
# This is a guardrail, not a security boundary: Codex running as you can get around it.
# Remove it in the gh-gate app or with: gh-gate guard uninstall --agent codex

${parts.join('\n\n')}
`;
}
