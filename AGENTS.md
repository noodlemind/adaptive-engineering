# AGENTS.md

This file provides context for AI coding agents working in this repository. It follows the [AGENTS.md open standard](https://agents.md/) under the Linux Foundation's Agentic AI Foundation.

## Project Overview

This repository is Adaptive Engineering (AE): the `ae` CLI in `packages/ae/` (npm package `ae-harness`) and the corpus of skills, agents and instructions it installs into a coding host. The Engineer decides; the Harness (`ae`) orients, gates, verifies and records. `ae host setup` projects the corpus into Claude Code, Codex, Cursor or terminal integrations; `ae install` keeps the legacy GitHub Copilot path. Host capability declarations and actual native qualification are separate. Product repositories never receive a copy of the corpus.

User documentation lives in `README.md` and `docs/`. The concept and contract overview is `docs/adaptive-engineering.md`; detailed contracts are in `docs/reference/`.

## Build and test

```bash
npm ci --prefix packages/ae
cd packages/ae
npm test               # full suite (CI runs only a fast tier on PRs)
npm run check:repo     # repository contract tests, including docs and links
npm run check:engineer # generated Engineer files match the contract
npm run check:release  # versions, packaged assets and prompt budgets
```

Before opening or updating a PR, run `node scripts/full-suite.mjs` from the repository root and paste the receipt line it prints into the PR description; PR CI runs only a fast tier (see `.github/CI.md`).

On macOS, run tests with `TMPDIR="$(cd "$TMPDIR" && pwd -P)/"`; AE refuses the redirected `/var` temporary path. Run the CLI from source with `node packages/ae/bin/ae.mjs`.

## Architecture

The system is skill-first. Skills are the primary reusable workflow contracts; agents, instructions, checks, plans, and solution docs support those skills.

Engineer behavior is authored once in `packages/ae/corpus/skills/engineer/references/contract.md`. `packages/ae/corpus/hosts/engineer-adapters.json` supplies metadata for the two committed example exports; `lib/hosts/engineer-exports.mjs` renders those examples. Edit the sources, then run `npm --prefix packages/ae run generate:engineer`; `check:engineer` and release validation reject drift. Do not hand-edit generated entry points. Runtime `ae host setup --host claude-code|codex|cursor|terminal` compiles the complete current corpus dynamically through `lib/hosts/host-profiles.mjs` and `lib/hosts/projection.mjs`, tracking live corpus digests (`corpusDigest`) and selecting native skill, role and instruction representations. Host setup/status/remove own their configuration separately from the CLI installation. `ae mcp serve` and `ae host export` provide the bounded local tool and portable-package paths. Configuration and fixture evidence do not establish native editor/model or cross-OS qualification; preserve the reported limits.

- **Skills** (`packages/ae/corpus/skills/*/SKILL.md`, read from `~/.copilot/skills/`): workflow contracts (internal support: `ensure-plan`, experimental accepted-plan continuation `caffeinated`, on-demand `ensure-capability`, `auto-compound`, `auto-skill-draft`, per-role model setup `setup-models`; design-before-code: `architect`; memory/utility: `recall`, `index-memory`, `codebase-context`, `consolidate`; single public entry **`@engineer`** plus user-invocable `/engineer`, `/harness-doctor`, `/onboard-repo`, `/project-readme`, and `/triage-issues` — every other surviving skill is engineer-internal, loaded on demand). Engineer mode selection routes incoming work; Answer mode handles quick Q&A directly without plans or edits. `/project-readme` creates or updates project README files. `/create-primitive` decides and creates the right primitive type. Domain skills include `/java`, `/python`, `/sql`, and `/aws`. The connected skill chain `/brainstorming` (optional) → `/capture-issue` → `/plan-issue` → `/deepen-plan` (optional) → Engineer Deliver mode → `/code-review` → `/compound-learnings` is an internal sequence used only within Deliver mode.
- **Agents** (`packages/ae/corpus/agents/*.agent.md`, read from `~/.copilot/agents/`): source inventory includes stateless domain experts, a delivery classifier, an internal decision-agent, Engineer, an implementer, and coordinators. Agents are used when work needs separate judgment, tool authority, runtime profile, isolation, or accountability. Active language/cloud/data reviewers include Java, Python, SQL, and AWS.
- **Instructions** (`packages/ae/corpus/instructions/*.instructions.md`, 5 files, read from `~/.copilot/instructions/`): Scoped context that activates based on file patterns.
- **Prompt wrappers**: Retired. `.github/prompts/` no longer exists — users select `@engineer` from the agent dropdown, and `ae upgrade` purges previously hydrated wrappers via `retired.json`.
- **Review checks** (`packages/ae/corpus/skills/code-review/references/checks/*.md`, read from `~/.copilot/skills/code-review/references/checks/`, optional product `.github/checks/*.md`): Bundled and product-specific review criteria discovered by `/code-review`.

Selected native hosts support schema 1 personal skill, agent, and instruction creation through mapped writers with selected-root resource list/show/validate. Updates require the observed digest and cannot replace arbitrary unowned or setup-owned resources. Preserve pending-reload, context-routed, or manual activation limits; publication is not invocation proof. Do not use Copilot metadata as a fallback for an unmapped type. Shipped-role projection and personal-resource creation are separate capabilities.

## Connected Pipeline

Issues flow through a state machine:

```text
@engineer: Answer → direct, ceremony-free reply; Investigate → evidence-backed read-only report
           Deliver → orient → establish intent → investigate → work → on-demand gaps → review → verify → compound → report

Deliver-mode internal skill chain:
/recall (recommended) → /brainstorming (optional) → /capture-issue → /plan-issue → /deepen-plan (optional) → Deliver execution (code-implementer) → /code-review → /compound-learnings → /index-memory
                         open → planned → in-progress → review → done
```

Harness architecture: `docs/adaptive-engineering.md` and `docs/reference/plans-and-proof.md`. Knowledge lookup: `~/.copilot/skills/references/knowledge-locations.md`.

New plan files live in `~/.ae/projects/<repo-id>/plans/`. Checkout runtime state (`session.json`, `decisions/`) lives externally under `~/.ae/checkouts/<checkout-id>/` (zero `.harness/` runtime residue), per-project trust lives in `~/.ae/trust-index/`, project policy/checks live under `.ae-project/`, and local structural indexes use SQLite WAL under `~/.ae/index/`. Optionally, `ae config set blink.home <path>` enables centralized Blink v0.11.0 CLI & `--batch` storage (`lib/workspace-port.mjs`, `lib/blink-client.mjs`) in isolated `project/<repo-id>` and `ae/integrations` (`ae api` + `api-integration` skill + read-only `api-integrator` agent) notebooks (`blink-mcp` excluded). Existing `.harness/plans/` and `docs/plans/` remain readable legacy locations. Harness returns the path and updates managed plans from authored decisions. Plans track state via YAML frontmatter (`status`, `plan_lock`, `phase`). Team-wide learnings hydrate from `packages/ae/corpus/knowledge/` to `~/.copilot/knowledge/`. Run `/recall` before engineering work. Discovery consent, exclusions, and scoped standing grants persist outside the product checkout. Explicit user teachings retain source attribution and authority; inferred lessons remain provisional. Preserve the full corpus and use a disposable reduced dependency closure when evaluating minimal installations. Inter-step memory flows through plan sections including `## Memory Cards`, `## Context`, `## Research Notes`, and `## Activity`. See `docs/adaptive-engineering.md`.

## Directory Structure

```
.ae-project/       — product policy, checks, and routing (replaces legacy .github/harness/)
.github/
  checks/          — optional product-specific review check examples
  agent-context.md — this repository's accumulated knowledge, not a global primitive
  workflows/       — CI: full suite on Linux and Windows, docs build, package candidates
.vscode/
  mcp.json         — MCP server configuration
docs/
  getting-started.md, using-ae.md, hosts.md — user guides
  adaptive-engineering.md — how the Engineer and Harness work, and how capability is acquired
  reference/       — detailed contracts (plans and proof, project setup, verification, domains, ...)
  migration/       — moving from the older harness command and state
  site/            — Pages layout; scripts/build-docs.mjs builds the site from the Markdown sources
packages/ae/  — CLI package
  bin/ lib/        — command entry point and harness kernel
  test/            — Node test suite
  corpus/
    skills/        — skill directories with SKILL.md (derive inventory from source)
    agents/        — host-neutral agent definitions (Engineer is generated)
    hosts/         — metadata and committed example exports; runtime projection/setup is in lib/hosts/
    instructions/  — 5 scoped instructions (harness-global, TypeScript, Python, Java, PostgreSQL)
    hooks/         — install-time Copilot hooks
    knowledge/     — team-wide solutions + manifest (hydrated to ~/.copilot/knowledge/)
    enterprise/    — optional company overlay (hydrated to ~/.copilot/enterprise/)
    copilot-instructions.md — shared context for all agents
```

## Conventions

- **Agent design**: Judgment-criteria style — define what to look for, not what commands to run
- **Skills**: Progressive disclosure — frontmatter (discovery) → body (activation) → references (execution)
- **Primitive boundaries**: Default repeated procedures to skills; create agents only for distinct judgment, authority, isolation, or evaluation standards; prompt wrappers are retired.
- **Testing**: TDD mandatory — failing test → minimal fix → cleanup
- **Diffs**: Surgical changes only. No drive-by refactoring.
- **Knowledge compounding**: Team learnings in `packages/ae/corpus/knowledge/solutions/` (hydrated to `~/.copilot/knowledge/`). New product plans use `~/.ae/projects/<repo-id>/plans/`; legacy plan paths remain readable. New private episodes use `~/.ae/projects/<repo-id>/docs/solutions/`; committed `docs/solutions/` remains readable. Run `/recall` before similar work.

## Coding Standards

- Follow existing patterns in the codebase. Consistency over personal preference.
- Never commit secrets or credentials.
- Validate input at system boundaries.
- Keep it simple — three similar lines are better than a premature abstraction.

## Orchestration

The `engineer` agent is a full-cycle hybrid and the coordinator for adaptive capability expansion. It classifies Answer, Investigate, Deliver, or Review before acting; only Deliver mode enters the nine-step lifecycle and mutation/verification gates. It understands requirements, selects the right skill/flow, debugs, plans, implements, verifies, and delegates implementation to `code-implementer` or specialist review/research agents when separate judgment, authority, or isolation is useful. Use eligible shipped and consented external capabilities. On a specific miss, do one bounded consented refresh. Missing required specialists go through a capability-gap proposal and `/create-primitive` on first need under direct or scoped standing authorization; recurring durable skills require promotion evidence. The native decision-agent judges exact actions and readiness with a host-selected small model when effectively available, otherwise inheritance. It cannot grant authority or replace named verification. Internal review/repair precedes a current visual tour for human review. `code-review-coordinator` and `plan-coordinator` are internal-only — dispatched by the Engineer for merge isolation, never invoked by users — and use `tools: ['agent']` to delegate work to specialist agents as subagents. `code-review-coordinator` is a thin dispatcher of the `/code-review` skill, which owns all criteria, confidence scoring, and checks. Each subagent runs in isolated context, and coordinators dispatch in parallel batches (3-4 at a time) when the selected host supports isolation; same-context Engineer judgment never establishes independent review. Pipeline handoffs between steps are guided by the Engineer itself.

### Frontmatter Properties (VS Code 1.109)

- `user-invocable: false` — Hides an agent from the `@` menu for cleaner discovery. Treat this as UX control, not a security boundary.
- `agents: [...]` — Allowlist of agents this agent can invoke as subagents (empty array `[]` prevents accidental spawning)
Subagent orchestration works natively in VS Code 1.109+ without experimental settings. Agent files avoid provider-specific model pinning so the active GitHub Copilot host controls model selection.

### Skill Patterns

Skills follow proven design patterns from Google ADK and Compound Engineering:
- **Code review** uses confidence-scored persona synthesis with structured JSON findings, merge/dedup, and action routing (safe_auto/gated_auto/manual/advisory). Review personas and findings schema in `references/`.
- **Document review** uses 4 personas (design, scope, coherence, feasibility) as a quality gate between pipeline stages. Evaluation criteria in `references/`.
- **Plan deepening** presents research findings interactively for user accept/reject before integration.
- **Pipeline boundaries** are explicit: Engineer Deliver mode owns execution against a locked plan; planning, review, and compounding remain separate procedures.
- **Error handling** is skill-specific, referencing shared patterns from `~/.copilot/skills/references/error-handling-patterns.md`.
- **All skills** have trigger examples (3 should-trigger, 3 should-not) and negative triggers for confusable pairs.
- **Primitive boundary checks** bundled under `packages/ae/corpus/skills/code-review/references/checks/` (read from `~/.copilot/skills/code-review/references/checks/`) catch skill-vs-agent-vs-instruction drift during reviews.

## Standardization Reference

Read `docs/adaptive-engineering.md` before adding or substantially changing agents, skills, instructions, checks, plan structure, or solution templates.

### When adding or removing agents or skills

Keep these files in sync:

1. `AGENTS.md` — counts and inventory
2. `packages/ae/corpus/copilot-instructions.md` — shared context
3. `.github/agent-context.md` — repository knowledge
4. `packages/ae/corpus/knowledge/capability-registry.yaml` — lifecycle state
5. `README.md` and `docs/` — if user-visible behavior changed
6. `docs/adaptive-engineering.md` or `docs/reference/` — if primitive boundaries or workflow contracts changed

## Accumulated Knowledge

Read `.github/agent-context.md` for this repository's patterns. In product repositories, follow `~/.copilot/skills/references/knowledge-locations.md`.
