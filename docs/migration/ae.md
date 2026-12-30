# Migrating to ae

This guide is for people who used the older `harness` command, its `~/.harness` state home, or a checkout of the repository under its former name, `prompt-library`. New users should start with the [Quickstart](../getting-started.md).

The repository is now `noodlemind/adaptive-engineering`. GitHub redirects the old URLs, but update your remotes; see [After the repository rename](#after-the-repository-rename).

## Install the package

```sh
npm install -g @clype/ae
```

Then refresh the host you use:

| Host | Command |
| --- | --- |
| Claude Code, Codex, Cursor | `ae host setup --host <id>`, or `ae upgrade --host <id>` for an existing integration |
| GitHub Copilot in VS Code | `ae install --configure-vscode`, then `ae doctor --target vscode`, then reload VS Code |

A new installation provides `ae` only. During an upgrade, a legacy Copilot `harness` shim that AE owns is pointed at the new runtime; an unrelated `harness` command is left alone.

Upgrading replaces managed files. To be able to roll back, first copy your Copilot home and note the version you are leaving.

## Move existing saved work

The new CLI discovers a populated `~/.harness` and continues to use it. It starts fresh users in `~/.ae`. Installation alone therefore keeps existing plans, solutions, knowledge and indexes accessible. It does not silently move or merge them.

To move the complete saved-state home, stop other CLI processes and editor agents that could write it. Choose an absent or empty destination whose parent directory already exists:

```sh
ae migrate --from-home ~/.harness --ae-home ~/.ae --dry-run --json
ae migrate --from-home ~/.harness --ae-home ~/.ae --json
```

If earlier plans, solutions, knowledge, or trust records live inside `~/.copilot`, `ae migrate --from-home ~/.copilot --ae-home <target>` copies only those AE state and knowledge namespaces while leaving Copilot host assets (`.ae-bin`, `agents`, `skills`, `instructions`, `hooks`, `bin`) untouched in `~/.copilot`. To add missing files into an already-populated `--ae-home` without overwriting existing files, pass `--merge` (any differing files are reported as conflicts). Global CLI options such as `--ae-home` may be placed either before or after the command (`ae --ae-home <path> <command>` or `ae <command> --ae-home <path>`).

This copies every regular file and directory, including project plans, private docs and solutions, knowledge stores, indexes, domain records, settings, storage aliases and trust. It checks content hashes before publication and writes a migration receipt in the destination. Source bytes stay untouched; the original home is the rollback backup. Symlinks, special files, apparent writer locks, overlapping roots and populated destinations are refused. No file contents are sent to a model or registry.

Repeat the identical command after an interrupted run. An unpublished staging directory cannot become the selected destination; the source remains usable. A completed repeat reports `unchanged`. It does not synchronize later changes between homes. If the source has changed after migration, the command refuses to merge it.

Select the destination consistently by setting the persistent global default (which also refreshes installed host bindings) or by setting `AE_HOME` in your shell and editor launch environment:

```sh
ae config set ae.home '/path/to/ae-home'
# or per shell session:
export AE_HOME="$HOME/.ae"
```

Remove or update a conflicting `HARNESS_HOME`. Restart editor windows so hooks inherit the same selection. When both default homes contain records and no home is selected, AE refuses to guess. On PowerShell use `$env:AE_HOME = Join-Path $HOME '.ae'`; configure the same value for future editor sessions.

For each active checkout, run `ae orient`, `ae index`, and `ae index --structural`. Migrated indexes are retained; rebuild derived indexes for the selected home and repository identity. Start a fresh gate and re-run review and verification for active delivery. Frozen plan, intent-source and historical proof bytes are not rewritten or reapproved by migration. Old session references to absolute plan paths may need reorientation.

Committed `docs/` files remain in Git. To move legacy gitignored product plans and solutions through the existing layout migration, run `ae migrate --dry-run`, inspect the result, then `ae migrate` from that product checkout. User-authored global Copilot resources and team knowledge remain in the Copilot home and are preserved by the installer; `COPILOT_HOME` does not change.

To roll back saved state, select the original home with `AE_HOME` or `--ae-home`. Preserve the new home if it contains subsequent work; rollback never merges two divergent stores.

## After the repository rename

The repository ID is derived from the `origin` remote, so pointing an existing checkout at the renamed repository changes its ID. Before you change the remote, note the current ID: the directory under `projects/` in your AE home (`~/.ae` unless you set `AE_HOME` or pass `--ae-home`) named after the old remote, such as `github.com-noodlemind-prompt-library-<hash>`. Then update the remote and bind the new identity to the original store:

```sh
git remote set-url origin https://github.com/noodlemind/adaptive-engineering.git
ae knowledge migrate-store --from-id <previous-repository-id> --dry-run --json
ae knowledge migrate-store --from-id <previous-repository-id> --json
```

Both commands use the same AE home as your other `ae` commands; add `--ae-home <path>` if the old store lives elsewhere. The explicit binding keeps saved plans and knowledge at their original physical paths. It refuses an occupied destination or another binding. Repeated application is safe. Rebuild indexes for the new remote ID and refresh active-work proof. Renaming a governing document still requires the existing content-bound intent amendment.

Package metadata and documentation links already point to the renamed repository. The local directory name can remain unchanged. The `.ae-project` policy directory, `.harness` workspace records, lock filenames, JSON fields, protocol keys and historical evidence retain their existing contracts.

## Recover learnings that are still on disk

An empty `learnings/` directory does not mean learnings were deleted. AE creates the directory when it first opens a checkout, and only `ae consolidate --apply` and `ae remember` write files to it. If a learning you expect is missing, it may be stored under another ID for the same repository. From the product checkout, point the command at the home you want to repair:

```sh
ae knowledge migrate-store --ae-home ~/.harness --dry-run --json
ae knowledge migrate-store --ae-home ~/.harness --json
```

The dry run writes nothing and lists each ID it would merge under `merges`. The real run copies files the destination lacks. It never overwrites or deletes: a file that differs is reported as a conflict. A second run reports `unchanged`.

The search covers other worktrees and older spellings of the same path, learnings still in the store's Git history, a `docs/knowledge/learnings/` mirror in the checkout, and the home named by a migration receipt. It does not import learnings from unrelated checkouts.
