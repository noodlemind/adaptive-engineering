# Maintain repo-local formal verification

A formal check proves a property only of what it describes. The silent failure mode is not a red check — it is a check that stays green after refactors or merges because the spec now describes code that no longer exists.

Adaptive Engineering tracks `covered_files`, `spec`, and `sync_commit` on every `proof: formal` entry in `.ae-project/checks.yaml`. Whenever `ae formal status --json` or `ae orient` (`repoDelta.staleFormalChecks`) reports `stale` or `missing-spec`, run this 6-step upkeep pass before trusting the check.

## Outcomes

Classify every check into one explicit outcome:
- **`in sync`**: No change since `sync_commit` alters modeled behavior, and the check passes.
- **`updated`**: Covered code changed, the spec/harness now matches current code, and both rerun + fresh negative control pass.
- **`bug`**: The spec accurately describes current code and the code violates the invariant (or `updated` + `bug`). Report the bug separately; do not weaken the spec.
- **`blocked`**: The check could not be aligned or executed cleanly (`missing-spec`, missing toolchain, or unresolved ambiguity). Advance nothing.

## Edit scope

Update only formal models, harnesses, `.ae-project/checks.yaml` metadata, and formal verification notes during maintenance. Do not alter product behavior silently or weaken invariants to turn a failing check green.

## 6-Step maintenance pass

1. **Discover stale checks:** Run `ae formal status --json` (and `ae kb delta --json`) to list each `proof: formal` check, its `syncCommit`, `coveredFiles`, and `changedCoveredFiles`.
2. **Run as-is first:** Execute the current check before editing anything (`ae checks run <name> --json`). A pass here only confirms the *old* abstraction still holds; a failure may be drift or a real bug.
3. **Inspect changes from `sync_commit..HEAD` (including new state writers):** Inspect diffs across `changedCoveredFiles`, renamed/moved/split functions, and any **new writers** touching the same guarded state, lock, or invariant. Classify each change:
   - *No effect*: formatting/comments or untouched paths (verify against code, not just commit messages).
   - *Drift*: atomic step split/merged, new branch/transition added, guard relocated, or value domain changed.
   - *Intentional promise change*: requirements/tests/commits prove the intended contract changed (cite exact evidence).
   - *Potential regression*: code changed without contract evidence -> candidate `bug`.
4. **Update from code, not from test output:** Update the spec/harness directly from current implementation lines (1 indivisible code step = 1 model step), keeping existing bounds unless code changes invalidated them.
5. **Rerun, anti-cheat audit, and prove it can still fail:**
   - Run `ae formal audit --spec <path> --json` and `ae checks run <name> --json`.
   - **If passing (`updated`)**: Run a fresh scratch-fault negative control against the updated code (temporarily break the guard/step on a disposable copy, verify detection, revert) so the updated spec is proven not vacuous.
   - **If failing (`bug` candidate)**: Replay every counterexample step against real code; fix spec drift if the step is impossible, or report the confirmed code bug with introducing commit, plain-English steps, and reproduction evidence.
6. **Advance `sync_commit`:** Update `formal.sync_commit` (and `covered_files` if files moved) in `.ae-project/checks.yaml` via `ae checks configure --file - --json` **only** when outcome is `in sync` or `updated` (never advance for `blocked`). Request fresh human trust approval (`ae trust approve`) since check config changed.
