# How AE Works

Adaptive Engineering (AE) has two parts. The Engineer decides what to do. The Harness checks the work and keeps the record.

The Engineer is the model in your coding host, following one shared contract. The Harness is the `ae` command-line program. It never calls a model. It orients a task, locks the plan, gates edits, runs your project's own checks, records the evidence, and keeps what each task taught for the next one.

You start with those two parts and nothing else. Skills, specialist agents and scoped instructions are acquired later, when the work shows they are needed. That is the "adaptive" part: the system grows from proven work, within authority a person has granted.

To install AE, start with the [Quickstart](getting-started.md). For daily use, see [Daily Workflow](using-ae.md).

## Core pillars

1. **Judgment is separate from determinism.** [The Engineer](#the-engineer) reasons, picks the mode and weighs trade-offs. [The Harness](#the-harness) orients, locks plans, gates edits, runs checks and records completion.
2. **Correctness is checked, not claimed.** [Verification and validation](#formal-and-deterministic-verification-and-validation) push each property to the cheapest deterministic check that can decide it, from types up to formal methods.
3. **People hold authority.** [Plans, checks and trust](#plans-checks-and-trust) tie execution to named checks that each person approves on each machine. A missing check, a changed command or an unobserved review fails closed.
4. **Capability is earned.** [Skills and specialists](#how-capability-is-acquired) are added when real work exposes a gap, with consent and evaluation evidence.
5. **Knowledge compounds under governance.** [Lessons](#how-knowledge-compounds) come from verified work or from you directly, and people can confirm, dispute or retire them.
6. **Your host stays yours.** One Engineer contract runs in each supported host and leaves no `.harness/` directory in your repository. [What AE does not claim](#what-ae-does-not-claim) states the limits.

## Where AE fits

AE runs inside your coding host and works with the specs you already write. It replaces neither.

| Layer | Primary job | Where it stops | How AE relates |
| --- | --- | --- | --- |
| **Agent hosts** (Claude Code, Codex, Cursor, Pi) | Model loop, context, tool calls and extensions | No delivery contract that spans hosts, hashes specs or gates completion on proof | On [supported hosts](hosts.md), AE installs its skills, roles and hooks |
| **Spec-driven kits** (Spec Kit, BMAD) | Structured PRDs, epics, stories and spec templates | The spec is the deliverable; edits are not gated and the final bytes are not verified | AE reads PRD, story, Kiro and OpenSpec layouts as intent sources and holds delivery to them |
| **Adaptive Engineering** | Locked intent, edit gates, verification, independent review and governed memory | Not a model runtime or an LLM wrapper | Adds deterministic engineering governance to the host and model you chose |

## The Engineer

The Engineer's behavior is authored once, in [the Engineer contract](../packages/ae/corpus/skills/engineer/references/contract.md). Host setup turns that contract into each host's native format: an `engineer` skill and agent for Claude Code, Codex and Cursor, and `@engineer` for GitHub Copilot. Generated files are projections of the contract, not separate workflows.

The Engineer is the only entry point. You describe an outcome; it chooses a mode, loads the skills that fit, and delegates narrow questions to specialists when that helps.

### Task modes

Every request runs in one of four task modes. The Engineer names the mode before it starts.

| Mode | What you get | Can it edit files? |
| --- | --- | --- |
| **Answer** | A direct reply to a question. No ceremony. | No |
| **Investigate** | An evidence-backed report: what is true, how you know, how confident it is. | No |
| **Deliver** | A change, taken from intent to verified completion. | Yes, after the gate |
| **Review** | An independent assessment of a change or document. | No |

Only Deliver can change product files. A request that needs an edit switches to Deliver before the first edit, so a question never turns into an unplanned change.

```mermaid
flowchart TD
  ask["Your request"] --> mode{"The Engineer names the mode"}
  mode -->|"a question"| answer["Answer<br/>direct reply"]
  mode -->|"understand a system or a bug"| investigate["Investigate<br/>evidence-backed report"]
  mode -->|"assess a change or document"| review["Review<br/>independent assessment"]
  mode -->|"change files"| deliver["Deliver<br/>plan, gate, work, verify"]
  investigate -.->|"a fix worth making, if you want it"| deliver
  answer --> readonly["No product edits"]
  investigate --> readonly
  review --> readonly
  deliver --> proof["A verified change with evidence"]
```

## The Harness

The Harness is deterministic. Given the same plan, files and checks, it gives the same answer. It owns the things a model should not be trusted to judge about its own work:

- **Orientation.** `ae orient` builds a small context pack: relevant specs, plans, prior learnings, and the files near the change. If a resumed plan's last verification failed, or the code changed since it ran, the pack suggests running `ae verify` before new work.
- **The plan.** Plans are stored outside your repository, in `~/.ae/projects/<repo-id>/plans/`. The Harness writes headings, IDs, dates and progress. The Engineer supplies the decisions.
- **The gate.** Before Deliver edits a product file, the plan must be locked and an implement gate granted. Host hooks deny edits that have no gate.
- **Verification.** `ae verify` runs the checks the plan names and records the result. A missing check is not a pass.
- **The record.** Evidence, reviews, learnings and completion records are bound to the exact files they describe. If those files change, the old evidence goes stale.

## How a Deliver task runs

```text
orient → lock intent → gate → work → review → verify → compound → report
```

<details open markdown="1">
<summary>Animated walkthrough: plays three times, then shows a summary. Collapse to hide it.</summary>

![Animated walkthrough of one Deliver task: orient, an edit denied before the plan is locked, lock intent, gate, work, review, a failing check sent back to work, a passing verify, compound and report](diagrams/animated/deliver-loop.svg)

</details>

1. **Orient.** The Harness gathers context, including the in-repository specs it finds (`intentSources`): `spec/`, ADR and RFC paths, BMAD-style PRDs, epics and stories, Kiro specs, and OpenSpec changes. A spec binds a plan only once the plan records it.
2. **Lock intent.** The Engineer writes a plan: goal, scope, acceptance criteria, and which checks prove each criterion. The Harness locks it and records a hash of each spec it depends on.
3. **Gate.** The Harness grants the implement gate. Issue work on the default branch of your main checkout is refused; `ae worktree --slug <name>` opens an isolated worktree.
4. **Work.** The Engineer edits within the plan's scope and runs focused tests as it goes.
5. **Review.** Required reviewers, such as the code-review specialists, assess the finished change. Their results are collected against the exact diff.
6. **Verify.** `ae verify` runs the named checks. Delivery passes only when current checks pass, required reviews are in, and no critical finding is open.
7. **Compound.** The Engineer decides what the task taught, if anything. A fact worth keeping becomes a learning; a detail that matters only to this task stays on the plan.
8. **Report.** The Engineer reports what changed and the evidence. The Harness records completion.

The same task as a sequence, showing who talks to whom:

```mermaid
sequenceDiagram
  actor You
  participant E as Engineer (host model)
  participant K as Host hooks
  participant H as Harness (ae)
  participant R as Reviewers
  You->>E: Ask for an outcome
  E->>H: ae orient
  H-->>E: Context pack: specs, plans, learnings
  E->>H: Plan decision: goal, criteria, named checks
  H-->>E: Plan locked, spec hashes recorded, implement gate granted
  E->>K: Edit a product file
  K->>H: Is there a current gate for this edit?
  H-->>K: Yes
  K-->>E: Edit allowed
  E->>H: ae review prepare
  H-->>E: Review packet bound to the exact diff
  E->>R: Required reviews
  R-->>E: Findings
  E->>H: ae review assemble
  E->>H: ae verify
  H->>H: Run the named checks without a shell
  alt a check fails, a review is missing or a critical finding is open
    H-->>E: Not done: repair, review and verify again
  else every current check passes
    H-->>E: Evidence bound to these bytes
  end
  E->>H: ae compound with the learning decision
  E->>H: Completion decision
  H-->>E: Completion recorded
  K->>H: Stop hook: is completion current?
  H-->>K: Yes
  E-->>You: What changed, evidence, review, learning
```

The Stop hook holds the session open until completion is proven on Claude Code and Codex; on Cursor it is advisory, and the terminal host has no hooks. See [Supported Hosts](hosts.md).

Four principles shape this loop:

- **Host-first.** The Engineer works in your editor or terminal agent, with your model. AE adds no model loop of its own on this path.
- **Kernel-always.** Orient, plan lock, gate and verify run in the Harness on every Deliver task, even when no specialist is loaded.
- **Agent-optional.** A specialist is consulted only when the task needs that judgment.
- **Benchmark-test-only.** Unattended model loops belong to measured evaluations, not to normal delivery. The `ae` CLI does not ship one.

### Runtime postures

- **Standalone.** The Engineer with the Harness and no acquired specialist. This is the starting point and a complete setup.
- **Degraded.** A missing check, index or tool is reported as missing, never invented.
- **Governed.** A learning that a person has confirmed. Governed learnings are reapplied across rebuilds.
- **Bounded delegation.** A specialist receives a narrow question with only the context it needs, and returns an answer. It does not take over the delivery. Required independent review stays separate from whoever wrote the code.

## Plans, checks and trust

### What a plan must contain

A plan states its intent sources, its verification and its required reviews. New full plans use `plan_schema: 2`; short plans use `short-v2`. Older `plan_schema: 1` and `short-v1` plans stay readable with their original guarantees.

```yaml
plan_schema: 2
intent_source_policy: content-v1
intent_sources: []
verification:
  required: [behavior]
  criteria: {AC1: [behavior]}
reviews:
  required: [code-review]
  completed: []
  critical_open: []
```

Each acceptance criterion maps to the checks that prove it. A plan with no accepted named check stays an unlocked draft. Under `content-v1`, editing a locked spec invalidates the gate and the proof until someone explicitly accepts the new text. If shipped behavior contradicts a spec, update the spec in the same change rather than silently rewriting it from the code.

See [Plans & Gates](reference/plans-and-proof.md) for the full plan and review rules.

### Named checks

Checks are the commands that prove behavior: your test suite, a linter, a build. They are declared once per project as argv arrays, for example `command: ["npm", "test"]`, and the Harness runs them without a shell. Plans refer to checks by name. A plan cannot smuggle in a new command.

You do not write check files by hand. The Engineer reads your project's test setup and proposes checks through `ae checks configure`. Policy exemptions and waivers are explicit entries in the project policy, never implied.

### Trust

Before any project-defined command runs, a person approves the project's policy and checks with `ae trust approve`. Approval is stored per person and per machine, and it is bound to the exact bytes of the policy files. If someone changes a check command, approval is withdrawn until it is reviewed again. Installing AE, passing a health check, or cloning a team's configuration never grants trust.

Project configuration is private by default, under `~/.ae/projects/<repo-id>/authority/`, so nothing new appears in your repository. `ae init-repo --shared` writes it to `.ae-project/` instead, for a team to review and commit. See [Project Setup & Trust](reference/project-setup.md).

### Enforcement modes

Host hooks apply the project policy's enforcement mode:

| Mode | Effect |
| --- | --- |
| `enforce` | Edits without a gate are denied. This is the default. |
| `warn` or `observe` | The hook records the decision, explains what is missing, and allows the edit. The two values currently behave the same. |

The `HARNESS_ENFORCEMENT` environment variable overrides the policy for one process. Hooks also recognize a bounded set of read-only terminal commands. Scripts, package commands and ambiguous shell syntax are treated as opaque: they need a fresh gate and must match a named check in the locked plan.

## How capability is acquired

Skill-first: a repeated procedure becomes a skill before it becomes another agent. The Engineer can start with no domain skill and no specialist; those are acquired later.

| Need | Becomes |
| --- | --- |
| A procedure you repeat | A skill |
| A judgment that needs its own reviewer, permissions or isolation | An agent |
| A rule for one kind of file | A scoped instruction |
| A narrow review criterion | A check |
| A solved problem worth recalling | A learning |

Setup first inventories the skills, agents and instructions you already have and asks which sources to include, then asks separately whether ongoing discovery is allowed. Those choices, with any exclusions and scoped standing grants, are stored outside the product checkout. Project content cannot broaden them.

When a task needs something the catalog lacks, the Engineer does one bounded refresh if discovery is allowed, then reuses, acquires or reports the gap. A specialist the task needs, such as a missing independent reviewer, can be acquired on first need: `/ensure-capability` records the gap and `/create-primitive` creates the smallest separate role. That needs direct authorization or a current standing grant that covers it; anything outside that scope goes back to a person. A repeated procedure becomes a durable skill only with verified promotion evidence.

<details open markdown="1">
<summary>Animated walkthrough: plays three times, then shows a summary. Collapse to hide it.</summary>

![Animated walkthrough of capability growth: verified tasks leave episodes, consolidate turns them into learnings that orient brings into the next task, an authorized gap becomes a specialist reviewer, and a recurring procedure becomes a skill only with promotion evidence](diagrams/animated/engineer-grows.svg)

</details>

An internal `decision-agent`, running in the host on a small model where the host allows, judges exact actions and readiness. Its receipt covers only the action it judged. It cannot grant trust or user authority, and it cannot authorize a merge. See [Adaptive capability lifecycle](reference/capability-lifecycle.md).

A capability moves through five states: candidate, experimental, active, deprecated and retired. Promotion to active needs a trigger eval (it activates when it should, and not when it should not), an outcome eval (using it produces better results), and recorded promotion evidence. Retirement leaves a tombstone, so a later task can see the overlap with whatever replaced it, and upgrades remove retired files.

```mermaid
stateDiagram
  [*] --> candidate
  candidate --> experimental
  experimental --> active
  active --> deprecated
  deprecated --> retired
  retired --> [*]
```

The registry of shipped capabilities and their states is [capability-registry.yaml](../packages/ae/corpus/knowledge/capability-registry.yaml).

## How knowledge compounds

Knowledge has three tiers. Each tier has a single writer.

```mermaid
flowchart LR
  verify["ae verify passes"] -->|"ae compound with a publish decision"| episode["Episode<br/>private, per repository"]
  teach["ae remember<br/>you teach directly"] --> learnings
  episode -->|"/consolidate, then ae consolidate --apply"| learnings[("Learnings<br/>~/.ae/knowledge/")]
  learnings -->|"ae orient brings the best matches"| next["Next task's context pack"]
  next -->|"helped, irrelevant or wrong"| feedback["Feedback records"]
  feedback -.->|"evidence for /consolidate when enabled"| learnings
  person["ae learning<br/>confirm, dispute, retire, promote"] -.-> learnings
  learnings -->|"reviewed corpus change"| behavior["Behavior<br/>skill, agent or instruction"]
```

1. **Episodes.** After `ae verify` passes, the Engineer records what the task taught as a private episode in `~/.ae/projects/<repo-id>/docs/solutions/`. An episode can cite the one failing line of check output that showed the lesson. The Harness accepts that line only on stdin and stores its SHA-256 fingerprint and length, never the text. Episodes never leave your machine on their own.
2. **Learnings.** `/consolidate` clusters episodes into learnings, stored in a local Git repository at `~/.ae/knowledge/<repo-id>/`, outside your working tree. Only `ae` commands write that store: `ae consolidate --apply` adds what consolidation found, `ae remember` records something you teach directly, and `ae learning` changes a learning's status. `ae orient` injects the best-matching learnings into the next task's context.
3. **Behavior.** A pattern that should change how every task runs becomes a skill, agent or instruction, through a reviewed change to the corpus.

A person can confirm, dispute, retire or promote a learning with `ae learning`. The governance ledger records each decision and reapplies it when learnings are rebuilt. Insights from unverified investigation (`ae compound --insight`) stay separate and are never promoted automatically.

On the first write to a local Git store, AE saves the files and Git index in memory so it can undo a failed commit. If it cannot safely read that snapshot, it stops before changing the settings or learnings. In an initialized store a failed settings change restores the previous local settings and index, even if Git had skipped the file. It leaves unrelated edits in place.

### Feedback on recall and review

AE records which learnings each context pack delivered for a plan. When the work finishes, the learning decision can mark each one `helped`, `irrelevant` or `wrong`, and each review finding `fixed` or `dismissed`. The Harness checks every ID against what the plan actually saw, then writes an immutable record under `~/.ae/projects/<repo-id>/feedback/` that all worktrees share.

`ae knowledge feedback <off|suggest|on>` controls who reads those records:

| Setting | Effect |
| --- | --- |
| `off` (default) | Records verdicts and changes nothing else |
| `suggest` | Shows verdicts to `/consolidate`, adds exposure and verdict counts to `ae learnings` and `ae knowledge status`, and has `ae doctor` point out learnings delivered five or more times without helping |
| `on` | Also makes consolidation due when a learning was judged `wrong`, and puts disputed learnings first |

When verifying a plan, AE checks for a repeated mistake only if the context pack or orientation read delivered that version of the correction. A correction that ranked highly but did not fit cannot trigger the check. Agent summaries can replace learnings with a count, so AE skips delivery credit for those reads. For branch learnings, the delivery must also match the current branch.

Exposure counts are lower bounds for this worktree. For branch learnings, AE counts only records that identify the current branch. Feedback never retires, disputes, confirms or promotes a learning by itself.

### Re-checking learnings

`ae consolidate --candidates --recheck` compares active learnings with later evidence. It uses only Harness records, never host transcripts, and lists:

- learnings that were delivered and whose source files have since changed, or that were judged wrong;
- named checks or commands that failed in two or more plans;
- review findings that recur across two or more plans, for information only;
- learnings that cite a learning or path that no longer exists.

The list never shows raw check output or finding titles. To see a failure, the agent re-runs the check.

A recurring failure is evidence, not a lesson. To act on one, the agent captures an insight with `ae compound --insight --derived-from failure-cluster:<id>` and cites it during consolidation. Applying that consolidation clears the failure from the list; a later failure of the same check brings it back.

`ae knowledge recheck <off|suggest|on>` controls who reads these signals. `off` is the default. `suggest` lets `--recheck` report them. `on` also makes consolidation due when three delivered learnings have stale sources, or when one named check has failed across three plans.

### Decision records

Decision-agent receipts are archived as read-only evidence, and feedback records cite the latest readiness receipt for a plan. AE never overwrites an archived request or guesses at a damaged one. If a crash or filesystem fault leaves a record unusable, any decision that depends on it is refused until the record is fixed. `ae resources decision` with `operation: "status"` names the affected files, the reason and the remedy for each.

Derived indexes rebuild on the next decision `prepare` or `record`. While a fault stands, the affected records stay in the live decision state, which can eventually fill and block new decisions, so fix a reported file promptly. A crash immediately after a write can still lose the record that was just published.

## Where state lives

| What | Where |
| --- | --- |
| Host integration (skills, agents, hooks) | The host's configuration directory, for example `~/.claude`, `~/.codex` or `~/.cursor` |
| Plans, private configuration, episodes, feedback records | `~/.ae/projects/<repo-id>/` |
| Learnings | `~/.ae/knowledge/<repo-id>/` |
| Knowledge search index | `~/.ae/index/<repo-id>/knowledge/` |
| Trust approvals | `~/.ae/trust-index/<project-id>.yaml` |
| Runtime evidence for one checkout | `~/.ae/checkouts/<checkout-id>/` (a legacy `.harness/` directory stays readable) |
| Repository Knowledge Base | `~/.ae/projects/<repo-id>/`, or your [Blink workspace](reference/project-setup.md#blink-storage) if you configure one |
| Shared team configuration (optional) | `.ae-project/` in the repository |

The `--ae-home <path>` option selects a different root for one command; `AE_HOME` sets it for every command. The state home must be outside the product checkout. Every checkout maps to one repository ID: the normalized `origin` remote, or the path of the main worktree when there is no remote. Linked worktrees share it.

## Formal and deterministic verification and validation

**Verification** asks whether we built it right. **Validation** asks whether we built the right thing. AE does both with deterministic code where it can, and binds the evidence to the SHA-256 of the specs, sources and artifacts involved, so a later edit makes stale proof visible.

### The Verification Ladder

Push each property down to the lowest layer that can decide it, and keep model judgment for what code cannot check. The full version is in [verification-ladder.md](../packages/ae/corpus/skills/references/verification-ladder.md).

| Layer | What it does | In AE |
| --- | --- | --- |
| **1. Codebase shape** | Makes illegal states unrepresentable, keeps module boundaries narrow, removes dead code | `/architect` |
| **2. Static analysis** | Catches defects before anything runs: types, lint, import rules, dependency cycles, orphan modules | `ae graph audit` |
| **3. Testing** | Integration, end-to-end, golden, property, fuzz and contract tests, preferred over mock-heavy unit tests | `ae verify` |
| **4. Formal methods** | Proves an invariant across interleavings or inputs that tests rarely reach | `ae formal`, `proof: formal` checks |
| **5. Runtime** | Assertions, deterministic simulation, record and replay, tracing, canaries | Your product's own tooling |
| **6. Feedback loop** | Fast, hermetic checks and a current picture of the repository | `ae orient`, `ae kb` |
| **7. Agent judgment** | Reviews intent and trade-offs that layers 1–6 cannot decide | The Engineer and its reviewers |

### Formal verification

When a failure would be costly and ordinary tests rarely reach it, such as a lock expiry, a retry interleaving or an access rule, a project can register a `proof: formal` check. The property picks the tool: TLA+/TLC or Quint for ordering, Z3 for policy and arithmetic, Kani or CBMC for Rust and C, Lean 4 or Coq for unbounded proofs.

The Harness rejects unfinished proofs, flags a spec when the code it covers changes, and turns TLC counterexamples into Mermaid charts. A formal pass strengthens behavioral checks and never replaces them. See [Formal verification](reference/verification.md#formal-verification).

### How the Engineer weighs a finding

A reviewer can find a defect that the Engineer lacks permission to fix. For example, a change to a receipt may expose duplicate charges on retry. The reviewer checks whether a caller prevents the duplicate and reports the risk if it is reachable. The Engineer checks repair authority separately. A read-only review ends with the report. In Deliver mode, an unresolved critical finding blocks completion even when fixing it requires a plan amendment.

Review preparation chooses up to three default code perspectives. Required perspectives and matching checks can take coverage above three. If the Engineer edits the reviewed code, it prepares a fresh review packet and obtains all the coverage that packet requires. An independent review requires a separate context.

The [review evaluation guide](../packages/ae/eval/principles/README.md) explains how to test these decisions.

### Validation

A consistent model can still describe the wrong product. AE ties validation to four rules:

- **Specs are locked.** Specs a plan selects are hashed when it locks. Changing one takes an explicit amendment.
- **Every criterion has a check.** Each acceptance criterion maps to a trusted named check.
- **Negative flows are traced.** Every code review reserves a seat for `spec-flow-analyzer`, which traces a positive flow and the ways it can fail through real files and lines.
- **Real paths are driven.** [Product verification drives](reference/verification.md#product-verification-drives) exercise the paths a person uses, and `ae review tour` gives the reviewer a source-linked walkthrough of the change.

## What AE does not claim

- **Native host behavior is not proven by setup.** `ae host setup` reports `nativeQualification: unverified`. Configured hooks and passing fixtures do not prove that a particular host version loaded them or blocked a real edit. Qualify the host, version and OS you rely on.
- **Hosts differ.** Claude Code and Codex can block completion from a Stop hook; Cursor's stop follow-up is advisory. The terminal host has no hooks. See [Supported Hosts](hosts.md).
- **Checks prove what they test.** A passing verify means the named checks passed on these bytes. It does not judge whether the checks are adequate; that judgment belongs to the Engineer and its reviewers.
- **No model-quality numbers here.** Mechanical tests cover the Harness. Comparative model outcomes need their own evaluation and are not claimed in these docs.

## Reference

| Page | Covers |
| --- | --- |
| [CLI Reference](../packages/ae/README.md) | Every `ae` command, output formats and exit codes |
| [Project Setup & Trust](reference/project-setup.md) | `ae init-repo`, policy and checks, trust, configuration, Blink, APIs and boundary rules |
| [Plans & Gates](reference/plans-and-proof.md) | Plan format, spec locking, the implement gate, review and completion |
| [Verification & Formal V&V](reference/verification.md) | `ae verify`, `ae graph audit`, `ae formal` and product drives |

Internal engineering contracts live under `docs/reference/` in the repository.
