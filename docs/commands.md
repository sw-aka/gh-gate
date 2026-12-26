# What agents can ask for

`gh-gate` takes most options of `gh` for the commands below. `gh-gate COMMAND --help` lists them, and
`gh-gate capabilities --json` describes everything this version supports.

| Area | Commands |
|---|---|
| Issues | `create`, `edit`, `delete`, `close`, `close-duplicate`, `reopen`, `comment`, `comment-last`, `lock`, `unlock`, `pin`, `unpin`, `transfer`, `develop`, `sub-add`, `sub-remove`, `sub-reorder`, `block-add`, `block-remove`; issue type and organization issue fields with `create`/`edit --type`, `--field Name=Value` |
| Discussions | `create`, `edit`, `comment`; category names/slugs and label names resolve in the approved repository |
| Pull requests | `create`, `edit`, `comment`, `comment-last`, `review`, `close`, `reopen`, `ready`, `draft`, `merge`, `update-branch`, `lock`, `unlock` |
| Whole-file review comments | `pr review-file-comment` |
| File viewing progress | `pr file-viewed`, `pr file-unviewed` |
| Inline review comments | `pr review-comment`, `pr review-reply`, `pr review-comment-edit`, `pr review-comment-delete` |
| Review threads | `pr thread-resolve`, `pr thread-unresolve` |
| Submitted reviews | `pr review-edit`, `pr review-dismiss` |
| Pending reviews | `pr review-start`, `pr review-submit`, `pr review-discard` |
| Conversation comments | `comment edit`, `comment delete`; `comment pin`, `comment unpin` for issue comments |
| Reactions | `issue react/unreact`, `pr react/unreact`, `comment react/unreact`, `pr review-comment-react/unreact` |
| Code | `push`, `branch rename`, `branch delete`, `tag push`, `tag delete` |
| Repositories | `repo create`; `repo edit` for repository settings (including feature/security toggles and acknowledged visibility); `repo rename`, `repo fork`, `repo sync`; archive/unarchive/delete (deletion needs you to type the repository name), autolink create/delete, deploy-key add/delete |
| Actions | `run cancel/delete/rerun`, `workflow enable/disable/run`, `cache delete`, `variable set/delete`, `secret delete` |
| Reads | `api`, `fetch`, `pull`, `clone`, `pr checks`, `run list`, `run view` |
| Linked issues | `pr links` lists the issues GitHub links to a PR, manual (Development sidebar) and keyword |
| Stacks | `stack create`, `stack sync`, `stack merge`, `stack link`, `stack unstack`, `stack view` (GitHub stacks); `stack merge --messages-file` sets merge commit messages |
| Projects | `project item-add`, `project item-edit`, `project item-archive`, `project item-delete`; `project list/view/field-list/item-list`; `issue create --project`, `issue edit --add-project/--remove-project`. Writes need approval; the login needs the `project` scope (`gh auth refresh -h github.com -s project`). Same-owner projects only |
| Labels | `label create`, `label edit`, `label delete`, `label clone` |
| Milestones | `create`, `edit`, `close`, `reopen`, `delete` |
| Releases | `create`, `edit`, `delete`, `upload`, `edit-asset`, `delete-asset` |

## Reading

Agents need no GitHub login. `gh-gate api`, `fetch`, `pull` and `clone` read through gh-gate:

```sh
gh-gate clone owner/repository
gh-gate api 'repos/owner/repository/issues?state=open' --paginate
gh-gate api repos/owner/repository/pulls/12
gh-gate pr checks 12
```

- **Public repositories** are read without asking you and without your login, so the agent sees what
  everybody sees. GitHub allows 60 such API reads an hour; after that gh-gate asks you. `clone` and `fetch`
  do not count towards it, but gh-gate asks you above 2 GiB or 10 minutes. It also asks for
  `gh-gate pr links` and for API answers of more than 30 pages or 16 MiB.
- **Private repositories** ask you. Approve once, or choose **Always allow reading this repository**. This
  covers issues, pull requests, files, CI results and the code with its history. Projects have their own
  button. It never allows a write. Before the agent gets an API answer, gh-gate removes GitHub's access tokens
  from it and leaves out issues and pull requests of other private repositories
  ([what is taken out](security.md)).
- **All repositories**, also private ones: a switch under **Settings > Reading GitHub** on the page. It is off
  by default. With it on, any agent can read everything your login can see, also projects, without asking you.
- **Job logs** always need their own permission, because they can contain secrets.

What was read without asking is listed in **History**, behind **Show them**. Searches, gists, notifications,
organization lists and release downloads are not available to an agent.

## Waiting and results

- A command waits up to 30 minutes for you. `--no-wait` returns at once with a request ID, such as
  `3f9a1c2b7d40`, and `gh-gate status ID --wait` waits for it later.
- Many agents stop a command after a few minutes. The request stays, and the command printed its ID
  before it waited: the agent goes on with `gh-gate status ID --wait` instead of asking again. See
  [when a command is cut off](agent-setup.md#when-a-command-is-cut-off).
- `gh-gate list` shows what is open for the current repository, without reads, and `gh-gate cancel ID`
  withdraws a request.
- `--json` prints the status and links for scripts.
- Exit codes: `0` done, `1` rejected or failed, `8` still waiting.
- `gh-gate test` sends a harmless request that changes nothing.
- `gh-gate doctor` checks that gh-gate can be reached and is signed in to GitHub, and that a sandbox
  keeps your login away from the agent.

## Not supported

`gh gist`, codespaces, SSH and GPG keys, setting Actions secrets, and GitHub Enterprise Server. For these,
use `gh` yourself.
