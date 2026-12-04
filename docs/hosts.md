# Hosts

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

### Choose where AE saves its state

```bash
ae host setup --host claude-code --state-directory "$HOME/Engineering/AE State"
ae install --target cli --state-directory "$HOME/Engineering/AE State"
```

Use either command for the host you are setting up. `--state-directory` saves a per-user default for future AE CLI runs and host setups. The directory must be outside the product checkout. It holds plans, learnings, private memories, project configuration, indexes and trust approvals. An explicit setup selection applies even when `AE_HOME` is set. For later commands, `AE_HOME` can override the saved default and `--ae-home` selects a root for one call. When both setup flags are present, `--state-directory` and `--ae-home` must name the same directory.

Setup leaves previously saved records at their existing paths. A fresh directory starts with its own trust approvals. To carry state forward, follow [the explicit state migration](migration/ae.md#move-existing-saved-work) before selecting the destination.

Installed integrations that pin a state directory keep that binding until refreshed. After changing the default, run `ae host setup --host <id>` for each additional native integration you want to use with it. For Copilot hosts, rerun setup with the new `--state-directory` so existing VS Code profile bindings are updated. For native hosts, `ae host status --host <id>` reports the configured state directory. Hosts you originally configured with explicit config or skills paths still need those paths for updates.

For the terminal host, its default integration also lives under the state directory. Use `ae host setup --host terminal --state-directory <path>` when switching to a different directory.

### Start the Engineer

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

The installer writes one flat Copilot hook bundle under the selected `COPILOT_HOME/hooks`. Both VS Code session targets can use this format. The Copilot harness discovers its user hooks from `COPILOT_HOME` or `~/.copilot`; `chat.hookFilesLocations` is for the legacy Local harness. If you selected a custom Copilot home, make that same home available to the session's execution host. The hook launcher and workspace-bound MCP server use the Node executable selected during setup. If Node moves, rerun `ae upgrade` from the intended Node installation using the same home overrides.

`ae doctor --target vscode` checks installed assets and exercises hook scripts in a fixture. In the actual Copilot session, check the Session Target and look for AE under **Chat: Open Customizations → Hooks / MCP Servers**. Confirm that an AE tool runs against the checkout shown in the session. Follow the [VS Code delivery qualification](reference/vscode-delivery-qualification.md) for the full check.

## Details

### Setup guarantees

`ae host setup`, `status` and `remove` take `--host`, optional `--config-home`,
`--skills-home` and `--ae-home`, plus `--json`. Use the same root overrides for
later status/removal. `--dry-run` reports intended mutations without publishing
them. Setup tracks file ownership, merges owned hook groups with existing user
configuration and refuses conflicting unowned or modified assets. Removal
preserves user changes and unrelated configuration; it does not remove project
state or approve trust.

| Host | Default configuration | Default skills | Important boundary |
| --- | --- | --- | --- |
| Claude Code | `~/.claude` | `~/.claude/skills` | Main-agent delegation and subagent mode have different capabilities. |
| Codex | `~/.codex` | `~/.agents/skills` | Review/trust configured hooks with `/hooks`; parent permissions remain authoritative. |
| Cursor | `~/.cursor` | `~/.cursor/skills` | Stop follow-up is advisory and bounded, not hard completion blocking. |
| Terminal | `<AE_HOME>/terminal` | `<AE_HOME>/terminal/skills` | Manual CLI use; no native hooks or isolated agent registration. |

`AE_SKILLS_HOME` selects the native skill root independently of the configuration
root. This lets direct CLI reads and native activation checks resolve Codex's
separate skills directory rather than infer it from `~/.codex`. Host setup
translates known corpus-root references and supplies matching instruction
criteria. Native before/after-tool, context and completion bridges reuse the
existing kernel. Unknown native tool effects are refused; an arbitrary MCP
namespace is not a blanket read-only exception.

Setup reports declared capabilities and `nativeQualification: unverified`.
Neither generated configuration nor automated event fixtures proves the host
loaded its hooks, blocked an actual native edit, or completed a model-driven
journey. No user host configuration or trust is changed by this repository's
automated disposable fixtures. Qualify the actual runtime/version, surface, OS,
settings and mutation paths before relying on a native enforcement claim.

### Native personal resources

`ae resources create skill <name> --file - --copilot-home <config> --skills-home <skills>`
accepts a schema 1 JSON decision on stdin containing the complete skill text.
It requires a current selected-host binding and validates the skill before
publication. Shipped setup-owned skills cannot be replaced by this writer;
changing a personal skill requires its observed `expectedDigest`. Personal
skills survive host removal.

`resources list`, `show` and `validate` with the same selected roots discover
native skills and inspect managed role/rule bytes. This is resource-format and
asset-integrity evidence, not native invocation proof. `resources create agent|instruction` accepts schema 1 canonical host-neutral text and projects it through the selected native writer. It requires direct authorization or a current matching standing grant; updates require the observed native `expectedDigest`. The writer cannot replace arbitrary unowned or setup-owned assets. Personal roles begin pending reload; approved delegation reconciliation and an exact source-bound first-invocation action receipt allow a controlled native availability check. Only the correlated successful completion marks that current role available. The retained observation reports `loadedSourceHash: unverified`, since a hook event does not attest a host's cached definition. Codex instruction files are context-routed. Terminal resources remain manual. Refuse an unmapped type rather than using a Copilot-format fallback.

### Local tools and portable distribution

`ae mcp serve --workspace <repo> --copilot-home <config> --skills-home <skills>`
starts a local stdio server bound to the selected workspace and roots. Its twelve
fixed tools forward authored decisions and operations to the existing CLI;
there is no new model loop, network listener or generic shell/tool broker. The
implemented compatibility versions are `2025-11-25`, `2025-03-26` and
`2024-11-05`; the server does not claim the 2026 per-request MCP protocol.
Existing trust, native skill-read evidence, review and proof requirements still
apply. MCP guards routed AE operations, not unrelated host tools.

`ae_checks_list` reports the bound workspace's selected check source and digest.
`ae_status` with `trustOnly: true` reads current project trust for that same
checkout and AE state directory. After terminal approval, the Engineer rechecks
that binding before it resumes the plan.
`ae_checks_configure` forwards the bounded configuration decision without
executing its commands or granting trust, so MCP delivery has the same recovery
path as the CLI.

`ae install --configure-vscode` also configures this server in the VS Code user
profile. The Copilot harness can receive the eligible profile definition by editor
forwarding. With the server available, startup resolves `${workspaceFolder}` and
keeps that checkout bound for the server's lifetime. Reconnect in the opened
worktree to bind its root. Setup preserves other servers and approval settings.
Native MCP trust remains a host decision. Authored configuration conflicts are
reported before installation writes.
`ae upgrade` refreshes profiles already configured for the selected Copilot home.
When the owned profiles agree, a bare upgrade reuses their AE and skills homes.
Use `--configure-vscode` to configure previously unconfigured profiles.

Plan tools advertise action-specific decision schemas. Orient, status and plan
operations return a shared `workflow` containing the current plan revision and
candidate decisions. These facts grant no mutation authority. Where a supported
host supplies user-prompt events, new intent stays pending until a successful
plan decision records its disposition. Direct managed-plan edits are refused;
missing host observations remain explicitly unobserved.

`ae host export --output-directory <new-directory> --workspace <repo>` writes an
Agent Plugins 1.0 package into a new directory. It contains skills, specialist
judgment criteria and an MCP configuration explicitly bound to that existing
Git workspace. The client still needs a compatible installed `ae` CLI and
Node.js >=20. Export does not install hooks or native agents, embed credentials,
grant trust or establish independent review provenance. Export again for a
different workspace; the plugin directory is never inferred to be the product.
