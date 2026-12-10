# Product verification

Product verification recipes, optional formal checks and the three workflow invariants.

## Product verification recipes

Structural questions can use `ae graph explain`, `ae graph impact`, and explicit question kinds in `ae orient --read --context-version 2`. Packets combine relationships, source excerpts and learning applicability with visible gaps; they grant no check or mutation authority. Selected AST assets ship inside AE. Historical generations remain distinct from current worktree evidence. See [Structural knowledge](structural-knowledge.md) for commands and limits.

Orient returns bounded verification paths and coverage metadata. It prefers an explicitly selected recipe on the accepted plan, otherwise the sole existing `.cursor/skills/verify-*/SKILL.md`, otherwise `docs/verification/SKILL.md`. Several candidates produce an ambiguity result. Enumeration that reaches its bound reports an incomplete inventory and requires explicit selection. The Engineer reads the selected recipe before using it. A returned path does not prove a read or native editor registration. An extra `docs/features/` directory is reported and preserved.

Missing recipes are created only as scoped Deliver work with a locked plan and successful implement gate. Installation does not write product recipes. The existing `create-primitive` skill owns the creation and upkeep procedure in `references/product-verification.md`. The recipe has Launch, Doctor, Drive, Evidence, Cleanup, and Helpers sections. Its map has `features/README.md` and one file per feature with Sub-features, How a person reaches it, Driving it, and Gotchas sections. The initial top-three seed reports partial coverage.

For an ordinary visible change, the Engineer selects affected features and shared prerequisites, records the rationale, and updates the matching map in the same work. Their named drives become required acceptance checks. A requested full audit reads source and drives every mapped feature. A broad authentication, route, or runtime change can justify full coverage with an explicit rationale. Audit edits stay inside the verification directory. Missing external check registration or product defects remain scoped prerequisite gaps.

Each drive proves a real user path through readiness, doctor, action, observation, evidence, and cleanup. Doctor runs before the first drive and after a failed drive. Helpers clean up only resources they own and preserve artifacts after success, failure, or cancellation. An unreachable feature records its prerequisite and attempted route. A product assertion cannot be rewritten as intentional without an accepted intent amendment. Local CLI proof, installed-package proof, and native editor activation carry separate evidence.

## Selected formal verification

A critical property can acquire a specialized, repository-local formal verification check (`proof: formal` in `.ae-project/checks.yaml`). The existing `create-primitive` workflow owns creation and maintenance through its [formal verification reference](../../packages/ae/corpus/skills/create-primitive/references/formal-verification.md) and [maintenance reference](../../packages/ae/corpus/skills/create-primitive/references/maintain-formal-verification.md). The Engineer lets the property pick the tool (TLA+/TLC or Quint for event ordering and concurrency, Z3/SMT or design by contract for policy/arithmetic invariants, Kani/CBMC for C/Rust code checks, Lean 4/Coq for unbounded proofs, or Layer-3 property tests on real code when no formal verifier applies) and binds executable checks to accepted criteria alongside behavioral proof.

Every `proof: formal` entry declares `formal.tool`, `formal.spec`, `formal.covered_files`, `formal.sync_commit`, `formal.bounds`, and `formal.negative_control`. `ae formal detect` probes installed local verifiers without downloading anything, `ae formal status` tracks `sync_commit..HEAD` drift over `covered_files` (also surfaced in `ae orient` `repoDelta`), `ae formal audit` (and `ae checks run` / `ae verify`) fails closed on incomplete-proof markers (`sorry`, `Admitted.`, `native_decide`, custom `axiom`, Z3 `unknown`, TLC `Rules not checked`), and `ae formal statechart` projects real TLC output and `--view` domain labels into plain Mermaid (`chart.mmd`) with shortest bug paths. AE ships no bundled JVM/TLC/Z3/Lean binaries and installs or downloads no verification tool; an abstract model pass complements and never replaces required `proof: behavior` checks.

## Three workflow invariants

The [workflow invariant reference](../../packages/ae/corpus/skills/references/workflow-invariants.md) captures exactly three existing boundaries: accepted intent precedes product mutation; current verification precedes verified delivery learning; and modes preserve product mutation authority. It is read on demand for lifecycle changes or optional verification, not injected into ordinary sessions. The separate unverified insight lane remains available.

The Engineer continues to own mode selection. Harness checks actual operations and recorded authority; it does not authenticate a printed mode or gain a new semantic mode variable. Optional models and real CLI/hook drives test the selected boundaries without changing the Engineer–Harness contract or establishing native editor behavior.
