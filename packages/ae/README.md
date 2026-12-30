# ae — Adaptive Engineering CLI

`ae` is the Harness in [Adaptive Engineering](../../README.md). It configures a coding host from the shared corpus and runs the deterministic kernel the Engineer works through: orient, gate, verify and compound. It never calls a model on the host path.

- Package: **`@clype/ae`** · command: **`ae`** · MIT · Node.js 20 or later
- Guides: [Quickstart](../../docs/getting-started.md) · [Daily Workflow](../../docs/using-ae.md) · [Supported Hosts](../../docs/hosts.md)
- Concepts: [How AE Works](../../docs/adaptive-engineering.md)
- Agent contract: [harness-tool-contract.md](corpus/skills/references/harness-tool-contract.md)

## Install

Requires Node.js 20 or later and Git on `PATH`.

```bash
npm install -g @clype/ae
```

Or, from a source checkout:

```bash
npm install -g ./packages/ae
```

The second form links `ae` to the checkout. Then connect a host:

```bash
ae host list
ae host setup --host claude-code
ae host status --host claude-code
```

Choose `claude-code`, `codex`, `cursor` or `terminal`. The `copilot-vscode`, `copilot-cli` and `copilot-intellij` hosts run the legacy Copilot installer, as `ae install` does. After updating the package, run `ae upgrade --host <id>`. [Supported Hosts](../../docs/hosts.md) covers capabilities, removal and the hooks' global effect.

## Commands

Run `ae help <command>` for usage and options. Most commands accept `--json`, `--dry-run`, `--workspace`, `--ae-home` and `--no-color`.

### Setup

| Command | Purpose |
| --- | --- |
| `host list` / `setup` / `status` / `remove` | Connect, inspect or disconnect a coding host |
| `host export` | Write a portable Agent Plugins package for one repository |
| `mcp serve` | Serve a fixed set of AE tools over local stdio |
| `upgrade --host <id>` | Refresh a host integration after updating the package |
| `install` / `upgrade` / `doctor` / `status` / `uninstall` | Manage the legacy Copilot installation |
| `init-repo` | Set up a repository; `--shared` writes reviewable team configuration |
| `prepare` | Write starter spec and architecture documents when they are missing |
| `trust status` / `approve` / `revoke` | Review and approve the project's policy and checks |
| `checks list` / `show` / `configure` / `run` | Inspect, configure or run named checks |
| `config show` / `get` / `set` / `unset` / `validate` | Read or change [settings](../../docs/reference/project-setup.md#configuration) |
| `api list` / `show` / `register` / `remove` / `secret` / `call` / `save` | Manage and call [API connections](../../docs/reference/project-setup.md#api-connections) |
| `resources` | List, validate or create skills, agents and instructions |
| `inventory show` / `refresh` | Snapshot installed editors and extensions |
| `migrate` | Move older plans, solutions and state homes into the current layout |

`ae doctor` and `ae status` describe the legacy Copilot installation. On other hosts, use `ae host status`.

### Deliver

| Command | Purpose |
| --- | --- |
| `begin` | Inspect a task, or start a plan and check the gate |
| `review` | Prepare the review for the active plan |
| `finish` | Submit the review and learning decision, verify and complete |
| `orient` | Build the context pack; `--read` returns the full work contract |
| `plan-new` / `plan-update` / `validate-plan` | Create, amend or validate a plan |
| `gate` | Check the plan and grant the implement gate |
| `worktree --slug <name>` | Open a linked worktree for issue work |
| `review prepare` / `assemble` / `tour` | Capture a change for review, collect results, record a walkthrough |
| `verify` | Run the plan's named checks and record evidence |
| `compound` | Record a learning decision; `--insight` captures an unverified note |
| `todo` | Track the steps of a playbook |
| `route` | Show which skills and reviewers a plan would use |

[Plans & Gates](../../docs/reference/plans-and-proof.md) describes how these fit together.

### Analyze

| Command | Purpose |
| --- | --- |
| `graph deps` / `dependents` / `path` / `explain` / `impact` | Trace imports between files |
| `graph audit` | Report broken boundaries, cycles and orphan modules; see [Architectural audits](../../docs/reference/verification.md#architectural-audits) |
| `formal detect` / `status` / `audit` / `statechart` | Work with formal specs; see [Formal verification](../../docs/reference/verification.md#formal-verification) |
| `kb status` / `delta` / `show` / `sync` | Inspect and update the Repository Knowledge Base |
| `index` | Rebuild the knowledge index; `--structural` rebuilds the import graph |
| `recall` / `get` / `search` / `lookup` / `tree` | Find plans, learnings, files and symbols |

### Run and inspect

| Command | Purpose |
| --- | --- |
| `edit` / `write` / `apply` / `undo` | Edit files under the gate; only a person can `undo` |
| `exec` / `bash` | Run a process or shell command under the gate |
| `inspect config` / `permissions` / `workspace` / `tools` | Show what is in effect and where it came from |
| `run` / `events` | Browse earlier runs and the event log |
| `report` | `--growth` shows knowledge over time; `--facts` lists source-bound facts |
| `resolve` | Print the path of the `ae` CLI |

### Knowledge

Learnings live in a local store at `~/.ae/knowledge/<repo-id>/` that AE never pushes.

| Command | Purpose |
| --- | --- |
| `knowledge` | Show status, set the mode, purge, or run `migrate-store` |
| `knowledge commit repo` | Mirror active learnings into the repository, for teams that opt in |
| `consolidate` | Turn episodes into learnings |
| `remember` / `correct` | Teach a fact, or correct one |
| `learnings` | List what AE has learned here |
| `learning retire` / `dispute` / `confirm` / `promote` | Change a learning's status |
| `eval-knowledge` | Measure retrieval, without a model |

### Removed in 1.0.0

`agent`, `model`, `tui`, `domain`, `flows`, `diagrams`, `performance` and `experiment` are no longer commands. `ae agent` was an opt-in add-on for measured evaluations, never part of normal delivery.

## Output and exits

Human output is plain ASCII when `NO_COLOR` is set. `--json` output is never styled.

| Exit | Meaning |
| --- | --- |
| 0 | ok |
| 1 | command failure |
| 2 | usage, or a command-specific advisory |
| 3 | not initialized |
| 4 | needs approval |
| 5 | sync conflict |
| 6 | doctor failed |
| 7 | network |
| 130 | interrupted |

`gate` and `verify` follow the project's enforcement mode. Under `warn` or `observe` they exit 0 even when they report a failure, so scripts should read the JSON result.

## CI plan diagnostics

The manual workflow template `.github/workflow-templates/harness-plan-verification.yml` runs plan diagnostics against a committed plan, using a checksum-pinned archive. It does not transfer approvals, run product checks or prove completion. Private plans are not available in CI unless a team shares them.

## Develop

From `packages/ae/` in a source checkout:

```bash
npm ci
npm test
npm run check:repo   # repository contract tests
npm pack             # runs check:release first
```

Runtime dependencies ship inside the package, so installing it builds nothing and downloads no parsers. See [third-party notices](THIRD-PARTY-NOTICES.md).
