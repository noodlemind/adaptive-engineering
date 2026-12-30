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

AE answers each one with a mechanism rather than a prompt. Host hooks deny product edits until a plan is locked. `ae verify` runs your project's own checks and ties the result to the exact bytes. Lessons are recorded only after those checks pass, or when you teach one with `ae remember`. For the properties tests cannot settle, `ae formal` connects verifiers such as TLA+ and Z3 to the same evidence.

## Core pillars

1. **Judgment is separate from determinism.** Your model decides intent, design and trade-offs. The `ae` CLI, which never calls a model, locks plans, gates edits, runs checks and keeps the record.
2. **Correctness is checked, not claimed.** Each property goes to the cheapest deterministic check that can decide it, from types and tests to [formal methods](docs/reference/verification.md#formal-verification).
3. **People hold authority.** Project commands run only after you approve them on your machine. A missing check or review fails closed.
4. **Capability is earned.** Skills and specialist reviewers are added when real work exposes a gap, with your consent.
5. **Knowledge compounds under governance.** Lessons from verified work return in the next task, and you can confirm, dispute or retire them.
6. **Your host stays yours.** One contract runs in each supported host, with no `.harness/` directory in your repository.

[How AE Works](docs/adaptive-engineering.md) explains the architecture behind them.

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

## Quick start

Requires Node.js 20+, Git and a supported host.

```bash
npm install -g @clype/ae

ae host setup --host claude-code     # or codex, cursor, terminal
cd ~/code/your-project && ae init-repo
```

Or install from a source checkout:

```bash
git clone https://github.com/noodlemind/adaptive-engineering.git
cd adaptive-engineering
npm ci --prefix packages/ae
npm install -g ./packages/ae
```

Then open your project in the host and run `/onboard-repo` to index the repository and prepare its checks, or go straight to `/engineer <what you want>`. In Codex, mention `$engineer`; [Supported Hosts](docs/hosts.md#set-up-a-host) covers the others.

Host setup installs hooks that apply to every repository you open with that host. Read the [Quickstart](docs/getting-started.md) before you install, including how to try AE in advisory mode.

## Documentation

| Read | To |
| --- | --- |
| [Quickstart](docs/getting-started.md) | Install, connect a host and run a first task |
| [How AE Works](docs/adaptive-engineering.md) | Understand the Engineer, the Harness and how capability grows |
| [Daily Workflow](docs/using-ae.md) | Ask well, read results, work with a team, troubleshoot |
| [Supported Hosts](docs/hosts.md) | Set up each host and know its limits |
| [Migrating to ae](docs/migration/ae.md) | Move from the older `harness` command and `~/.harness` state |
| [CLI Reference](packages/ae/README.md) | Look up a command or an exit code |
| [Project Setup & Trust](docs/reference/project-setup.md) | Configure checks, trust, storage and API connections |
| [Plans & Gates](docs/reference/plans-and-proof.md) | See what a plan records and what blocks an edit |
| [Verification & Formal V&V](docs/reference/verification.md) | Choose and run checks, audits and formal verification |

## Supported hosts

| Host | Setup | Gated edits | Completion held until proof |
| --- | --- | --- | --- |
| Claude Code | `ae host setup --host claude-code` | Yes | Yes |
| Codex | `ae host setup --host codex` | Yes | Yes |
| Cursor | `ae host setup --host cursor` | Yes | Advisory |
| Terminal | `ae host setup --host terminal` | No hooks; manual CLI | No |
| GitHub Copilot | `ae install --configure-vscode` (legacy) | VS Code and Copilot CLI | See [Supported Hosts](docs/hosts.md) |

## Status

AE is at version 1.1.0. `ae --version` prints the version you installed.

- **Native behavior is not certified.** Automated tests cover the mechanics on Linux and Windows, but they do not prove that your host loaded the hooks. Setup reports `nativeQualification: unverified` for that reason. Try AE on the host, version and OS you plan to rely on.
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
