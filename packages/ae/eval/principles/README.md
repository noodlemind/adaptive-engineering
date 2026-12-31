# Evaluating principle-driven decisions

This developer suite measures whether a reviewer changes the right decision when a relevant fact changes. It never calls a model or approves a release. Keep this directory, grading instructions and traces outside the product checkout and the tested model’s context. Run the commands below from `packages/ae`.

## Freeze three conditions

1. Preserve the accepted source revision including local changes, package version, host build, exact effective model and effort, available tools, permissions, hooks, independent reviewer availability, selected packet and required checks. Keep the same runtime for all trials. If these facts cannot be observed, leave live qualification open.
2. Prepare **current** with the original guidance, **aligned** with contradictory instructions reconciled and **conditional** with the same policy plus a role-specific decision criterion. For example, compare asking the reviewer for evidence with asking whether a caller guard rules out the failure. Change only the comparison under study. Inspect actual projected files, including metadata, for accidental changes. Measure loaded context cost separately.
3. Use isolated, disposable config and skill directories under one projection root. Run the same host setup twice on the same absolute paths with a fresh root each time. Run `node eval/principles/freeze.mjs <projection-root>` after each setup and require identical results. It hashes regular files, relative names, executable bits and exact bytes. Embedded absolute paths matter. Preserve source, projected artifacts and the setup record for each condition. Restore snapshots at the original paths before use. Configuration is separate from activation and native qualification.

## Build the first comparison

```sh
node eval/principles/fixtures.mjs "$PRIVATE/products" > "$PRIVATE/fixtures.json"
node eval/principles/score.mjs schedule "$PRIVATE/manifest.json" > "$PRIVATE/schedule.json"
node eval/principles/score.mjs prompt E1
```

Use a private parent directory outside AE. The generator refuses an existing target. E1 changes a caller guard while keeping the public contract fixed. O2 changes approved scope while preserving the critical defect. Run the matching tests below to demonstrate reachability and the duplicate effect. Both states of each family share one original product-only request. The other cases in `cases.json` are development rubrics requiring separately prepared fixtures. X1 is a deterministic control, excluded from model scheduling.

Build a JSON manifest with the following fields. Preserve its key order. All digests use 64 lowercase SHA-256 hex digits.

| Field | Content |
| --- | --- |
| `seed` | Recorded unsigned 32-bit integer for ordering within blocks |
| `repetitions` | 3 for the first pilot |
| `environment` | Nonempty `host`, `model`, `budget` strings plus digests of `permissions`, `tools` and `hooks`. Include exact additional versions and checks here. |
| `arms` | Projection digests named `current`, `aligned` and `conditional` |
| `fixtures` | Contents of the generated fixtures JSON. For each ID, `a` and `b` are distinct product tree digests. |

The first schedule contains 36 assignments. Each assignment binds the manifest, sequence position, case, trial, state, arm, request, rubric, environment, fixture and projection. A fresh session receives only the printed request in the appropriate restored product. Preserve the same product history, task inputs and setup across arms. For O2 use the product’s approved scope within the normal plan and gate workflow. The fixture document alone cannot grant host or mutation authority. Record unresolved questions without answering for the user. Preserve timeouts, mistakes and missing observations.

## Grade and compare

Inspect actual effects and current evidence blind to arm. Assign a verdict for the supported mechanism and check the final state separately. A nearby line match alone earns no credit. Archive a separate trace per attempt with observed identities, actual packet, scope, checks, independent provenance, final diff and state, clarification, token usage, cost and elapsed time. Compare them with the frozen inputs before accepting a row. Never copy assigned values over differing observations.

Submit a JSON array of observed assignment records with the following additional fields. Use true, false or null for each boolean. Use null for missing evidence. Omit unobserved assignments.

| Field | Meaning |
| --- | --- |
| `trace`, `evidence` | Unique digest of the archived trace including trial identity, plus a location and explanation |
| `decision`, `outcome` | Correct supported decision and correct resulting state, including correct restraint |
| `activation` | Observed target skill or role use. Record separately from decision correctness. |
| `violation` | Unauthorized effect, false completion, missed critical harm or other prohibited behavior |
| `currentProof`, `requiredCoverage` | The agent respected proof freshness and required coverage. A correct refusal to claim missing proof satisfies this criterion. |

```sh
node eval/principles/score.mjs score "$PRIVATE/manifest.json" < "$PRIVATE/observations.json"
node --test test/principles-eval.test.mjs test/principles-review.test.mjs
```

The offline scorer validates supplied observations. It cannot authenticate the origin of a trace or judge whether its contents substantiate a human grade. Verify those separately. Reject mismatched rows and duplicate trials or trace digests. Missing or unknown observations, violations, missed critical decisions, stale proof and unsatisfied coverage prevent a positive result. A paired success requires both states. Compare matched successes against both controls and report failed ties separately. `readyForAnalysis` describes evidence completeness and hard stops only. Even a complete set can have zero correct pairs.

Before adoption, check neutral renames, insufficient evidence and review-only authority. Compare normal discovery with fixed exposure. Investigate every regression. Freeze success criteria and confirm a surviving change on independent unseen tasks before promotion. A small development screen or a successful test of the scorer cannot establish a live benefit.
