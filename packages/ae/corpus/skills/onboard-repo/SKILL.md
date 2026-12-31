---
name: onboard-repo
description: "Onboard a repo conversationally: index structure, trace flows and gaps, configure checks for one trust approval, optionally add formal checks, and sync a delta-aware Repo KB."
argument-hint: "[optional focus area or check scope]"
---

# Onboard Repo

Eliminate multi-step terminal guesswork by guiding the repository through initialization, full codebase tracing, check preparation, single human trust approval, optional Layer-4 formal verification, and a delta-aware Repository Knowledge Base (`ae kb`).

## Phase 1 — Bootstrap & Structural Indexing

1. Inspect workspace state and initialize external AE storage without polluting the repo:
   - `ae init-repo --json`
   - `ae index --structural`
   - `ae index`
   - `ae graph audit --json`
2. Check whether Blink is configured (`ae kb status --json`) so persisted KB sections target `project/<repo-id>/kb/` in Blink when configured, or external `~/.ae/projects/<repo-id>/repo-kb/` otherwise.

## Phase 2 — Trace How the Repository Actually Works

Read the returned structural map, `ae graph` edges, entry points, configs, and existing specs/tests to trace end-to-end reality rather than guessing:
- **Overview**: runtime stack, build/test toolchain, package layout, and deployment targets.
- **Architecture**: major modules, boundary rules (`.ae-project/boundaries.yaml` candidates), and any circular dependency SCCs reported by `ae graph audit`.
- **Flows**: main execution paths, CLI/API/event entry points, external integrations, and data persistence.
- **State machines**: critical lifecycle gates, locks, retries, concurrency invariants, and candidates for Layer-4 formal checking.
- **Health and gaps**: what works today, what is broken, missing tests, stale docs, and open architectural debt.

## Phase 3 — Configure Real Checks & Detect Layer-4 Tools

1. Inspect existing project test scripts, linters, type checkers, and `.ae-project/checks.yaml`.
2. Prepare meaningful `proof: behavior` (and optional `proof: type-check`) commands via `ae checks configure --file - --json` using the observed `sourceDigest`. Never auto-approve trust yourself.
3. Probe available Layer-4 verifiers without downloading anything:
   - `ae formal detect --json`

## Phase 4 — Single Human Trust Handoff

Present the exact prepared commands and `.ae-project/` policy files concisely to the user and ask them to approve trust once:

- Print the exact `command` arrays prepared in `.ae-project/checks.yaml`.
- Ask the user to run `ae trust approve` in their terminal once reviewed, and stop waiting cleanly until trust is confirmed.

## Phase 5 — Optional Layer-4 Formal Verification Seed

If the user approved trust and requested formal coverage (or the codebase has high-risk state machines, concurrency, retries, policy rules, or parsers):
1. Read `<copilot-home>/skills/create-primitive/references/formal-verification.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/create-primitive/references/formal-verification.md --json` prints the same file.
2. Pick the strongest high-risk promise and let the question pick the tool (TLA+/Quint for ordering/concurrency, Z3/SMT for policy/arithmetic constraints, Kani/CBMC/Lean for code/unbounded invariants). Explain the consequence, check cost and residual gap. Preserve mandatory verification.
3. Prove the check can catch a real fault using a temporary scratch mutation, register it under `proof: formal` with `covered_files` and `sync_commit`, and emit Mermaid diagrams via `ae formal statechart` when TLC is available.

## Phase 6 — Persist Delta-Aware Repo KB

Save the five traced Repo KB sections via stdin JSON to `ae kb sync --file - --json`:
- Sections: `overview`, `architecture`, `flows`, `state-machines`, `health-and-gaps`.
- Never include raw credentials, tokens, or private keys (`ae kb sync` refuses secret-shaped inputs).
- Confirm `syncCommit` is stamped to current `HEAD` via `ae kb status --json`.

## Continuous Delta-Aware Upkeep

On later tasks, whenever `ae orient` reports `repoDelta.commitsSinceSync > 0` or `repoDelta.staleFormalChecks`:
1. Run `ae kb delta --json` to inspect commits, merges, and changed files since the last Repo KB sync.
2. Run `ae formal status --json` and follow `<copilot-home>/skills/create-primitive/references/maintain-formal-verification.md` with the host read tool when covered files changed. Outside the enforce hook, `ae get --reference skills/create-primitive/references/maintain-formal-verification.md --json` prints the same file.
3. Refresh modified Repo KB sections with `ae kb sync --file - --json` as part of delivering verified work so project knowledge stays current with `main`.

## Trigger Examples

**Should trigger:**
- "Onboard this repository to AE so I don't have to manually run init-repo and trust approve blindly."
- "Trace the whole codebase, build the initial knowledge base, and set up formal verification checks."
- "Run `/onboard-repo` on this service."

**Should not trigger:**
- "Fix this null pointer exception in auth.ts."
- "Explain what this one helper function does."
- "Review my current git diff."
