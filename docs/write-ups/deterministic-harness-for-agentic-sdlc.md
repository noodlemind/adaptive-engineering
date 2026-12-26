[← Back to Write-ups](index.md)

# Adaptive Engineering: A Deterministic Harness for Agentic SDLC

> **The Engineer decides. The Harness checks the work and keeps the record.**

Coding agents crossed an inflection point when models stopped being autocomplete and started executing multi-step engineering loops: reading repositories, editing multiple files, running tests, and recovering from errors. Yet the unit of reliability did not automatically scale with the unit of generation.

If you give a frontier coding model a bare terminal and a high-level goal across multiple sessions or context compactions, the same four failure modes surface regardless of which model you pick:

1. **Mutation before intent.** The agent starts editing files before anyone locked scope, acceptance criteria, or what counts as proof.
2. **Self-graded completion.** *"All tests pass"* appears in chat without cryptographic binding to the final bytes on disk—or after a silent scope cut or skipped check.
3. **Lossy cross-session memory.** Each new context window arrives with amnesia, or naive auto-memory accumulates unverified heuristics that poison later tasks.
4. **Probabilistic reasoning over deterministic invariants.** Happy-path unit tests and LLM code review routinely miss race conditions, retry interleavings, stale-state bugs, RBAC edge cases, and specification drift.

Most attempts to fix this add *more prompt*: longer `AGENTS.md` files, stricter system instructions, or heavier multi-agent personas. That hits a hard architectural ceiling. **A stochastic model operating inside a lossy context window cannot reliably gate its own edits, verify its own completion, or enforce invariants across sessions.**

**Adaptive Engineering (`ae`)** takes the opposite approach: keep the reasoning in your existing coding host and model, and push everything mechanical, stateful, and adversarial into a deterministic CLI harness (`@clype/ae`) that **never calls an LLM on the delivery path**. See [How Adaptive Engineering works](../adaptive-engineering.md) for the core specification.

---

## 1. Architecture: Host-First, Kernel-Always

An agent harness has two halves that should never be blurred together:

- **The Engineer (your host + your model):** Understands intent, explores code, chooses trade-offs, writes changes, and decides what a task taught. One canonical Engineer contract (`packages/ae/corpus/skills/engineer/references/contract.md`) compiles natively into **Claude Code, Codex, Cursor, Terminal, or GitHub Copilot**.
- **The Harness (`ae` CLI + host hooks):** Deterministic Node.js infrastructure. It builds bounded context packs (`ae orient`), locks plans and spec hashes, gates file mutations via host hooks, runs trusted `argv`-only checks without a shell, runs Layer-4 formal audits (`ae formal`), tracks structural boundaries (`ae graph audit`), and binds every piece of evidence to exact SHA-256 file bytes.

```mermaid
flowchart TD
  human(["Human: outcome request, trust approval, review sign-off"]) --> eng["Engineer in your coding host<br/>(Claude Code, Codex, Cursor, Copilot, Terminal)"]
  eng -->|"Answer, Investigate, Review"| ro["Read-only reply or report"]
  eng -->|"Deliver"| hooks["Host Hooks (PreToolUse / Stop)<br/>fail-closed gate & completion check"]
  hooks --> kernel
  subgraph kernel["ae Harness Kernel (deterministic CLI — zero LLM calls)"]
    direction LR
    orient["orient<br/>context pack + graph + recall"] --> gate["gate<br/>locked plan + spec hashes"] --> review["review<br/>diff packets + flow ledger"] --> verify["verify<br/>argv checks + ae formal"] --> compound["compound<br/>verified episodes + learnings"]
  end
  kernel --> state[("External State (~/.ae/ & optional Blink)<br/>zero .harness/ repo clutter")]
```

### State Boundaries Without Repo Pollution

A common reason teams reject agent tooling is repository sprawl: generated `.harness/` directories, stale plans, scratch memory files, and prompt packs checked into every product repo. AE isolates state by authority boundary:

| Artifact | Location | Authority / Lifecycle |
| --- | --- | --- |
| Host integration (skills, roles, hooks) | Host config dir (`~/.claude`, `~/.codex`, `~/.cursor`, `~/.copilot`) | Compiled dynamically by `ae host setup`; owned and diff-checked on upgrade/remove |
| Plans, private config, Repo KB, episodes | `~/.ae/projects/<repo-id>/` | Externalized per canonical repo ID; linked worktrees share it |
| Checkout runtime state (gates, receipts, observations) | `~/.ae/checkouts/<checkout-id>/` | Per-worktree runtime evidence; zero `.harness/` clutter in the repo |
| Learnings store & governance ledger | `~/.ae/knowledge/<repo-id>/` | Local Git-backed store; single-writer CLI (`consolidate --apply`, `remember`, `learning`) |
| Trust approvals | `~/.ae/trust-index/<project-id>.yaml` | Per-person, per-machine; pinned to exact bytes of policy and checks |
| Optional centralized workspace | `blink.home` (`ae config set blink.home <path>`) | Optional Blink v0.11.0 CLI (`fs\|dual\|blink`) for clean plans, trails, KB, and API notes |
| Shared team policy & checks (optional) | `.ae-project/` in the product repo | Opt-in via `ae init-repo --shared`; contains `policy.yaml`, `checks.yaml`, `boundaries.yaml` |

---

## 2. Anatomy of the Delivery Loop (Under the Hood)

Every request enters through one entry point (the Engineer) and runs through four explicit task modes before any tool mutates the workspace:

```mermaid
flowchart LR
  req["Request"] --> mode{"Mode Selection"}
  mode -->|"Answer"| ans["Direct reply (read-only)"]
  mode -->|"Investigate"| inv["Evidence-backed report (read-only)"]
  mode -->|"Review"| rev["Independent assessment (read-only)"]
  mode -->|"Deliver"| del["orient -> lock intent -> gate -> work -> review -> verify -> compound -> report"]
```

### Mode Discipline as a Mutation Firewall
Only **Deliver** can mutate product files. Asking a question (`Answer`), diagnosing a bug (`Investigate`), or assessing a diff (`Review`) cannot silently drift into editing code. If an investigation finds a defect worth fixing, the workflow explicitly switches into `Deliver` (creating and locking a proportional plan) before the first edit is permitted.

### Bounded Orientation (`ae orient`, `/onboard-repo`, `ae kb`)
Context windows degrade when stuffed with whole repositories or stale prose. Before work starts, `ae orient` assembles a size-bounded context pack from deterministic sources:
- **Intent sources (`intentSources`):** In-repo specs, ADRs, RFCs, PRDs, and spec layouts discovered automatically.
- **Structural neighborhood:** Directed module-import dependencies and reverse-import impact from a bundled Tree-sitter WASM + lexical index (`ae graph deps|dependents|path|explain|impact`; see [Structural knowledge](../reference/structural-knowledge.md)).
- **Prior learnings:** Matching entries from `~/.ae/knowledge/<repo-id>/` injected with applicability status (`current`, `needs-review`, or `unknown`).
- **Delta alerts (`repoDelta`):** When `/onboard-repo` has synced the Repository Knowledge Base (`ae kb sync`) or formal checks exist, `ae orient` flags commits since the last sync (`sync_commit..HEAD`) so stale specs and KB sections are caught up front.

### Content-Bound Intent & Implement Gates
In `Deliver` mode, the Engineer submits semantic plan inputs (`ae plan-new`, `ae plan-update`) while the Harness owns IDs, state transitions, timestamps, and hashes (see [Plans, gates and proof](../reference/plans-and-proof.md)):
- **Intent lock (`content-v1`):** Selected specs in `intent_sources` are hashed (`sha256`) at plan lock. Each acceptance criterion (`AC1`, `AC2`, ...) must map to at least one trusted named check; a plan without an accepted check stays an unlocked draft.
- **Worktree isolation:** Issue work on the primary checkout's default branch is refused; `ae worktree --slug <name>` creates a linked worktree sharing the same repo store.
- **Hook-enforced gates:** Host `PreToolUse` hooks block product edits (and opaque shell commands) until the implement gate is active. Editing a product file or a locked spec automatically invalidates prior verification proof—and under `content-v1`, editing a locked spec invalidates the gate itself until an explicit plan amendment accepts the new bytes.

### Independent Review & Negative-Flow Tracing
Most agent loops fail at review because the same context window that wrote the code also reviews it. AE enforces structural independence:
- **Same-context Engineer judgment never satisfies `reviews.required`.** `ae review prepare` packages the exact diff, reverse-import `impact` graph (bound by content hash), and matched flow models; `ae review assemble` validates native specialist outputs against that packet.
- **Mandatory `spec-flow-analyzer` seat:** Every code-review packet reserves one of its three seats for `spec-flow-analyzer`, which must return a flow ledger tracing one positive path and all negative flow classes—**malformed input, boundary, dependency failure, concurrency, old state, abuse, and cross-boundary**—with every hop and test anchored to a real file and line number.
- **Human handoff (`ae review tour`):** After internal repair and passing checks, `ae review tour` generates a source-linked walkthrough (purpose, before/after behavior, context flow, ordered code/test links, verification evidence, and review questions) bound to the exact reviewed revision.

---

## 3. Formal and Deterministic Verification and Validation (V&V)

AE separates **Verification** (*"did we build it right?"*) from **Validation** (*"did we build the right thing?"*) and enforces both mechanically.

### Push Down the 7-Layer Verification Ladder
The core factory rule is simple: **push every constraint as far down the ladder as cost-effective, reserving LLM judgment (Layer 7) strictly for semantics that deterministic code cannot check.**

| Layer | Mechanism | Concrete Tools in AE |
| --- | --- | --- |
| **1. Codebase shape** | Unrepresentable illegal states, narrow module seams, dead-code removal | `/architect`, `smallest-change`, `subtract-before-you-add` |
| **2. Static analysis** | Type checkers, linters, import-boundary rules, Tarjan cycle & orphan detection | `ae graph audit` (`.ae-project/boundaries.yaml`), `tsc --noEmit`, `resources validate` |
| **3. Testing** | Integration, E2E, golden/snapshot, property/fuzz, differential, contract, mutation tests | `ae verify`, property/fuzz suites |
| **4. Formal methods** | Exhaustive state/invariant proofs across interleavings and unbounded inputs | `ae formal` (`detect`, `status`, `audit`, `statechart`), `proof: formal` checks |
| **5. Runtime** | Assertions, deterministic simulation testing (DST), record-and-replay, tracing | `ae verify` byte-bound proof receipts, CAS revisions, hook gates |
| **6. Feedback loop** | Hermetic builds, fast focused loops, delta-aware KB, reproducible evals | `ae orient` (`repoDelta`), `ae kb`, sandboxed temp homes |
| **7. Agent judgment** | Rules, skills, and multi-persona review **only** for what Layers 1–6 cannot decide | `@engineer`, `/code-review`, `/document-review` |

### Layer-4 Formal Verification (`ae formal`): Practical, Not Academic
Formal specs usually rot in a corner because nothing connects them to everyday commits or checks. AE integrates Layer-4 verification directly into `.ae-project/checks.yaml` and `ae verify` (see [Selected formal verification](../reference/verification.md#selected-formal-verification)):

- **Let the property pick the verifier:**
  - **TLA+ / TLC (`tlc`) or Quint (`quint`):** Default for concurrency, retries, lock/lease expiry, and state-machine ordering in any language.
  - **Z3 / SMT (`z3`) or Design by Contract:** Exhaustive checking of boolean RBAC, policy guards, and arithmetic invariants.
  - **Kani / CBMC:** Memory safety, bounds, and overflow checks directly on Rust / C code.
  - **Lean 4 / Coq:** Unbounded structural/mathematical invariants.
  - **Fallback:** When no local formal verifier fits, AE drops to Layer-3 property/fuzz tests + Layer-5 deterministic simulation testing on real shipped code—never toy mocks.
- **Zero fake proofs (anti-cheat + mandatory negative control):**
  - `ae formal audit` and `ae verify` fail closed if a spec or run contains incomplete-proof escapes (`sorry`, `Admitted.`, `native_decide`, custom `axiom`, Z3 `unknown`, TLC `Rules not checked`, 0 states, or zero invariants).
  - Every `proof: formal` check requires a **mandatory negative control** before handoff: inject a temporary scratch fault (drop a guard, reorder two steps), prove the formal check catches it, then revert and re-verify. *"A check never seen fail proves nothing."*
- **Drift tracking & human-readable counterexamples:**
  - Each `proof: formal` entry declares `formal.covered_files`, `formal.sync_commit`, `formal.bounds`, and `formal.negative_control`. When guarded files change, `ae formal status` and `ae orient` (`repoDelta`) flag the spec as stale.
  - `ae formal statechart <spec.tla> --view <view.mjs>` projects real TLC state graphs and `--view` domain labels into plain Mermaid (`chart.mmd`) highlighting broken invariants and shortest failure paths—readable by any engineer without knowing TLA+.
- **Zero bundled toolchain bloat:** AE ships no JVM, TLC, Z3, or Lean binary and never silently downloads them; `ae formal detect` discovers what is installed locally, and `proof: formal` always complements rather than replaces `proof: behavior` checks.

### Deterministic Validation
A formal model can be 100% consistent while shipping the wrong product behavior. AE anchors validation to four hard rules:
1. Locked `content-v1` spec hashes prevent silent spec rewrites when code diverges.
2. Every acceptance criterion maps to trusted, shell-free `argv` checks in `.ae-project/checks.yaml`.
3. `spec-flow-analyzer` audits positive and negative user/system flows on real code paths.
4. Product verification recipes drive real end-to-end flows with artifact preservation and cleanup, followed by `ae review tour` before human sign-off.

---

## 4. Trust, Authority, and Bounded Autonomy

AE treats execution authority as explicit and falsifiable:
- **Shell-free pinned checks:** Checks in `.ae-project/checks.yaml` are `argv` arrays (e.g. `["npm", "test"]`) executed with `shell: false`. Plans reference check names and cannot smuggle arbitrary shell strings.
- **Per-human trust (`ae trust approve`):** Installing AE, passing health checks, or cloning `.ae-project/` never grants command execution trust. Each developer reviews and approves the pinned policy/checks locally; any edit to a check command revokes approval until re-reviewed.
- **Two-tier approval:** Routine scoped actions can be judged by an internal native `decision-agent` role, producing a frozen receipt bound to exact tool arguments, source hashes, consent revision, and budgets (`ae resources decision`). A changed argument invalidates the receipt, and humans retain final authority over trust, scope expansion, and merging.
- **Zero-secret API integration (`ae api`):** Connections use explicit host/method allowlists, mutation guards (`--allow-mutate`), and stdin-only credential storage (`ae api secret set <name>`), refusing `--token` / `--secret` flags so credentials never hit `argv` or shell history.

---

## 5. Why *Adaptive* Engineering: Earned Capability & Compounding Memory

Most agent frameworks front-load dozens of prompts, roles, and rules on day one. AE starts minimal and grows strictly from verified evidence:

### Skill-First, Agent-Optional Capability Lifecycle
- **Standalone baseline:** You start with one Engineer and the Harness—zero domain skills or extra specialists required.
- **On-demand acquisition:** When real work exposes a missing capability (e.g., an independent reviewer), `/ensure-capability` records the gap and `/create-primitive` creates the smallest needed primitive under explicit consent or scoped standing grants. Repeated procedures become skills before they become agents.
- **Evidence-gated promotion:** Capabilities move through `candidate → experimental → active → deprecated → retired`. Reaching `active` requires recorded trigger evals (activates when it should, stays quiet when it shouldn't) and outcome evals. Retirement leaves a tombstone so upgrades purge obsolete files cleanly.

### Three Single-Writer Memory Tiers
To stop session amnesia without accumulating hallucinated "rules", memory is split into three tiers with single-writer CLI boundaries:

```mermaid
flowchart LR
  verify["ae verify passes"] -->|"ae compound"| ep["Episode (private, per-repo)"]
  teach["ae remember (human teaching)"] --> learn
  ep -->|"/consolidate"| learn[("Learnings (~/.ae/knowledge/<repo-id>/)")]
  learn -->|"context pack"| orient["ae orient (next task)"]
  learn --> fb["Feedback (helped / irrelevant / wrong)"]
  learn --> gov["ae learning (confirm / dispute / retire / promote)"]
  gov -->|"reviewed corpus PR"| beh["Behavior (skill / agent / instruction / check)"]
```

- **Verified-only delivery learning:** Delivery episodes are captured only after `ae verify` passes (investigation insights stay quarantined under `--insight` and never auto-promote).
- **Evidence fingerprinting & re-checks:** Episodes can cite a failing check line only via SHA-256 normalized fingerprint (`--evidence-quote -` via stdin), never raw logs in `argv`; consolidation re-check passes flag learnings whose bound source files changed or whose named checks keep failing across plans.

---

## 6. Where AE Fits in the Harness Landscape

| System / Layer | Primary Job | Where It Stops | How AE Relates |
| --- | --- | --- | --- |
| **Agent Host / Runtime** (Claude Code, Codex, Cursor, Pi) | Model loop, context compaction, tool calling, extensions/SDK | Does not own cross-host delivery contracts, spec hashing, or formal V&V gates | AE runs *inside* your host via native skills, roles, and hooks (`ae host setup`) |
| **Spec-Driven Kits** (Spec Kit, BMAD) | Structured PRDs, epics, stories, and spec templates | Treats the spec as the deliverable; does not gate edits or verify final bytes | AE recognizes PRD/story/Kiro/OpenSpec layouts as `intentSources` and enforces delivery proof against them |
| **Adaptive Engineering (`ae`)** | Deterministic SDLC kernel: locked intent, edit gates, 7-layer V&V (`ae verify`, `ae formal`, `ae graph audit`), independent review, compounding memory | Not a custom LLM wrapper or hosted model runtime | Complements your chosen host/model with deterministic engineering governance |

---

## 7. Explicit Limits (What AE Does Not Claim)

Credible harnesses name their boundaries honestly (see [Hosts](../hosts.md)):
- **Setup is not live host qualification:** `ae host setup` reports `nativeQualification: unverified` until you exercise hooks and tools on the specific host version and OS you rely on.
- **Hosts enforce differently:** Claude Code and Codex support blocking `Stop` hooks until completion is proven; Cursor's stop follow-up is advisory; Terminal mode has no lifecycle hooks.
- **Checks prove what they test:** `ae verify` proves that the approved named checks passed on the exact current bytes—check adequacy remains an engineering and review judgment.
- **Formal models complement, never replace, behavioral proof:** An abstract TLA+ or SMT pass proves properties of the modeled state space under recorded bounds; `ae verify` still requires `proof: behavior` checks to pass.
- **No fabricated model benchmarks:** Mechanical suites verify the Harness kernel; comparative model quality requires your own task evaluations.

---

## 8. Minimal Tryout (Non-Invasive)

See [Getting started](../getting-started.md) for the full walkthrough, or try AE in advisory mode first:

```bash
npm install -g @clype/ae
ae host setup --host claude-code        # or codex, cursor, terminal
HARNESS_ENFORCEMENT=observe claude      # advisory mode while evaluating across repos
```

Inside a repository you want to onboard:

```bash
cd ~/code/your-repo
ae init-repo                            # private state under ~/.ae/ (or --shared for .ae-project/)
```

Then run `/onboard-repo` inside your host to index the codebase, run `ae graph audit`, detect local `ae formal` tools, review and `ae trust approve` your checks once, and start `/engineer`. Remove cleanly anytime with `ae host remove --host claude-code`.

[← Back to Write-ups](index.md)
