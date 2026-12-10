# Flow models and diagrams

Optional descriptive application maps and local diagram rendering.

## Shared descriptive flow models

The optional shared application map describes committed default-branch behavior through a lightweight structured statechart. It complements import facts and product verification recipes. The Engineer authors states, events, guards, failure paths, assumptions, and limitations after inspecting exact sources. Harness prepares source bindings, validates the schema, and publishes immutable snapshots keyed by the existing project identity and generation commit. It never fetches a remote or invokes an LLM.

```bash
ae flows prepare --file .harness/decisions/flow-scope.json --json
ae flows publish --file .harness/decisions/flow-candidate.json --json
ae flows status --json
ae flows show --json
```

The optional scope file contains `watchPaths`, for example `{"watchPaths":["src/orders"]}`. Preparation returns the locally observed default ref, commit, exact regular source paths, modes, hashes, and digest. A candidate preserves that preparation verbatim and adds a version 1 `statechart` model. Publish rechecks the observed tip and bindings; identical retries replay, while conflicting bytes at an existing generation fail. (Legacy `ae flows` and standalone `flow-models.md` guidance were retired in AE v1.0.0.)

The baseline is the locally available default ref resolved from configuration or `origin/HEAD`, not feature HEAD, dirty worktree bytes, or an unseen remote tip. Status distinguishes absent, current, stale, and unknown. Watched changes on a later observed default tip make the map stale; an unrelated linear advance may preserve currentness for that scope. New committed files beneath watched directories participate. Unresolved or divergent metadata remains unknown. Linked worktrees share the project's local model store in the selected Harness home; no distributed synchronization is implied.

Orientation returns bounded relevant pointers, at most 4096 bytes, when task files or an exact flow ID match. It does not include the model body in the response. The Engineer can expand the pointer to check intent completeness, then inspect the task candidate separately. This descriptive context cannot accept requirements, enter `intent_sources` automatically, grant mutation authority, or satisfy verification. Missing optional maps leave unrelated work available.

A successful compound may return an advisory `flowMaintenance` pointer when an existing map is stale after relevant observed-default advancement. Compound does not merge main, generate a map, or run an agent. The Engineer explicitly prepares again, inspects the new committed sources, and publishes an authored generation within authorized scope. Explicit regeneration uses the same procedure. Deep rerunnable proof stays in the maintained product recipe rather than the descriptive map.

## Local diagram rendering

The existing Codebase Context skill owns Mermaid codebase diagrams; legacy standalone `diagrams.md` and D2/Pele diagram rendering were retired in AE v1.0.0 in favor of `ae graph` and Mermaid snapshots.

Legacy standalone `diagrams.md`, `.harness/diagrams/`, and D2/Pele diagram rendering were retired in AE v1.0.0. Codebase structural architecture and dependency views use `ae graph` (`deps`, `dependents`, `path`, `explain`, `impact`, `audit`) and Mermaid diagrams authored or generated inside `codebase-context` or state-model checks.

For Layer-4 TLA+ state machines, `ae formal statechart <spec.tla> [--config <file>] [--view <module>] [--out <dir>] --json` runs the locally installed TLC model checker (never downloading binaries) and emits standard Mermaid (`stateDiagram-v2` in `chart.mmd`) marking `breaks`/`mayBreak` states and numbering the shortest counterexample path. The Mermaid chart explains behavior in human terms; the executed `proof: formal` check receipt and behavioral verification remain the evidence.
