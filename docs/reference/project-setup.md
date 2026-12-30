# Project Setup & Trust

How to initialize a repository, choose where its configuration lives, approve what AE may run, and set the optional extras. For a guided first run, use the [Quickstart](../getting-started.md).

## Initialize a repository

```bash
ae init-repo          # private configuration, nothing added to your repository
ae trust approve      # after you have read the policy and checks
```

| Option | Effect |
| --- | --- |
| `--shared` | Write `.ae-project/` in the repository for your team to review and commit |
| `--trust` | Approve the initialized policy and checks in the same step |
| `--attach cli` | Add a managed AE section to `AGENTS.md` |
| `--attach mcp` | Add the AE server to `.mcp.json`; a customized `ae` entry is reported and kept |
| `--attach both` | Both of the above |
| `--dry-run` | Show the file changes without writing them |

`init-repo` keeps policy and checks you already have. It does not guess at test commands; the Engineer proposes those on the first Deliver task.

If the repository has no spec or architecture record yet, `ae prepare` writes starters at `docs/specs/overview.md` and `docs/adr/0000-architecture.md`. It never overwrites an existing file.

## Private and shared configuration

| | Private (default) | Shared |
| --- | --- | --- |
| Location | `~/.ae/projects/<repo-id>/authority/` | `.ae-project/` in the repository |
| Who sees it | You | Everyone with the repository |
| Created by | `ae init-repo` | `ae init-repo --shared` |

AE uses one source or the other and never merges them. If `.ae-project/` exists, it is the source.

| File | Holds | Needs approval |
| --- | --- | --- |
| `policy.yaml` | Enforcement mode, gate and evidence lifetimes, exemptions and waivers | Yes |
| `checks.yaml` | [Named checks](#named-checks) | Yes |
| `routing.yaml` | Which skills, instructions and reviewers apply to which files | Yes |
| `config.yaml` | Project-scoped [settings](#configuration) | Yes |
| `boundaries.yaml` | Import rules for [`ae graph audit`](verification.md#architectural-audits), read from `.ae-project/` unless you pass `--boundaries` | No; it runs nothing |

Runtime state stays outside the repository, under `~/.ae/checkouts/<checkout-id>/`. AE refuses a state home inside the product checkout.

## Named checks

A named check is a command that proves something about your code. The Engineer reads your test setup and proposes entries through `ae checks configure`; you review them. The writer changes only the checks it names, refuses to overwrite a concurrent edit, and never runs a command or grants trust.

```yaml
version: 1
checks:
  unit:
    command: ["npm", "test"]
    timeout_seconds: 600
    proof: behavior
```

Commands are argv arrays and run without a shell. `proof` is `behavior` (the default), `type-check` or `formal`. Delivery needs at least one `behavior` check; the others add to it.

### Run only related tests

A check can append the tests related to a change:

```yaml
checks:
  unit:
    command: [node, --test]
    proof: behavior
    related_tests: js
    max_related_tests: 3
    fallback_command: [node, --test]
    fallback_proof: behavior
```

| Field | Meaning |
| --- | --- |
| `related_tests` | `js`, `py`, `django`, or `true` to detect |
| `max_related_tests` | Limit from 1 to 10, default 3. Tests edited in the change always run. |
| `fallback_command` | Runs when no related test is found |
| `fallback_proof` | What the fallback proves: `behavior` or `type-check` |

Without a match or a fallback, the check is inconclusive. So is a fallback with no `fallback_proof`. Formal checks cannot declare a fallback.

## Trust

AE runs no project-defined command until a person approves it.

```bash
ae trust status     # which files are pinned, and whether they changed
ae trust approve
ae trust revoke
```

- Approval belongs to one person on one machine. Cloning a repository never carries it over.
- It covers the exact bytes of the policy, checks, routing and configuration files. Change one, and approval is withdrawn until you review it again.
- Run `ae trust approve` yourself. AE's hooks stop the agent from running it, but the command cannot tell who typed it.
- Installing or upgrading AE, or passing a health check, grants nothing.

Trust and readiness are separate. A project can be trusted and still have no usable check, in which case `ae verify` cannot pass. AE trust also does not answer your editor's own permission prompts.

In a new worktree, a shared `.ae-project/` that Git ignores is not carried over, and AE reports the missing policy instead of creating a second copy. Settle checks and trust before the final review: changing either makes an earlier review packet stale.

## Configuration

```bash
ae config show
ae config set exec.timeout_seconds 300 --scope project
ae config unset ae.home
```

| Key | Default | Purpose |
| --- | --- | --- |
| `ae.home` | `~/.ae` | Where AE keeps its state |
| `exec.timeout_seconds` | `600` | Time limit for an executed process |
| `exec.allow_env` | none | Environment variables passed to executed processes |
| `exec.network` | `allow` | `deny` blocks network access where the platform supports it |
| `exec.bash_enabled` | `true` | Whether `ae bash` may run a shell |
| `checks.env_allowlist` | `false` | Apply the environment allowlist to named checks too |
| `runs.retention_days` | `30` | Days of run history to keep |
| `blink.home`, `blink.mode`, `blink.notebook` | off | [Blink storage](#blink-storage) |

Where both scopes set an execution limit, the stricter value wins. `ae.home`, `blink.home` and `blink.mode` are user settings only. `--ae-home` overrides `ae.home` for one command, and `AE_HOME` overrides it for a shell.

### Blink storage

Blink is an optional Markdown workspace. Point AE at one to keep plans, learnings, Repository Knowledge Base sections and API notes there as readable files:

```bash
ae config set blink.home ~/blink
ae config set blink.mode dual
```

| Mode | Storage |
| --- | --- |
| `fs` (default) | AE's own state directory |
| `dual` | Both |
| `blink` | The Blink workspace |

Each repository gets its own `project/<repo-id>` notebook, or the one you name in `blink.notebook`. AE uses the Blink CLI, not its MCP server.

### API connections

`ae api` lets the Engineer call an HTTP API without seeing the credential:

```bash
ae api register tickets --url https://tickets.example.com/api --auth bearer
pbpaste | ae api secret set tickets      # macOS clipboard; any stdin works
ae api call tickets /v1/issues/42
```

- Secrets are read from stdin and kept in the operating system's credential store. A connection can instead point at an environment variable (`env:<VAR>`) or a 1Password item (`op://<vault>/<item>/<field>`). AE refuses secrets passed as arguments.
- A connection reaches only its own host unless you add `--allow-host`.
- Only `GET` and `HEAD` are allowed by default. Other methods need `--allow-method` on the connection and `--allow-mutate` on the call.

## Repository identity

Every checkout maps to one repository ID, taken from the `origin` remote, or from the main worktree's path when there is no remote. Linked worktrees share it.

Adding or renaming a remote changes the ID. To bring plans and learnings across:

```bash
ae knowledge migrate-store --dry-run
ae knowledge migrate-store
```

This copies missing files and leaves the originals in place. See [Migrating to ae](../migration/ae.md#after-the-repository-rename) for keeping an old store under a new ID.

## Teams and CI

Check `ae --version` on each machine; AE does not enforce a version per repository.

The supplied workflow template, `.github/workflow-templates/harness-plan-verification.yml`, runs plan diagnostics by hand against a committed plan. It does not transfer anyone's approval, run your checks or prove that a delivery finished. Keep your normal CI for that.
