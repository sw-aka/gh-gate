# Security model

What gh-gate protects, what it relies on and what it cannot do, for the app you download. The
[agent setup](agent-setup.md) has the matching settings.

## What it is for

An agent works with your code and can be wrong, or can be steered by text it reads. gh-gate lets it
ask for a GitHub change without being able to make one. The change happens only after you approve
the exact content on the review page, or when a rule you wrote for that repository matches. The agent
needs no GitHub token, also not for reading.

This holds only when the agent has no other way to your GitHub login. That is the job of a
**sandbox** around the agent, not of gh-gate:

| How the agent runs | What gh-gate gives you |
|---|---|
| In a sandbox that hides your login and allows only gh-gate's socket | Enforcement: asking you is the only way to change GitHub |
| In a sandbox that covers only shell commands, such as Claude Code's own | Help: the agent's other tools, and often the Keychain, stay outside it |
| Without a sandbox, with the guardrail | Help against accidents: the usual direct commands are blocked and explained. **Not a security boundary** |
| Without either | A review page the agent uses only if it chooses to |

## The parts

- **The approval service** (Node.js, inside the app) runs in the background as you. It makes approved
  changes with the login that `gh` keeps for you. gh-gate stores no GitHub token of its own.
- **The agent socket**, `~/Library/Application Support/gh-gate/agent/agent.sock`, is all an agent
  needs. It accepts new requests, status questions and cancellations. It cannot edit or approve.
  For `gh-gate doctor` it also answers whether gh-gate has a GitHub login: yes or no, never the account
  or the token. A request that fails for want of a login says the same.
  To prepare a request it also reads GitHub with your login, without asking. An agent gets the texts
  of a repository's pull request and issue templates and the commit ids of a fork's branches. The
  error of a request that cannot be prepared can tell it more: whether a repository, branch, label,
  milestone, user or issue exists, a short commit id, or the options of a field. That includes
  private repositories. To limit all of it, list the repositories agents may use in
  `~/Library/Application Support/gh-gate/allowed-repos`, one `owner/name` or `owner/*` per line.
- **The review page** is served on `127.0.0.1` on a new port at each start. It opens only with a
  one-time sign-in made from `ui-secret`, a file in `~/Library/Application Support/gh-gate` that
  only your account can read. The page then holds a session token, and changes also need a CSRF token.
- **The app** shows requests, posts notifications and opens the review page. It cannot approve.

## Reading

Agents read GitHub through the agent socket, only from a fixed list of repository reads, never with a
method, header or address of their own. The service decides, not the agent:

- **Public repositories: without asking.** The service sends the read without any login. What comes back
  is what every visitor of GitHub sees, so nothing needs to be filtered: no draft releases, no security
  reports, no names of secrets, no references from private repositories. Git and Git LFS work the same
  way, without credential helpers, git settings or `~/.netrc`. GitHub's answer to the read itself is the
  proof that it is public; nothing is remembered from an earlier read.
- **Everything else: you are asked.** That includes any error, redirect, renamed repository, slow answer,
  and GitHub's limit of 60 API reads an hour without a login. A private repository and one that does not
  exist look the same to the agent.
- **Private repositories you allow.** **Always allow reading this repository** covers its API reads and its
  code with the full history. These use your login, so they include what
  only you see there, such as draft releases.
- **What is taken out of every API read with your login**, also one you approve yourself, before it is
  saved or given to the agent:
  - Credentials that GitHub adds to its answers: `temp_clone_token`, and tokens and signatures in links to
    GitHub and its storage. `download_url` stays, but opens a private file only for somebody with a login.
  - Issues, pull requests and repositories that belong to another repository, for example in a timeline,
    in sub-issues and blockers, or as a parent or fork. The agent sees `"redacted": true` instead, and links
    to them are `null`. What GitHub marks as public is shown if `allowed-repos` allows it. Reads that the switch
    for all repositories lets through show others too, within `allowed-repos`; only the list of issues linked to a
    pull request never does.
  - Not covered: GitHub keeps the commits of a repository and its forks together. Whoever knows
    or guesses the number of a commit, also a shortened one, can read it through any repository of that network,
    also a commit that exists only in a private fork.
  - Not changed: texts that people wrote, file contents and job logs. A secret or the name of another
    repository written there is shown.
  - One such read ends at 100 pages, 64 MiB or 10 minutes.
- **Projects** belong to an owner, not to one repository, so they have their own permission. Under the rule of
  one repository the agent sees the names and fields of the owner's projects and the items of that
  repository; items of other repositories and draft items are left out.
  A project read that you approve once shows the items of all the owner's repositories, within `allowed-repos`.
- **The switch for all repositories** (**Settings > Reading GitHub**, off by default) covers everything your
  login can see, also projects with all their items, limited by `allowed-repos`. Turn it on only if you accept that any agent, also one misled by
  a web page, an issue or a file, can then read all your private code. gh-gate cannot control where an agent
  sends what it has read.
- **Job logs** need their own permission, also in public repositories and with the switch on, because they
  can contain secrets that GitHub did not mask.

Only the page can change these settings. Agents cannot, and cannot list what you allowed; they can ask for
the rule of a repository they already name. Reads without asking are recorded in History, without a
notification. Their content is deleted after an hour. The newest 2,000 reads of public repositories are
kept; the others follow your history setting. Public fetches stop at 2 GiB, after 10 minutes, or when less than
5 GiB of disk space is left, and then ask you.

## What approval covers

- Approval applies to the revision you saw. The service compares it with the saved request and with
  GitHub again before it writes, and stops if either changed.
- A push publishes the exact commits you reviewed and only if the remote branch is still where the
  page said it was.
- A push also publishes what its commits held before a later one undid it. The page names each file
  that a commit adds, changes or deletes and that the shown diff no longer has, with the commit.
  The check reads up to 5000 commits and names up to 100 files; past that the page says so.
  Not named: an earlier version of a file that is in the shown diff. Read the commits for those.
- The page shows the message, tagger and signature text of an annotated tag. It does not check signatures.
- Interrupted writes are never repeated by themselves. An approval is on the drive before the write
  starts, so a power cut cannot turn it back into a request you could approve again.
- Only one service at a time can use gh-gate's folder. A second one waits 10 seconds, then stops.
- A request whose saved file is damaged is kept but not loaded. The agent is told to check GitHub.
  A copy of a request file under another name is never loaded.
- When GitHub's answer to a write or a push is lost or is a server error (HTTP 5xx), the request says
  that the change may have been made. "Refused" is said only when GitHub or git named a refusal.
- Deleting a repository needs its name typed on the page.
- Hidden and right-to-left characters in names are shown as visible marks.
- A request is refused when a value has the wrong form (a list as the request type, text where yes or no
  is expected, a body that is not UTF-8), never turned into something else. One saved by an older
  version with such a type counts as damaged.

`gh-gate test` sends a request that names no repository, contacts nothing and changes nothing.
It cannot be edited or turned into another request, and no rule approves it.

## What the sandbox must do

Anything that runs as you, outside a sandbox, can read what you can read. So the sandbox must keep
the agent away from:

- your GitHub login: `~/.config/gh`, the macOS Keychain, `~/.ssh`, git credential helpers, and
  `GH_TOKEN` or `GITHUB_TOKEN` variables;
- gh-gate's own folder, `~/Library/Application Support/gh-gate`, except the socket;
- writing to anything that later runs as you: `gh-gate.app`, `~/Library/LaunchAgents`,
  `~/.local/bin`, `/opt/homebrew`, `/usr/local`, shell startup files, `~/.gitconfig`,
  `~/.config/git`, `~/.config/gh`, and the settings of the agent itself;
- controlling the screen (Accessibility, screen recording, AppleScript), which could press Approve.

Give write access to the few folders the agent needs. A list of folders to forbid is never complete.

## The app you download

- **Not notarized.** gh-gate has no Apple Developer account, so macOS asks you to confirm the first
  start. Releases are signed with the project's own certificate, which shows that two versions come
  from the same place, not who that is. The README shows how to check a download.
- **Node.js** in the app is the official build. Its checksum is pinned in the build script, and it
  keeps the signature of the Node.js Foundation. The service no longer depends on a Node.js that
  other programs can replace.
- **git and gh** are not included. The service looks for them only in `/opt/homebrew/bin`,
  `/usr/local/bin`, `/opt/local/bin`, `/usr/bin` and `/bin`. A program that can write to Homebrew's
  folder can replace them, which is why the sandbox must not allow it.
- **The app itself belongs to your account.** A program that runs as you, without a sandbox, can
  replace it. The service refuses to run from Downloads or a disk image, so it is not left pointing
  at a temporary copy.
- **An approval service set up in another way is left alone.** The app uses it and does not stop, replace or
  reconfigure its files.
- **Signing in** runs `gh auth login` and shows the code gh prints. The app opens only
  `https://github.com/login/device` for this and never a link from a program's output. gh keeps the
  login in your Keychain. The service asks gh for the token when it calls GitHub, keeps it in memory
  only, and never writes it to a file or a log.
- **Updates** happen only when you press the button in the app. The app accepts a download only when
  it is signed with a certificate built into the version you already run, has the same app
  identifier and a higher version. No agent command can start an update. An update from a stolen
  signing key would be accepted: that is the limit of this check.
- **Releases** are built by GitHub Actions. The job with the signing key makes the service, the
  command, Node.js and the settings of the app again and signs only if they are identical. It does
  not compile the app a second time, so for the compiled part it trusts Apple's compiler and the
  machine of the build job, which runs no third-party code of this project while compiling.
- **Stopping.** The service finishes a change you approved before it stops, for up to 45 seconds,
  and refuses new approvals meanwhile.

## The guardrail

For agents without a sandbox, `gh-gate guard` (or **Setup** in the app) adds a hook to Claude Code or
Codex. Before each shell command the hook reads the text of the command, follows aliases, wrappers
such as `env` and `sh -c`, and scripts it can find, and blocks:

- every `gh` command that is not a known read, and `gh api` calls other than GET or a GraphQL query;
- `git push` and its relatives, and `git credential`. A dry run is allowed, and so is a push to a
  repository given as a path on this computer (`git push ../copy.git`). A named remote is always blocked;
- the commands of branch tools that push, merge or open pull requests: `git town`, git-spice (`gs`),
  Graphite (`gt`), Sapling (`sl`), `ghstack`, `spr`, `av` and `gh-pages`;
- `curl`, `wget` and `http` writes to the GitHub API;
- shell commands that plainly change or delete gh-gate's own files, stop its service, or turn the
  guardrail off.

It is a **guardrail, not a security boundary**. The agent runs as you, so it can reach GitHub by a
route the hook does not see. Known ones:

- a program or script in another language that calls GitHub itself, or a build step such as
  `make publish` that pushes;
- reading the GitHub login itself, for example from the Keychain or gh's settings, and using it elsewhere;
- a command put together while it runs, for example decoded from base64, written by `awk` or `sed`
  and piped to a shell, or filled in by `xargs`;
- tools that are not shell commands: MCP servers, a browser, an editor's own git support;
- editing the agent's settings file, or starting an agent with hooks switched off;
- for Codex, input typed into a command that is already running.

The Codex command rules only see how a command starts, and a rule cannot make an exception for a later
word. In Codex they therefore also stop `gh pr create --help`, `git push --dry-run` and a push to a
local path. `gh help pr create` and `git help push` work.

If a denied command matters to you, use a sandbox.

The hook runs as you before each shell command. It reads the command, your shell's aliases (from the
copy the agent keeps), shell scripts the command names, and git's alias settings. It sends nothing
anywhere and writes nothing. If gh-gate is removed without turning the guardrail off, the hook only
shows a warning, so the agent keeps working without it.

## Reporting a problem

Please report a way around the approval, or anything else with security impact, through **Security >
Report a vulnerability** on the project page rather than in a public issue.
