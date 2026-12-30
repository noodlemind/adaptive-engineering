# Supported Hosts

AE runs inside the coding host you already use. `ae host setup` installs the Engineer, the skills, the specialist agents and the lifecycle hooks into that host's own configuration directory.

| Host | `--host` | Hooks | Stop hook blocks completion | Isolated specialist tools |
| --- | --- | --- | --- | --- |
| Claude Code | `claude-code` | Yes | Yes | Yes |
| Codex | `codex` | Yes | Yes | No |
| Cursor | `cursor` | Yes | No, advisory | No |
| Terminal | `terminal` | No | No | No |
| GitHub Copilot (legacy) | `copilot-vscode`, `copilot-cli`, `copilot-intellij` | VS Code and CLI | See [Legacy Copilot setup](#legacy-github-copilot-setup) | — |

## Set up a host

```bash
ae host list
ae host setup --host claude-code --dry-run   # show what would change
ae host setup --host claude-code
ae host status --host claude-code
```

The legacy aliases `vscode`, `cli`, `intellij` and `claude` are still accepted for `--host`.

Setup records which files it owns. It merges its hook groups into your existing configuration and refuses to overwrite files it does not own or files you have changed.

Then start the Engineer in that host:

| Host | Start the Engineer |
| --- | --- |
| Claude Code | `/engineer <what you want>` |
| Codex | Mention `$engineer` in your request. Review and trust the new hooks with `/hooks` first. |
| Cursor | `/engineer <what you want>` |
| Terminal | Point any agent at `<AE_HOME>/terminal/skills/engineer/SKILL.md` and let it run `ae` |
| GitHub Copilot | Select `@engineer` in Copilot Chat |

## Hooks apply to every repository

Host setup writes hooks into your user-level host configuration, so they run in every repository you open with that host, not only the ones where you ran `ae init-repo`. Under the default `enforce` mode, an edit with no accepted plan and gate is denied, even in a repository that has never used AE.

To try AE without blocking other work:

- Start the host with `HARNESS_ENFORCEMENT=observe` (or `warn`) in its environment. Hooks then explain what is missing without denying the edit.
- Or remove the integration when you are done: `ae host remove --host <id>`.

## Check a host

Use `ae host status --host <id>`. It reports owned files, configuration drift and declared capability limits.

`ae doctor` and `ae status` describe the legacy Copilot installation. On a Claude Code, Codex, Cursor or terminal setup they report a missing Copilot install and failing Copilot checks. That is expected; use `ae host status`.

## Upgrade and remove

After you update the `ae` package, refresh each host you set up:

```bash
ae upgrade --host claude-code
```

Pass the same `--config-home`, `--skills-home` and `--ae-home` overrides you used for setup. Upgrade refreshes owned files and hook commands and reports any file you modified as a conflict instead of overwriting it.

```bash
ae host remove --host claude-code --dry-run
ae host remove --host claude-code
```

Removal deletes unchanged AE-owned files and hook groups. It keeps your changes, unrelated configuration, personal skills and all project state.

## Legacy GitHub Copilot setup

AE began as a GitHub Copilot customization set, and the original installer remains for existing users:

```bash
ae install --configure-vscode   # VS Code: agents, skills, instructions and hooks in ~/.copilot
ae install --target cli         # Copilot CLI
ae install --target intellij    # IntelliJ IDEA (no lifecycle hooks)
ae doctor --target vscode       # health of the installed surface
```

`ae host setup --host copilot-vscode` (or `copilot-cli`, `copilot-intellij`) runs the same installer. IntelliJ customizations can be healthy while native lifecycle hooks are unavailable, so edits there are not gated.

The installer writes one hook bundle under `COPILOT_HOME/hooks`. The Copilot harness finds it in `COPILOT_HOME` or `~/.copilot`, so if you chose a custom home, set it in the environment that runs the session. Hooks and the MCP server use the Node executable from setup; if Node moves, rerun `ae upgrade` with the same home overrides.

Refresh an existing Copilot install with `ae upgrade --host copilot-vscode` (or `copilot-cli`, `copilot-intellij`). `ae upgrade --require-existing` refuses the upgrade when the selected lock is missing. Remove VS Code or CLI with `ae uninstall --target vscode` (or `cli`). Remove IntelliJ with `ae host remove --host copilot-intellij`. `ae uninstall --target` refuses a Copilot home shared by multiple surfaces; run `ae uninstall` without `--target` only when removing all of them.

`ae doctor --target vscode` checks the installed files and tries the hook scripts on a fixture. It cannot see your live session. In VS Code, open **Chat: Open Customizations → Hooks / MCP Servers**, look for AE, and confirm that an AE tool runs against the checkout you have open. The [VS Code delivery qualification](reference/vscode-delivery-qualification.md) has the full check.

## Details

### Setup guarantees

`ae host setup`, `status` and `remove` accept `--config-home`, `--skills-home` and `--ae-home`. Use the same values each time. None of them approves trust or changes project state.

| Host | Configuration | Skills | Limits |
| --- | --- | --- | --- |
| Claude Code | `~/.claude` | `~/.claude/skills` | The main agent and subagents have different capabilities. |
| Codex | `~/.codex` | `~/.agents/skills` | Trust the hooks with `/hooks`. The parent session's permissions still apply. |
| Cursor | `~/.cursor` | `~/.cursor/skills` | The stop follow-up is advisory; it cannot block completion. |
| Terminal | `<AE_HOME>/terminal` | `<AE_HOME>/terminal/skills` | You run the CLI. No hooks and no isolated agents. |

Hooks refuse a tool when they cannot tell what it changes. Coming from an MCP server does not exempt it.

Setup reports `nativeQualification: unverified`. Generated files and passing fixtures do not prove that your host loaded the hooks or blocked a real edit. Before you rely on enforcement, try it on the host version, operating system and settings you use.

### Personal skills and roles

`ae resources create skill <name> --file -` adds a personal skill to a host from a JSON decision on stdin, after validating it. `create agent` and `create instruction` do the same for roles and rules, and need your direct authorization or a standing grant that covers them.

These commands cannot replace a file that setup owns or one AE does not manage. Personal skills survive `ae host remove`. `ae resources list`, `show` and `validate` check format and integrity, not whether the host uses the resource.

### MCP server

`ae mcp serve --workspace <repo>` starts a local stdio server for one repository. It offers a fixed set of AE tools that call the same CLI, with the same trust, review and proof rules. It has no model loop, network listener or general shell tool, and it governs only AE operations, not your host's other tools.

`ae install --configure-vscode` registers the server in your VS Code profile and leaves other servers and approval settings alone. A running server stays bound to the checkout it started in, so reconnect after you open a worktree.

### Portable package

`ae host export --output-directory <new-directory> --workspace <repo>` writes an Agent Plugins package with the skills, reviewer criteria and an MCP configuration for that repository. The client still needs Node.js 20 or later and a compatible `ae`. The package contains no hooks, native agents or credentials and grants no trust. Export again for each repository.
