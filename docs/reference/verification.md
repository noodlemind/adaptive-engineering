# Verification & Formal V&V

AE offers four kinds of deterministic evidence. Use the cheapest one that can decide the property you care about.

| Question | Use |
| --- | --- |
| Does the changed code behave as the plan promised? | [`ae verify`](#behavioral-checks) |
| Does the code respect the architecture? | [`ae graph audit`](#architectural-audits) |
| Does an invariant hold across orderings or inputs that tests rarely reach? | [`ae formal`](#formal-verification) and `proof: formal` checks |
| Does the product work the way a person uses it? | [A product verification drive](#product-verification-drives) |

## Behavioral checks

```bash
ae checks list          # what is configured, and where
ae checks run unit      # run one named check
ae verify               # run the checks the active plan requires
```

`ae verify` runs the plan's named checks without a shell and records each result against the exact files it covered. Delivery passes only when:

- every required check passes on the current code;
- required reviews are collected and no critical finding is open;
- at least one check with `proof: behavior` proves the change.

A missing check is not a pass. A check that finds nothing to run, or falls back to a command with no declared proof, is inconclusive. Changing the code, a locked spec, the plan's criteria, or the project's policy or checks makes the evidence stale, and `ae verify` must run again. Evidence also expires, after 24 hours unless your policy sets `evidence_ttl_hours`.

A pass means these checks passed on these bytes. Whether the checks are good enough is a judgment for you, the Engineer and the reviewers. See [Named checks](project-setup.md#named-checks) to configure them.

## Architectural audits

`ae graph audit` reads the import graph and reports broken boundary rules, circular dependencies, orphan modules and unused exports.

```bash
ae graph audit                        # report
ae graph audit --fail-on-violations   # exit nonzero on a broken rule or a cycle
```

Cycles and orphans need no configuration. Boundary rules come from an optional `.ae-project/boundaries.yaml`:

```yaml
schema: 1
entryPoints:
  - src/main.ts
rules:
  - id: domain-stays-pure
    description: Domain code does not import infrastructure
    from: src/domain/**
    deny:
      - src/infra/**
```

| Field | Meaning |
| --- | --- |
| `entryPoints` | Files that nothing imports on purpose, so they are not reported as orphans |
| `from` | The files a rule applies to (required) |
| `deny` | Imports the rule forbids |
| `allowOnly` | The only imports the rule permits |
| `allow` | Exceptions to `deny` or `allowOnly` |

Orphans and unused exports are advisory and never fail the audit. To enforce the rules on every delivery, register the `--fail-on-violations` command as a named check.

To explore the same graph, use `ae graph deps`, `dependents`, `path`, `explain` and `impact`. They describe imports in the current worktree, not runtime calls, and they report what they could not resolve.

## Formal verification

Reach for a formal check when a failure would be costly and tests rarely hit it: lock expiry, retry interleavings, crash recovery, access rules.

| Command | Purpose |
| --- | --- |
| `ae formal detect` | Find the verifiers installed on this machine |
| `ae formal status` | Report whether each spec still matches the code it covers |
| `ae formal audit --spec <path>` | Reject incomplete proofs in a spec |
| `ae formal statechart <spec.tla> --view <view.mjs>` | Turn a TLC run into a Mermaid chart with the shortest failure path |

AE does not bundle or download a verifier. Install the ones you need.

### Choose a tool

| Property | Tool |
| --- | --- |
| Event ordering, retries, locks, state machines | TLA+/TLC or Quint |
| Policy, access rules, arithmetic guards | Z3 or design by contract |
| Memory safety, bounds and overflow in C or Rust | CBMC or Kani |
| Invariants at any size | Lean 4 or Coq |
| No tool fits the code | Property and fuzz tests on the real code |

### Register a formal check

```yaml
version: 1
checks:
  lease-model:
    command: ["tlc", "-config", "specs/lease.cfg", "specs/lease.tla"]
    proof: formal
    formal:
      tool: tlc
      spec: specs/lease.tla
      covered_files: ["src/lease/**"]
      sync_commit: 4f2c9ab
      bounds: "2 workers, 3 retries"
      negative_control: "Removed the expiry guard; TLC reported a double grant"
```

Ask the Engineer to write the spec and prepare this entry. As with any check, you approve the command with `ae trust approve` before it runs.

### Keep proofs honest

- **No unfinished proofs.** `ae formal audit`, `ae checks run` and `ae verify` fail on `sorry`, `Admitted.`, `native_decide`, a custom `axiom`, a Z3 `unknown`, a TLC run with unchecked rules or no states, and a TLC config with no invariants.
- **A negative control for every check.** Before relying on a check, break the property on purpose in a scratch copy, confirm the check fails, then revert. Record what you did in `negative_control`. The Harness stores that note; it does not run the fault for you.
- **Drift is visible.** `ae formal status` compares `covered_files` with `sync_commit` and reports `in-sync`, `stale`, `untracked-sync` or `missing-spec`. `ae orient` raises the same alert at the start of a task.
- **Behavior still needs proof.** A formal check proves the model, within the bounds you recorded. It never replaces a required `proof: behavior` check.

The Engineer follows the [formal verification](../../packages/ae/corpus/skills/create-primitive/references/formal-verification.md) and [maintenance](../../packages/ae/corpus/skills/create-primitive/references/maintain-formal-verification.md) guides.

## Product verification drives

A drive proves a real user path: start the product, check that it is ready, act, observe the result, save the evidence and clean up. The steps live in a recipe in your repository, so every session drives the product the same way.

AE looks for a recipe in this order:

1. the one the accepted plan names;
2. the only `.cursor/skills/verify-*/SKILL.md`;
3. `docs/verification/SKILL.md`.

If several match, AE reports the ambiguity and you choose.

To create a recipe, ask the Engineer. It is ordinary Deliver work with a plan and a gate. The recipe has six sections (Launch, Doctor, Drive, Evidence, Cleanup and Helpers), and a `features/` map with one file per feature describing how a person reaches it and how to drive it. The first version covers about three features and says so.

For a visible change, the Engineer picks the affected features, and their drives become required checks. A drive cleans up only what it started and keeps its evidence even when it fails. If a feature cannot be reached, the report says what was missing. A failing assertion is a defect to fix, not a test to rewrite, unless you accept a change to the spec.

A drive on your machine proves that build on that machine. It does not prove that an editor loaded AE's hooks; see [Supported Hosts](../hosts.md#check-a-host).
