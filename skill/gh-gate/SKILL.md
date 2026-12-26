---
name: gh-gate
description: Read GitHub and request human approval for GitHub writes through gh-gate, without a GitHub login or token of your own. Use for reading repositories, issues, pull requests, files and CI results, for git fetch, pull and clone, and for every push, pull request, comment or other change on GitHub.
---

# GitHub through gh-gate

You need no GitHub login or token, and must not look for one. Read with `gh-gate api`, `fetch`, `pull`
and `clone`. Request writes with `gh-gate` too; it submits an operation to
the human's review UI and waits for approval or rejection. Its syntax resembles gh for supported
commands. Use `gh-gate --help` and command-specific `--help` rather than assuming full gh parity.
Use `gh-gate capabilities --json` to discover this build's supported operations,
normalized fields, local file inputs and restrictions. This local catalog works
without the daemon or credentials; it does not establish repository permissions.

## Reading GitHub

```sh
gh-gate api repos/OWNER/REPO
gh-gate api 'repos/OWNER/REPO/issues?state=all' --paginate
gh-gate api repos/OWNER/REPO/pulls/12                      # also .../pulls/12/files, /comments, /reviews
gh-gate api repos/OWNER/REPO/issues/7/comments --paginate
gh-gate api 'repos/OWNER/REPO/contents/README.md?ref=main'
gh-gate api repos/OWNER/REPO/releases/latest --jq .tag_name
gh-gate pr checks 12 -R OWNER/REPO
gh-gate run list -R OWNER/REPO
```

- **Public repositories** are read at once, without asking the human. You see what every visitor of GitHub
  sees. GitHub allows gh-gate 60 such API reads an hour; after that reads ask the human. So prefer
  `gh-gate clone` or `fetch`, which have no such limit, over many single file reads, and use
  `--paginate` and precise paths.
  Very large public repositories (over 2 GiB or 10 minutes) and answers over 16 MiB also ask the human.
- **Private repositories** wait for the human, who can approve once, always allow reading that
  repository, or reject. Several small reads mean several questions: ask for what you need in few
  reads. The output on stderr says whether a read waits or was allowed.
- gh-gate asks in the same words whether a repository is private or does not exist. Check the spelling
  first; do not claim that it is private.
- "Not found ... The repository is public, so this does not exist there" is a final answer.

Output is JSON. `--jq`/`-q` filters locally with the `jq` binary like gh api (a bad expression fails before
anything is submitted). `--paginate` follows GitHub's next-page links until the last page: array pages are
combined, object pages are successive JSON values. `--no-wait` returns a request ID with exit 8;
`gh-gate status ID --wait` gives the JSON later. The content of a read that needed no question is deleted
after an hour; run the command again then.

Reads are GET only, for one named repository: no headers, write methods, GraphQL or URLs. One job's log is
plain text (its last 4 MiB when longer): `gh-gate api repos/OWNER/REPO/actions/jobs/JOB_ID/logs`. Logs ask
the human even in a public repository, unless the human allowed log reads. Whole-run log archives are not
supported. Search, gists, notifications, organization lists, release downloads and other unsupported
endpoints are not available: say so instead of looking for a way around the gate.

`pr checks`, `run list` and `run view` (with `--log-failed`) print gh's format; through the gate they have no
`--watch`, `--required`, `--web` or `--template`. `gh-gate pr links`, `stack view` and `project` read through
the gate too. Other gh reads such as `gh-gate pr view` or `issue list` only pass on to the local gh. Without a
login they stop and name the `gh-gate api` read with the same data. Unknown commands and remote writes are
not passed on. `gh-gate capabilities --json` lists them all.

Never read the human's credential, use a different login, or edit approval rules. A rejection is final for
that request: do not send the same read again without addressing the human's reason. The human can take
back an allowance at any time.

## Fetching, pulling and cloning

```sh
gh-gate clone OWNER/REPO [DIR]
gh-gate fetch                      # all branches and tags from origin
gh-gate fetch origin main          # one branch; also refs/tags/<tag> or "tag <name>"
gh-gate pull                       # fast-forward the current branch (or --rebase, --no-ff)
```

A public repository needs no approval; a private one asks the human like any other read. The commits arrive
as a bundle over the gh-gate socket and update `refs/remotes/<remote>/*` and tags like git fetch.
Integration in `pull` is plain local git. A submodule is a repository of its own: clone it separately.
With `fetch --no-wait`, rerun the same command with `--apply ID` after approval. `clone` and `pull` refuse
`--no-wait`, because they go on working after the approval: run them in the background when your tool limits
how long a command may take. See `gh-gate fetch --help`.

## Publish code and create a PR

Commit locally on a feature branch, then:

```sh
gh-gate push feature/login
gh-gate pr create --head feature/login --base main --fill
```

Each command requires a decision. `push` publishes only the pinned local commit(s) the human
reviews. It accepts a local branch name, not a remote URL or arbitrary refspec. After a local
rebase, use `gh-gate push <branch> --force-with-lease` to request a reviewed rewrite. The daemon
captures the lease from GitHub. Never substitute a plain credentialed `git push`.
Git LFS works without flags: `push` and `stack` send the LFS objects of the pushed commits from
the local LFS store, and `fetch`/`pull`/`clone` deliver the LFS files of the fetched tips. A push
whose LFS objects are neither in the local store nor on GitHub is blocked.

PR creation is separate from publishing. Supply `--title` plus `--body`/`--body-file` (stdin `-`
works), or `--fill`. If the remote differs, inspect it before deciding whether another reviewed
push is appropriate.

### Contributing to another repository through a fork

If gh-gate says a repository is not allowed, ask the human to add the upstream and the fork to
`allowed-repos`. The fork entry can be its exact `owner/name` or `owner/*`. Without that list every
repository is allowed. Wait for each step to finish:

```sh
gh-gate repo fork upstream/x --owner me
gh-gate push my-branch --repo me/x
gh-gate pr create --repo upstream/x --head me:my-branch --title 'Describe the change' --body-file pr.md
```

Use `--head-repo me/fork-name` if you pushed to a differently named fork.
Use `--no-maintainer-edit` to request that maintainers cannot edit the fork
branch. Creating the PR always requires individual approval.

## Other writes

Use command help for flags and use `-R owner/repo` outside a matching checkout.

- Issues include lifecycle, sub-issue ordering and blocker/dependency operations.
- PRs: `pr edit|comment|review|close|reopen|ready|draft|merge|update-branch|lock|unlock`.
- `issue close` and `pr close` accept `-c, --comment` to post a comment before closing;
  a close with a comment always needs manual approval.
- Conversation comments: `comment edit|delete <comment-id>`. IDs differ from issue/PR numbers;
  read `gh-gate api repos/OWNER/REPO/issues/NUMBER/comments` to find them.
- Metadata: `label create|edit|delete`, `milestone create|edit|close|reopen|delete`.
- Releases include upload, deletion and existing asset metadata edits; creation needs
  `--target`. `release edit-asset` retains binary identity while changing `--new-name`
  or a nonempty `--label`. A rename changes the download URL; label clearing is unsupported.
- Refs include branch rename/delete and tag push/delete. Branch rename requires a
  nondefault unprotected source, absent destination, no affected open PRs and a
  verified nonfork repository with zero forks. Local branch/tracking settings need
  a separate update after confirmation. Release deletion leaves the tag.

Issue type and organization issue fields: `issue edit <n> --type Task --field Priority=High`,
`--remove-type`, `--clear-field Name`; `issue create` takes `--type` and `--field`. Field values
merge (unnamed fields keep their values). Values cannot contain commas or double quotes, entries
are at most 200 characters, and multi-select fields are not supported. Unknown names are refused
with the valid list, so a failed request shows what to use.

Edits leave unspecified fields unchanged. Add/remove labels and assignees explicitly. PR edits
also add/remove reviewers. Comments take `--body` or `--body-file`. PR reviews take `--comment`,
`--approve` or `--request-changes`. Individual merges support merge/squash/rebase, without admin
bypass or implicit branch deletion. Project items and project fields can be read and
changed with `gh-gate project ...`; writes need human approval, and
the login needs the `project` scope (`gh auth refresh -h github.com -s project`).

## CI: checks, logs and reruns

```sh
gh-gate pr checks 259 -R OWNER/REPO            # gh columns; exit 1 failed, 8 pending
gh-gate run list -R OWNER/REPO -b BRANCH -L 10
gh-gate run view RUN_ID -R OWNER/REPO --log-failed
gh-gate api repos/OWNER/REPO/actions/jobs/JOB_ID/logs   # one job's log, plain text
gh-gate run rerun RUN_ID -R OWNER/REPO                  # every job of the run
gh-gate run rerun 101 102 103 -R OWNER/REPO --failed    # several runs, one request
```

Reads of a private repository ask the human. Reruns are always reviewed.
`--failed` reruns failed, cancelled, timed out and never-started jobs, and a run with
none of those is refused. Up to 20 runs fit in one rerun request (`--runs 1,2,3` also
works); each run is checked again just before its rerun, and a run that changed stops
the rest. `-j JOB_ID` reruns one job of one run; GitHub cannot rerun several chosen
jobs at once, so a repeated `-j` is an error: use `--failed` instead.

## Review feedback and templates

Before commenting on a PR's issue links, run `gh-gate pr links <n>` (read only; it asks the human, also for a public repository).
It lists every issue GitHub links to the PR, whether linked manually in the Development sidebar
or by a closing keyword. An issue in that list is linked even if the PR body never says
"closes #N": do not report it as missing or incorrectly linked. Only suggest a closing keyword
for an issue the PR should close that is absent from the list.

Inline review comments require the exact full `--commit` SHA, `--path`, `--line`
and `--side`; ranges also take `--start-line`/`--start-side`. Whole-file comments
use `pr review-file-comment` with a commit and path and publish immediately after
approval. Replies use numeric review-comment IDs, which differ from conversation
comment IDs. Thread resolution uses the documented thread node ID. Read each
command's help before selecting these targets.

`pr review-start` creates one private pending review. It can read up to 20 inline
comments from a local `--comments-file` JSON array (64 KiB, or `-` for stdin).
That file's contents are submitted, not a daemon filesystem path. Creating the
draft does not publish it: `pr review-submit` and `pr review-discard` are separate
approvals over its complete saved bundle. Submitted summaries use `pr review-edit`
and must be nonblank. Read current GitHub feedback before preparing edits or replies.

List repository definitions with `gh-gate templates issue|pr -R owner/repo`, then
select an actual returned `--template` path and its field answers. Issue forms
enforce required fields. A changed definition requires explicit reload and review.

## Stacked PRs

`stack create --file plan.json` reviews an atomic branch publication followed by PR creation.
The plan is an object with `base` and an ordered `branches` array (1-10 entries). Every entry has
`head`, `title`, `body`, and optional `draft`. Each local branch must contain the preceding layer.

For `stack sync`, include the existing PR `number` in every entry. Rebase locally first; request
`--force-with-lease` when needed. Sync updates branches, bases and title/body; use separate
ready/draft requests for draft status. `stack merge --pulls 20,21` retargets and merges a continuous
same-repository stack bottom first using merge commits. Individual PRs support other merge methods.
Without messages each layer gets GitHub's default merge commit message; set them with
`--messages-file messages.json` holding `[{"pull":20,"subject":"Title (#20)","body":"Closes #10"}]`
(subject one line, body optional).

GitHub's own stacks (where the repository has them enabled): `stack create` with two or more layers
also links the new PRs as a GitHub stack. `stack link --pulls 20,21` links chained PRs (bottom
first; to extend a stack, list its PRs ending at its top PR, then the new ones), and
`stack unstack <stack-or-pr-number>` removes the open PRs from one; `stack view <pr>` shows the
stack holding a PR (number, base, PRs). For stacked PRs, `stack merge --pulls`
lists the stack's lowest open PRs up to the one to merge; GitHub lands them as one merge commit and
rewrites the branches of the PRs above, so fetch afterwards. That single commit takes one
`--messages` entry, for the top PR; for one merge commit per PR (for example a team convention of
`<title> (#N)` subjects), `stack unstack` first, then `stack merge --messages-file`. GitHub refuses base changes and
`pr merge` for stacked PRs. Read stacks with `gh-gate api repos/OWNER/REPO/stacks?pull_request=N`.
Use the `gh stack` extension only for local branch work (`init`, `add`, `rebase`, `view`,
`checkout`); never run its `push`, `submit`, `sync`, `link`, `merge` or `unstack`.

Stacks and asset uploads can partially succeed. Read each completed step and URL before planning
the remainder. Do not replay the original multi-step request.

## Automatic approval rules

`gh-gate approvals -R owner/repo [--json]` reads the current rules and push grants.
Never edit the rules yourself. When repeated approvals slow the work down, ask once:

```sh
gh-gate approvals request -R owner/repo --allow-push 'branches=agent/*,new,existing,no-default,expires=24h' \
  --reason "why this is needed"
```

`--allow TYPE`, `--revoke TYPE` and `--revoke-push ID` work the same way; see
`gh-gate approvals request --help`. Ask for the narrowest grant that does the job. It
always waits for the human, who may change what you asked: use the saved rules the
command prints. A rejection is final; do not ask again for the same thing.

## Decisions and recovery

Tell the user when a request is waiting in gh-gate. Commands wait up to 30 minutes, longer than most
agent tools let a command run. Unless yours allows that long, submit with `--no-wait`: it prints the
request ID and returns pending with exit 8. Then run `gh-gate status <id> --wait` in the background, or
again each time it is cut off. A command that was cut off has not withdrawn its request: it printed the
ID before it waited. Resume that ID; do not send the request again.

`gh-gate list -R owner/repo [--json]` shows this repository's requests still pending or executing, if the
ID is gone. Read requests are not in it: sending the same read again names the waiting one.
`--json` gives structured status, URLs, and per-step outcomes.
`cancel <id>` withdraws a pending request. `--dry-run` does not submit; its output may include
base64 repository objects/assets, so avoid dumping it into logs.

- Exit 0: completed. If the CLI lists changed fields (`--json` has `edits`), dependent work must use
  the approved values; if it only says the request was edited, re-read GitHub for the final state. Stack results include all created/updated PR URLs.
- Exit 1 with `REJECTED`: respect the reason. Do not resubmit the same request or work around it.
- Other exit 1: inspect the failure and GitHub before another request. Timeouts/restarts can leave
  the remote outcome uncertain. Completed steps are retained; writes are never replayed automatically.
- Exit 8: still pending/executing. Wait on the same ID rather than creating a duplicate.

Changed GitHub state blocks approval until the human refreshes and reviews it again. Refresh
keeps submitted commits pinned; new local commits need a new request.

`gh-gate recover <failed-id> --json` inspects the observed outcome without writing.
If it offers a supported candidate, `--prepare <key>` creates a new pending request
for only the retained remaining intent. It does not approve or retry the failed
request. Human rejections and narrowed scope remain authoritative across recovery.
Private-review outcome inspection can show complete retained/observed bundles
without offering an executable candidate. Follow the reported supported scope.

Never bypass the gate, read the human's credentials, or use other authenticated write clients.
If a command is unsupported or the daemon is unreachable, report that limitation. Do not loop
on connection errors or ask for broader credentials as a workaround.
