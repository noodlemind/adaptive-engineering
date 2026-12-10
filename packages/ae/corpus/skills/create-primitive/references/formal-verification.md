# Create and maintain repo-local formal verification

Use this workflow (inspired by `pstack`'s verification-first formal verification discipline and tailored to Adaptive Engineering's deterministic harness) for an accepted critical promise whose failure is costly and whose ordering, policy combinations, or input space ordinary tests rarely reach. AE ships no bundled JVM/TLC/Z3/Lean binaries and never downloads them silently; `ae formal` orchestrates installed local tools and binds `proof: formal` evidence into `.ae-project/checks.yaml` and `ae verify`.

## 1. Choose the strongest target from the code

Start from accepted intent and real source. If the user named an area or bug, start there. Otherwise rank targets by user harm and how rarely tests reach the failing path: workflow gates, retries, lease/lock expiry, crash recovery, concurrent checkouts, boolean policy/RBAC guards, parsers, and unsafe code. Pick the highest-risk promise, not the easiest function to prove.

## 2. Let the question pick the tool

Probe what is already installed locally with `ae formal detect --json`. Choose the lowest-cost verifier that directly answers the property:

| Question the property asks | Layer-4 tool family | Notes & drift rule |
| :--- | :--- | :--- |
| Can events/retries/locks happen in a bad order? | **TLA+ / TLC** (`tlc`) or **Quint** (`quint`) | Default for concurrency & state machines in any language; map 1 indivisible code step = 1 model step. |
| Can any combination of policy/RBAC/arithmetic inputs break a guard? | **Z3 / SMT** (`z3`) or **Design by Contract** | Export/mirror exact policy predicates; reject `unknown` or `timeout` outputs. |
| Does the real C/Rust code violate memory/bounds/overflow? | **CBMC** (C/C++) or **Kani** (Rust) | Runs directly on real code; report concrete failing traces. |
| Does an invariant hold at arbitrary unbounded size? | **Lean 4** (`lake`/`lean`) or **Coq** (`coqc`) | Anti-cheat forbids `sorry`, `Admitted.`, `native_decide`, and unproven `axiom` escapes. |
| No local formal verifier fits or runs on the language? | **Property-based / fuzz tests** (Layer 3) + **DST** (Layer 5) | Run generated inputs & seeded schedules on real shipped code (`test/property-invariants.test.mjs` pattern), never a toy handwritten copy. |

## 3. Quality rules (no fake proofs)

1. **True to the code:** Every model state, variable, and indivisible action points to named source files and functions reviewers can open.
2. **Able to fail (mandatory negative control):** *"A check never seen fail proves nothing."* Inject a temporary scratch fault (remove a guard, reorder two steps, flip a condition) in a disposable copy or scratch branch, confirm the check catches it, and revert before handoff.
3. **Findings stay findings:** When current code breaks the property, report the minimal counterexample steps in plain code terms; never weaken the property or model to pass.
4. **Honest about bounds & scope:** Record exact constants, state caps, assumptions, and what remains outside the model. Remember: in `ae verify`, `proof: formal` strengthens verification and never replaces required `proof: behavior` proof.
5. **Readable without knowing TLA+/Lean:** State the promise and harm in one sentence each. Run `ae formal statechart <spec.tla> --view <view.mjs> --json` to emit a domain-labeled Mermaid statechart (`chart.mmd`) highlighting broken rules (`breaks` / `mayBreak`) and shortest failure paths.
6. **Cheap to rerun:** Register one single-command `proof: formal` entry in `.ae-project/checks.yaml` with:
   - `formal.tool` (`tlc`, `quint`, `z3`, `lean`, `coq`, `kani`, `cbmc`, or `dbc`)
   - `formal.spec` (repo-relative spec path)
   - `formal.covered_files` (globs of guarded source files)
   - `formal.sync_commit` (verified HEAD commit SHA)
   - `formal.bounds` and `formal.negative_control`
7. **Anti-cheat enforced by Harness:** `ae checks run` / `ae verify` and `ae formal audit --spec <path> --json` fail closed if a passing run leaves `sorry`, `Admitted.`, `native_decide`, custom `axiom`, Z3 `unknown`, TLC `Rules not checked`, 0 states, or a `.tla` config with zero invariants.

## 4. Before delivery & ongoing maintenance

1. Run `ae formal audit --spec <path> --json` and execute the registered check against unmodified code.
2. Verify a deliberate fault triggers detection cleanly, then drop the scratch fault and re-verify unmodified code passes.
3. Keep covered files synchronized with `<copilot-home>/skills/create-primitive/references/maintain-formal-verification.md` whenever `ae orient` or `ae formal status --json` flags `stale`.
