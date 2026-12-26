# The app

gh-gate lives in the menu bar and shows how many requests wait. It lists requests, notifies you and
opens the review page in your browser. Approving happens only on that page.

## Requests and history

Click a request to review it. The page shows the repository, the account that will act, and a table of
what changes. Changes that are hard to undo have a red button that names the action. Deleting a
repository needs its name typed.

**Requests** on the page lists what waits, **History** what is finished. Finished requests are deleted
after 30 days. Under **Settings** on the page you can choose 7, 30 or 90 days, a year, or for ever.

## Rules

Every change needs you until you add a rule under **Automatic approvals** on the page. Reading has
[its own settings](commands.md#reading). A rule is for
one repository and names the kinds of request it lets through. Pushes have their own grants: which
branches (for example `agent/*`), new or existing ones, whether force pushes are included, and an end
date. The default branch is force pushed only when a grant names it. You can also add a grant while you
approve a push.

An agent can suggest a rule with `gh-gate approvals request`. It takes effect only if you save it. A
push that contains files the page could not show in full always needs you.

## Limit the repositories

By default agents can ask about any repository your login can see. To limit that, list the allowed ones
in `~/Library/Application Support/gh-gate/allowed-repos`, one `owner/name` or `owner/*` on each line.

## Several Macs

A device is a Mac that runs the approval service. **This Mac** is always there. To approve requests of
another Mac here:

1. Install gh-gate on the other Mac and finish its setup.
2. In Terminal on this Mac, check that `ssh NAME` logs in without asking for a password.
3. Choose **Add Device**, enter that name, choose **Test Connection**, then **Add Device**.

The app connects over SSH as you and checks the host key as usual. The review page of the other Mac
opens in your browser through that connection; the change itself is made on the other Mac. A Mac that
only approves for others needs neither Git nor `gh`, and you can switch **This Mac** off. Its approval
service then stays off, also after a restart, until you switch it on again.

## Notifications

Each new request shows a banner. macOS asks for permission once the approval service runs; **Setup**
shows whether you allowed it. Mute a device on its page, or pause all banners with the bell. If no
banner appears, check **Settings > Notifications**; the menu bar works without them.

## Quitting

Quitting the app also stops the approval service, so agents cannot ask. An approved change is finished
first; a small window says so when that takes a while.

The service starts again when you open gh-gate, and also the next time you log in to your Mac, even if
the app does not open then. Agents can ask from that moment and your automatic approval rules work, but
no notifications appear until you open gh-gate. To keep the service off, switch off this Mac on its page.

To keep it running, turn on **Keep the approval service running after quitting**. **Launch at login**
starts the app quietly in the menu bar.

## If something does not work

- **Setup asks you to rename the app.** Finder calls a second download "gh-gate 2". Quit it, move the
  older one to the Trash, rename the new one to "gh-gate" and open it again.
- **"gh-gate: command not found".** Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zprofile`
  (with bash to `~/.bash_profile`), open a new Terminal window and restart your agent. Setup shows this when it applies.
- **"gh-gate is not signed in to GitHub".** Open **Setup** and choose **Sign In…**.
- **"GitHub no longer accepts gh-gate's login".** The login was withdrawn, for example on github.com or by
  your organization. Open **Setup** and sign in again.
- **"gh-gate's GitHub login may not change files in .github/workflows".** You signed in to `gh` without
  access to workflows. Run `gh auth refresh -h github.com -s workflow` in Terminal and repeat the request.
- **Deleting a repository is refused.** GitHub gives `gh` no right to delete repositories at first, and
  gh-gate does not ask for it. To allow it, run `gh auth refresh -h github.com -s delete_repo` in Terminal.
- **"Your GitHub CLI is too old".** gh-gate needs `gh` 2.57.0 or later. Update it, for example with
  `brew upgrade gh`.
- **"gh-gate does not seem to be running".** Open the app. **Setup** says "gh-gate is ready" only while
  the approval service runs, and has a **Start** button when it does not.
- **The service does not start or stops again.** Open the page of this Mac and choose **Show Service Log**, or read
  `~/Library/Logs/gh-gate/daemon.log`.
- **This Mac shows "Reconnecting".** The service runs but has not answered yet. On a busy Mac a
  start can take a minute. If it stays like this, choose **Restart** on its page. An approved change is finished first.
- **"GitHub changed".** Someone changed the same thing after the request was made. Refresh the request
  and review it again.
- **A request failed half way.** Its page lists the finished steps. `gh-gate recover ID` checks what
  arrived on GitHub without writing.
