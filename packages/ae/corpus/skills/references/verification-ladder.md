# The 7-Layer Software Factory Verification Ladder

The best coding-agent factories are built with deterministic code, not just prompts. Push every constraint, invariant, and check as far **down** the ladder as cost-effective, reserving agent judgment (Layer 7) strictly for what deterministic tools below cannot decide.

| Layer | Mechanism | Concrete AE & Repo Tools |
|---|---|---|
| **1. Codebase shape** | Illegal states unrepresentable, refinement/branded types, deep modules with narrow seams, AST codemods for repo-wide refactors, deleting dead code and legacy APIs so agents never copy stale patterns | `/architect`, `smallest-change`, `subtract-before-you-add`, TypeScript/Java/SQL schema types |
| **2. Static analysis** | Type checking, custom lint rules, formatters, import-boundary rules, circular dependency detection, dead-code & unused-export detection | `ae graph audit` (`.ae-project/boundaries.yaml`), `tsc --noEmit`, linters, `resources validate` |
| **3. Testing** | Integration and E2E tests over mock-heavy unit tests, snapshot/golden tests, property-based & fuzz tests, model-based / differential / contract tests, mutation testing to verify test strength | `ae verify`, Node contract/property/fuzz suites, Blink CLI parity tests, `ae graph` differential checks |
| **4. Formal methods** | Proves behavior across all inputs when state/concurrency cost justifies it: TLA+/TLC, Quint, Z3/SMT, Kani/CBMC, Lean/Coq, design by contract | `ae formal` (`detect`, `status`, `audit`, `statechart`), `proof: formal` in `.ae-project/checks.yaml`, `<copilot-home>/skills/create-primitive/references/formal-verification.md` & `maintain-formal-verification.md` |
| **5. Runtime** | Production assertions & invariants, deterministic simulation testing (DST), record and replay, structured observability & tracing, feature flags, canary releases | `ae verify` proof receipts, CAS revisions (`--expect-rev`), sealed plans, hook gates, Blink trails |
| **6. The feedback loop** | Hermetic reproducible builds, sandboxed execution, fast focused test loops, CI gates, telemetry evals making Layers 1–5 immediately runnable by agents | `ae orient`, `npm test` / `scripts/ci-tests.mjs`, sandboxed temp homes, `eval/` harnesses |
| **7. Agent judgment** | Rules, skills, instructions, prompts, and multi-persona code review — ONLY for intent, trade-offs, and semantics that Layers 1–6 cannot verify | `@engineer`, `/code-review`, `/document-review`, `/create-primitive` |

## Push Down the Ladder

Before writing or expanding a Layer 7 prompt, skill, instruction, or review check:
1. Ask whether a **type or narrower module interface** (Layer 1) makes the bug unrepresentable.
2. Ask whether **`ae graph audit`**, a linter rule, or dead-code removal (Layer 2) catches it before execution.
3. Ask whether an **integration, contract, golden, property/fuzz, differential, or mutation test** (Layer 3) pins the behavior on real inputs.
4. For state-machine, concurrency, parser, or safety invariants, evaluate **formal verification** (Layer 4: TLA+, Z3/SMT, Lean/Coq, design by contract) or **runtime assertions / DST / record-replay / feature flags** (Layer 5).
5. Only when Layers 1–6 cannot decide the property, add a focused Layer 7 skill/check/review rule — and cite what lower layers already verify so prompts stay lean.
