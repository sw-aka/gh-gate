<div align="center">

<img src="macos/icon.svg" alt="" width="96">

# gh-gate

**Your coding agent asks. You approve. Only then does GitHub change.**

A Mac app that lets AI coding agents push, open pull requests and comment with your GitHub login, one reviewed request at a time.

**macOS 26+** · **Apple silicon** · **SwiftUI** · **Free software**

[**Download the latest release**](https://github.com/sw-aka/gh-gate/releases/latest)

</div>

![An agent asks to open a pull request, the request appears in gh-gate, the human reads it on the review page and approves it, and the agent gets the link.](docs/screenshots/demo.webp)

> [!NOTE]
> gh-gate is an independent project. It is not affiliated with, endorsed by or supported by GitHub.

## What it does

1. **The agent asks.** It works with `gh-gate`, which takes most commands of `gh`, such as
   `gh-gate pr create`. It needs no GitHub token, also for reading.
2. **You review.** A notification opens a page in your browser with the exact change: the diff of a
   push, the text of a comment, the settings before and after. You can edit it first.
3. **You decide.** Approve, and gh-gate makes that change with your own `gh` login and gives the agent
   the link. Reject, and the agent gets your reason.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/review-light.png">
  <img width="640" alt="The review page of a push: the repository, the branch, the account it will act as, what changes after approval, the choice to approve such pushes automatically, Reject and Approve." src="docs/screenshots/review-light.png">
</picture>
</p>

- **What you approve is what happens.** gh-gate checks again just before writing and stops if the
  request or GitHub changed since you looked.
- **Nothing gets repeated.** A write that was interrupted is reported, never sent a second time.
- **Your token stays with you.** The agent never gets it and needs none of its own. gh-gate has no server
  and no telemetry.
- **Reading is safe by default.** Public repositories are read without your login and without asking.
  Private ones ask you, until you [allow them](docs/commands.md#reading). Access tokens that GitHub puts into
  its API answers are removed before the agent sees them.
- **Rules when you want them.** Let one repository's `agent/*` branches through without asking, for a
  day or for good. Rules are off until you add one, and agents can only suggest them.
- **All your Macs in one place.** Approve requests from other Macs over SSH.

## Install

You need a Mac with Apple silicon, macOS 26 or later, [Git](https://git-scm.com/download/mac) and the
[GitHub CLI](https://cli.github.com) 2.57.0 or later.

1. Download `gh-gate-VERSION.zip` from the
   [latest release](https://github.com/sw-aka/gh-gate/releases/latest) and open it. Safari may have
   unpacked it already.
2. Move **gh-gate** to your **Applications** folder. Without administrator rights, make a folder named
   Applications in your home folder and use that one.
3. Open it. macOS says "gh-gate" was not opened. This is expected: Apple checks only apps from paid
   developer accounts, and gh-gate has none. Choose **Done**, not Move to Trash.
4. Open **System Settings > Privacy & Security**, scroll down and choose **Open Anyway** next to
   gh-gate. Choose **Open Anyway** once more and enter your Mac password. You do this once. On a Mac that
   somebody else manages, this step may need an administrator.

<details>
<summary>Verify your download (optional)</summary>

The release page also has `gh-gate-VERSION.zip.sha256`. Safari may unpack the ZIP and move it to the
Trash; take it out again first. Then, in the folder with both files:

```sh
shasum -a 256 -c gh-gate-VERSION.zip.sha256
```

To check who signed the app, unzip it and compare the certificate with the one listed in this
repository, in [macos/signing-certificates.sha1](macos/signing-certificates.sha1):

```sh
codesign --verify --deep --strict gh-gate.app && codesign -d --extract-certificates=gh-gate-certificate gh-gate.app
shasum -a 1 gh-gate-certificate0 | tr a-f A-F
```

</details>

## First run

gh-gate opens on **Setup** and shows what is missing.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/setup-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/setup-light.png">
  <img width="640" alt="The Setup page: Git, the GitHub CLI and the sign-in are ready, the approval service runs, the gh-gate command is installed, and notifications are on." src="docs/screenshots/setup-light.png">
</picture>
</p>

1. **Start the approval service.** It runs in the background and carries out what you approve. This
   also installs the `gh-gate` command in `~/.local/bin`. macOS then says that software from "Node.js
   Foundation" can run in the background: that is the copy of Node.js inside gh-gate.
2. **Sign in to GitHub**, if `gh` is not signed in yet. GitHub also asks for access to workflows, which it
   requires for pushes that change files in `.github/workflows/`.
3. **Connect your agent**, see below.
4. **Send a test request.** It appears like a real one and changes nothing. Allow notifications when
   macOS asks, so you notice requests while you do something else.

## Connect your agent

| | |
|---|---|
| **In a sandbox** (recommended) | The agent cannot reach your GitHub login, so asking you is its only way to change GitHub. The guide has examples for [nono](docs/agent-setup.md#nono) and [Codex](docs/agent-setup.md#codexs-own-sandbox), and lists [what any sandbox must do](docs/agent-setup.md#in-a-sandbox). Claude Code's own sandbox [helps but is not enough](docs/agent-setup.md#claude-codes-own-sandbox). |
| **Without a sandbox** | Turn on the guardrail in **Setup**. It blocks `git push` and `gh` writes in Claude Code or Codex and tells the agent to use gh-gate. |

> [!WARNING]
> The guardrail prevents accidents. **It is not a security boundary**: an agent without a sandbox runs
> as you, so it can get around the guardrail and use your GitHub login directly.

The [agent setup guide](docs/agent-setup.md) has the steps, and the [security model](docs/security.md)
says exactly what is and is not protected.

## From the Terminal

```sh
gh-gate clone owner/repository                   # get the code, also without a login
gh-gate push                                     # publish the current branch
gh-gate pr create --title "Fix login" --body "…" # open a pull request
gh-gate pr merge 12 --squash
gh-gate issue comment 7 --body "Done in #12"
gh-gate list                                     # what is waiting for this repository
```

Run these inside your repository, and push before you open a pull request. Each command that changes
GitHub waits up to 30 minutes for your decision and then prints the result. Issues, pull requests,
reviews, pushes, tags, releases, labels, milestones, projects, workflows, repository settings and
stacked pull requests work: see [what agents can ask for](docs/commands.md).

## Several Macs

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/requests-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/requests-light.png">
  <img width="640" alt="The gh-gate window with waiting requests from two Macs, each labelled with the Mac it came from." src="docs/screenshots/requests-light.png">
</picture>
</p>

Run agents on one Mac and approve from another: choose **Add Device** and enter an SSH host you can
already log in to. See [the app](docs/app.md#several-macs).

## Updating

gh-gate looks for a new version once a day and shows it in **Settings**. Nothing is installed until you
choose **Update and Restart**, and only a version signed by this project is accepted. Agents cannot
start an update. You can switch the check off, or replace the app by hand at any time.

## Uninstalling

1. Do this before you move the app to the Trash: in **Settings**, choose **Uninstall…**. This stops
   the service and removes it, the `gh-gate` command and the guardrail. The Trash alone leaves all
   three behind.
2. Move gh-gate to the Trash.
3. To delete your request history, the log and the app's own files too, delete
   `~/Library/Application Support/gh-gate`, `~/Library/Logs/gh-gate` and
   `~/Library/Application Support/com.alldeploy.gh-gate-macos`. The app's preferences, which include the
   names of your devices, go with `defaults delete com.alldeploy.gh-gate-macos` in Terminal.

## Privacy

gh-gate runs on your Mac and talks only to GitHub. It uses your `gh` login to prepare and make the
changes you review and for the reads you allow, at `github.com`, `api.github.com` and `uploads.github.com`. Logs, large files and
profile pictures come from the storage addresses GitHub names for them, without your login. Once a day
it asks `github.com` for the newest version number. With other Macs it talks over your own SSH
connection. Nothing else leaves your Mac. Finished requests are kept on your Mac for 30 days; you can
choose another period or keep them for ever.

## Build it yourself

With Xcode (Apple's Command Line Tools alone are not enough):

```sh
git clone https://github.com/sw-aka/gh-gate && cd gh-gate
sh macos/build.sh
```

The app is then in `.tmp/macos-apps`. The script downloads the official Node.js, checks its checksum,
and installs nothing. Such a build does not update itself.

## License

Copyright (c) 2026 sw-aka. gh-gate is free software under the
[GNU Affero General Public License, version 3 only](LICENSE), without any warranty. The app includes
Node.js, Primer, Octicons, DOMPurify, libsodium and yaml; their licenses are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and inside the app.

GitHub is a trademark of GitHub, Inc. Claude Code and Codex are products of their own makers. None of
them is connected with this project.
