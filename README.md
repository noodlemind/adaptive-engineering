# Adaptive Engineering

**The Engineer decides. The Harness checks the work and keeps the record.**

Adaptive Engineering (AE) turns the coding agent you already use into an accountable engineer. The agent still does the thinking. AE adds a deterministic harness around it: a change needs an accepted plan before the first edit, "done" needs your own checks passing on the final code, and lessons from verified work carry into the next task.

AE starts small: one Engineer and the `ae` harness. Skills, specialist reviewers and project rules are acquired when the work shows they are needed, under authority a person grants, either for one action or as a scoped standing grant.

## Why

Coding agents are fast, and they are confident whether or not they are right. Four problems come up again and again:

- **Edits without intent.** The agent starts changing files before anyone agreed on what "done" means.
- **Claims without proof.** "All tests pass" is a sentence in the chat, not evidence bound to the code that shipped.
- **Lessons that evaporate.** What one session learned is gone in the next.
- **Probabilistic checks on deterministic invariants.** Happy-path unit tests miss race conditions, policy edge cases and spec drift; chat-level reasoning cannot prove an invariant holds across reachable states.

AE answers each one with a mechanism rather than a prompt. Host hooks deny product edits until a plan is locked. `ae verify` runs the project's own named checks and records the result against the exact bytes, while `ae formal` binds TLA+/TLC, SMT and other Layer-4 verifiers with anti-cheat audits and drift tracking. A Deliver task records a lesson only after its checks pass, or you can teach AE directly with `ae remember` so verified learnings return in the next task's context.

## Core pillars

1. **Judgment separated from determinism.** The Engineer (your host model) decides intent, design and trade-offs; the Harness (`ae`, which never calls a model) owns orientation, plan locking, edit gates, check execution and completion records. Only Deliver mode can edit files.
2. **Formal and deterministic verification and validation.** Verification (*did we build it right?*) pushes invariants down the 7-layer Verification Ladder—types, static boundary checks (`ae graph audit`), integration/property tests (`ae verify`), and Layer-4 formal methods (`ae formal` with TLA+/TLC, Quint, Z3, Kani/CBMC or Lean 4, enforcing anti-cheat audits, mandatory negative controls, `sync_commit` drift tracking and Mermaid statechart counterexamples). Validation (*did we build the right thing?*) binds locked `content-v1` specs, criterion-to-check mappings, `spec-flow-analyzer` positive and negative flow tracing, real-path verification drives and `ae review tour` to the exact shipped bytes. See [Formal and deterministic verification and validation](docs/adaptive-engineering.md#formal-and-deterministic-verification-and-validation) and [Selected formal verification](docs/reference/verification.md#selected-formal-verification).
3. **Explicit human authority and fail-closed trust.** Named checks are argv arrays run without a shell and require per-person, per-machine `ae trust approve` pinned to exact file bytes. Scoped routine actions may use bounded native `decision-agent` receipts; humans keep final authority over trust, scope and merge. Missing checks or unobserved reviews fail closed.
4. **Earned, adaptive capability.** Start standalone with one Engineer and the Harness. Skills, specialist reviewers and scoped instructions are acquired only when real work exposes a gap, under explicit consent, and promoted to `active` only with evaluation evidence.
5. **Verified, governed compounding memory.** Lessons flow through three single-writer tiers—private verified episodes (or explicit `ae remember` teachings), a Git-backed learning store injected by `ae orient`, and reviewed corpus behavior—kept accurate by recall feedback, stale-binding re-checks and human governance (`ae learning`).
6. **Host-first portability and epistemic honesty.** One Engineer contract projects natively into Claude Code, Codex, Cursor, Terminal or GitHub Copilot with zero `.harness/` clutter committed to your repository. AE explicitly names what it does not prove, including `nativeQualification: unverified` until qualified on your host and OS.

Read [How Adaptive Engineering works](docs/adaptive-engineering.md#core-pillars) for the full architecture behind these pillars.

## How it works

```text
@engineer: Answer      → direct, read-only reply
           Investigate → evidence-backed, read-only report
           Deliver     → orient → lock intent → gate → work → review → verify → compound → report
           Review      → independent assessment
```

You ask the Engineer for an outcome. It picks one of four modes. Only Deliver can edit files, and every Deliver task runs the same loop. The `ae` harness never calls a model: it orients the task, locks the plan, gates edits, runs checks without a shell, and stores evidence and learnings outside your repository.

```mermaid
flowchart TD
  you(["You"]) -->|"ask for an outcome"| eng["Engineer in your coding host<br/>your model, one shared contract"]
  eng -->|"Answer, Investigate, Review"| reply["Read-only reply or report"]
  eng -->|"Deliver"| harness
  hooks["AE host hooks"] -.->|"deny product edits without a gate"| eng
  subgraph harness["Harness: the ae CLI, which never calls a model"]
    direction LR
    orient["orient"] --> lock["lock the plan"] --> gate["implement gate"] --> verify["verify named checks"] --> record["record evidence and learnings"]
  end
  harness --> state[("~/.ae<br/>plans, episodes, learnings")]
  state -.->|"the next task starts here"| harness
```

<details open markdown="1">
<summary>Animated walkthrough: plays three times, then shows a summary. Collapse to hide it.</summary>

![Animated walkthrough of one Deliver task: orient, an edit denied before the plan is locked, lock intent, gate, work, review, a failing check sent back to work, a passing verify, compound and report](docs/diagrams/animated/deliver-loop.svg)

</details>

Read [How Adaptive Engineering works](docs/adaptive-engineering.md) for the full model.

## Quick start

Requires Node.js 20+, Git and a supported host.

```bash
npm install -g @clype/ae

ae host setup --host claude-code     # or codex, cursor, terminal
cd ~/code/your-project && ae init-repo
```

Or install from a local source checkout instead:

```bash
git clone https://github.com/noodlemind/adaptive-engineering.git
cd adaptive-engineering
npm ci --prefix packages/ae
npm install -g ./packages/ae
```

Then open your project in the host and either run `/onboard-repo` (to index the repo, trace architecture/flows/state machines into the delta-aware `ae kb` Repo KB, prepare checks for a single `ae trust approve`, and set up optional Layer-4 `ae formal` checks) or start `/engineer` directly (`/engineer` in Claude Code and Cursor, `$engineer` in Codex). [Hosts](docs/hosts.md#set-up-a-host) covers the others.

Host setup installs hooks that apply to every repository you open with that host. Read [Getting started](docs/getting-started.md) before you install, including how to try AE in advisory mode.

## Documentation

| Read | To |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, connect a host and run a first task |
| [Using AE](docs/using-ae.md) | Ask well, read results, work with a team, troubleshoot |
| [Hosts](docs/hosts.md) | Per-host setup, capabilities and limits |
| [How Adaptive Engineering works](docs/adaptive-engineering.md) | Understand the Engineer, the Harness and how capability grows |
| [Write-ups](docs/write-ups/index.md) | Engineering deep-dives on the deterministic harness, SDLC architecture and formal V&V |
| [Reference](docs/adaptive-engineering.md#reference) | Detailed contracts for plans, verification, domains and more |
| [CLI reference](packages/ae/README.md) | Every `ae` command |
| [Migration guide](docs/migration/ae.md) | Move from the older `harness` command and `~/.harness` state |

## Supported hosts

| Host | Setup | Gated edits | Completion held until proof |
| --- | --- | --- | --- |
| Claude Code | `ae host setup --host claude-code` | Yes | Yes |
| Codex | `ae host setup --host codex` | Yes | Yes |
| Cursor | `ae host setup --host cursor` | Yes | Advisory |
| Terminal | `ae host setup --host terminal` | No hooks; manual CLI | No |
| GitHub Copilot | `ae install --configure-vscode` (legacy) | VS Code and Copilot CLI | See [Hosts](docs/hosts.md) |

## Status

AE is at version 1.0.0. `ae --version` prints the version you installed.

- **Installable CLI (`@clype/ae`).** Install globally via `npm install -g @clype/ae` or pack/install from source (`npm install -g ./packages/ae`).
- **Zero `.harness/` workspace runtime clutter.** Product repositories store project authority under `.ae-project/`, per-project trust in `~/.ae/trust-index/`, SQLite WAL structural indexes under `~/.ae/index/`, checkout session state in `~/.ae/checkouts/<checkout-id>/`, and host assets compiled dynamically by `lib/hosts/`.
- **Optional centralized Blink workspace (v0.11.0 CLI & `--batch`).** Configure `ae config set blink.home <path>` (`blink.mode` `fs|dual|blink`) to store clean Markdown plans, sealed plan trails, learnings, API integration profiles/notes (`ae api`), and trust mirrors in isolated `project/<repo-id>` and `ae/integrations` notebooks (`blink-mcp` is excluded).
- **Native behavior is not certified.** Setup reports `nativeQualification: unverified`. The mechanics are covered by automated tests on Linux and Windows, but a configured hook is not proof that a particular host version loaded it. Try AE on the host, version and OS you plan to rely on.
- **Hooks are global.** Host setup affects every repository you open with that host. Use `HARNESS_ENFORCEMENT=observe` while evaluating.
- **`ae doctor` is for the legacy Copilot install.** On other hosts use `ae host status`.

## Repository layout

```text
packages/ae/            the ae CLI (npm package @clype/ae)
  bin/ lib/             command entry point and harness kernel
  corpus/               skills, agents, instructions and knowledge that ae installs into a host
  test/                 Node test suite
docs/                   guides, the concept doc and reference pages
.github/                CI workflows and this repository's own AE configuration
```

## Contributing

Issues and pull requests are welcome. Open an issue before a large change. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Acknowledgements

AE's planning, review and compounding loop builds on ideas from [Compound Engineering](https://github.com/EveryInc/compound-engineering-plugin). Its Node-only state-model checker's report, with a shortest path for each broken rule and a chart that marks where it breaks, learns from [Lauren Tan's pstack `/statechart`](https://github.com/cursor/plugins/tree/4dd1d05818d19792e7cd6e818f1667f95f7e1dbe/pstack/skills/statechart). AE ships its own implementation and no pstack source. See [third-party notices](packages/ae/THIRD-PARTY-NOTICES.md).

## License

MIT License. See [LICENSE](LICENSE).
