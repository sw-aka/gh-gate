# Setting up your agents

gh-gate works with any agent that can run a command. There are two ways to set one up:

- [In a sandbox](#in-a-sandbox). The agent cannot reach your GitHub login, so asking you is the only
  way to change GitHub. Use this when it matters.
- [Without a sandbox](#without-a-sandbox). A guardrail blocks the usual direct commands and points
  the agent to gh-gate. Easy to set up, and **not a security boundary**: the agent runs as you and
  can get around it.

Both use the same command, and neither needs a GitHub token for the agent. `gh-gate` takes most
options of `gh`:

```sh
gh-gate clone owner/repository                  # get the code
gh-gate api repos/owner/repository/pulls/12     # read, here a pull request
gh-gate push                                    # publish the current branch, after your approval
gh-gate pr create --title "..." --body "..."    # open a pull request, after your approval
gh-gate test                                    # a harmless request to try it out
```

## When a command is cut off

A `gh-gate` command waits up to 30 minutes for you. Many agents stop a command, or move it to the
background, after a few minutes. Nothing is lost: the request stays open, and the command printed its ID
before it began to wait. But the agent sees a failed command and may ask you a second time.

- **Tell the agent.** The [skill](../skill/gh-gate/SKILL.md) explains it, and the guardrail installs the
  skill. Without the skill, put this in your agent's instructions: "Submit with `--no-wait`, then run
  `gh-gate status ID --wait` in the background. If it is cut off, run it again. Do not send the request
  again."
- **Or raise the limit** for commands in your agent's settings to more than 30 minutes, if it has one.

`gh-gate list` shows the open requests of the current repository, without reads.

## Without a sandbox

Open **Setup** in the app and turn on the guardrail for Claude Code or Codex. The app shows every
file it will change before it does. Or use the command:

```sh
gh-gate guard preview --agent claude     # what would change; writes nothing
gh-gate guard install --agent claude     # or: --agent codex
gh-gate guard status
gh-gate guard uninstall --agent claude
```

What it adds:

| | Claude Code | Codex |
|---|---|---|
| Hook that checks each shell command | one entry in `~/.claude/settings.json` | one entry in `~/.codex/hooks.json` |
| Command rules | | `~/.codex/rules/gh-gate.rules` |
| Skill that explains gh-gate | `~/.claude/skills/gh-gate/SKILL.md` | `~/.agents/skills/gh-gate/SKILL.md` |

If you moved these folders with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, gh-gate follows: the app asks your
login shell (zsh, bash or fish), and Setup shows the folder it uses and warns when the shell gave no answer. `--config-dir` names another one.
**Settings > Uninstall** takes the guardrail out of every folder it was added to.

Your other settings keep their order and form. Turning the guardrail off takes out only what was
added. Start a new agent session after a change. **Codex** runs a new hook only after you look at it
once: start `codex`, enter `/hooks` and trust the gh-gate entry. Until then only the command rules
apply, and those match just the start of a command.

Try it without an agent:

```sh
gh-gate guard check 'git push origin main'      # Blocked by gh-gate. ...
gh-gate guard check 'gh pr view 12'             # Allowed.
```

If it blocks a command that does not write to GitHub, that is a bug worth reporting. What the
guardrail cannot see is listed in the [security model](security.md#the-guardrail).

## In a sandbox

A sandbox works if it holds the whole agent and can do three things.

1. **Allow one socket and one command.** The agent must be able to connect to
   `~/Library/Application Support/gh-gate/agent/agent.sock`, and to read and run
   `~/.local/bin/gh-gate` and the app it links to, for example `/Applications/gh-gate.app`.
2. **Hide your GitHub login and gh-gate's own files.** No access to `~/.config/gh`, the Keychain,
   `~/.ssh`, git credential helpers, or `~/Library/Application Support/gh-gate` apart from the socket.
3. **Limit writing** to the agent's workspace and temporary folders. The
   [security model](security.md#what-the-sandbox-must-do) lists what must stay out of reach and why.

**The agent needs no GitHub token**, also not for reading. Do not pass `GH_TOKEN` or `GITHUB_TOKEN` to the
sandbox, and do not open the network to GitHub. gh-gate reads for the agent:

| Repository | What happens |
|---|---|
| Public | Read without asking and without your login. The agent sees what everybody sees |
| Private | gh-gate asks you. Approve once, or choose **Always allow reading this repository** |
| All, also private | A switch under **Settings > Reading GitHub** on the page, off by default. With it on, any agent can read everything your login can see without asking, also one that a web page or a file has misled |

Job logs always need their own permission. The [security model](security.md#reading) has the details. If
`gh` in the sandbox stops because it cannot read its settings, that is fine: gh-gate treats it as "no login".

Install the skill too: copy `skill/gh-gate/SKILL.md` to where your agent loads skills, or
press **Show the Agent Skill** in Setup.

Then check from **inside** the sandbox:

```sh
gh-gate doctor                # nothing may be marked "open" or "problem"
gh-gate test --no-wait        # must work, and show up in the app
```

`gh-gate doctor` looks for a GitHub login, SSH keys, the key to the review page, and programs or
settings the agent could change. It also asks the service whether gh-gate itself has a GitHub login: in
a sandbox the agent should have none, and gh-gate must have one. The answer is yes or no, never which
account. It does not ask GitHub whether that login still works; a real request shows that. It sends
nothing and never prints a login. It cannot prove that a sandbox is tight, and a token it marks "check"
should not be there: the agent needs none.

### nono

[nono](https://github.com/nolabs-ai/nono) runs the whole agent in a sandbox and blocks everything that
is not allowed. Save this as `~/.config/nono/profiles/gh-gate-agent.json`:

```json
{
  "meta": { "name": "gh-gate-agent", "description": "A coding agent that changes GitHub only through gh-gate" },
  "extends": "default",
  "workdir": { "access": "readwrite" },
  "filesystem": {
    "allow": ["$HOME/.claude"],
    "allow_file": ["$HOME/.claude.json"],
    "read": ["/Applications/gh-gate.app", "/opt/homebrew"],
    "read_file": ["$HOME/.local/bin/gh-gate"],
    "unix_socket": ["$HOME/Library/Application Support/gh-gate/agent/agent.sock"]
  },
  "network": { "allow_domain": ["api.anthropic.com"] }
}
```

Then start the agent in your project:

```sh
nono run --profile gh-gate-agent --allow-cwd -- claude
```

- The example is for Claude Code. For another agent, change its settings folder and the address of its
  model. Leave GitHub out of `allow_domain`: gh-gate reads for the agent.
- **Do not add nono's ready-made Claude Code profile.** It opens the Keychain, where `gh` keeps your
  login. Without the Keychain, Claude Code cannot see its own login either: run `claude setup-token`
  once and pass the result as `CLAUDE_CODE_OAUTH_TOKEN`.
- The agent can change its own settings in `~/.claude`, and hooks there run as you when you start it
  without the sandbox. So always start it in the sandbox.

Checked with nono 0.81: gh-gate and the workspace work, and the GitHub login, the Keychain,
`ui-secret` and `api.github.com` are refused.

### Claude Code's own sandbox

This is a help, **not enforcement**. Claude Code's documentation says itself that its Bash sandbox is
not a security boundary. It covers shell commands only, not hooks, MCP servers or the built-in file
tools, and it leaves the macOS Keychain readable, where `gh` keeps your login. Use nono or another
sandbox around the whole agent when it matters.

To let gh-gate through and hide what it can hide, put this in `~/.claude/settings.json`:

```json
{
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "network": {
      "strictAllowlist": true,
      "allowUnixSockets": ["~/Library/Application Support/gh-gate/agent/agent.sock"]
    },
    "credentials": {
      "files": [
        { "path": "~/.config/gh", "mode": "deny" },
        { "path": "~/.ssh", "mode": "deny" },
        { "path": "~/Library/Application Support/gh-gate/ui-secret", "mode": "deny" },
        { "path": "~/Library/Application Support/gh-gate/requests", "mode": "deny" }
      ]
    }
  },
  "permissions": {
    "deny": [
      "Read(~/.config/gh/**)",
      "Read(~/.ssh/**)",
      "Read(~/Library/Application Support/gh-gate/**)"
    ]
  }
}
```

Do not allow `api.github.com` or `github.com` in it, and turn on the guardrail as well.

### Codex's own sandbox

Codex can allow the one socket and nothing else on the network, and hide files. This covers the
commands Codex runs, not MCP servers you add to it. Add this to
`~/.codex/config.toml`:

```toml
default_permissions = "gh-gate"

[features]
network_proxy = true      # without this, allowing the socket opens the whole network

[permissions.gh-gate]
extends = ":workspace"

[permissions.gh-gate.filesystem]
"~/.config/gh" = "deny"
"~/.ssh" = "deny"
"~/Library/Keychains/login.keychain-db" = "deny"
"~/Library/Application Support/gh-gate/ui-secret" = "deny"
"~/Library/Application Support/gh-gate/requests" = "deny"

[permissions.gh-gate.network]
enabled = true

[permissions.gh-gate.network.unix_sockets]
"/Users/YOU/Library/Application Support/gh-gate/agent/agent.sock" = "allow"
```

Checked with Codex 0.163, where `network_proxy` is still marked experimental, so run the three
commands above again after an update. `codex sandbox -- gh-gate test --no-wait` runs one in the
sandbox without starting an agent.

If a command asks to run outside the sandbox and you agree, it runs as you. Turn on the guardrail as well:
its rules apply exactly there.
