---
name: codebase-context
description: Explain unfamiliar codebases from source-bound Harness facts and targeted code inspection. Use for onboarding or context refresh. Review code with /code-review.
user-invocable: false
---

# Codebase Context

## Purpose

Explain the product from source-bound Harness facts and targeted code inspection. Answer explanation requests without writing. Save `docs/codebase-snapshot.md` only on request through Deliver.

## Trigger Examples

**Should trigger:**
- "Map out the codebase structure"
- "Generate a codebase snapshot"
- "Explain how this repository is organized"

**Should not trigger:**
- "Review this code" → use /code-review
- "Analyze this specific file" → delegate to specialist agent
- "Plan a feature" → use /plan-issue

## Workflow

1. Run `ae report --facts --json` for file/version counts, plan states, check inventory, declared graphs and index currentness. Read `<copilot-home>/skills/references/factual-context.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/references/factual-context.md --json` prints the same file. Retrieve omitted rows or original sources when necessary; do not reconstruct counts or lockfile versions in the model.
2. Inspect the README, relevant entry points, repository context, configuration and solutions to understand purpose, conventions, boundaries and data flow. Choose which facts matter to onboarding.
3. Use the productGraph for declared product delegation. The separate harnessGraph describes installed capabilities. Neither supplies inferred architecture or a proven runtime pipeline. If architecture or flow diagrams are useful, explain the source-backed inference and label it as inferred; include uncertain relationships explicitly.
4. If requested, write the snapshot with purpose, stack, important paths, conventions, relevant knowledge, explanations and source references. Preserve source digests from the factual report instead of inventing a generated date. Label stale evidence and unresolved gaps.

For dependency, change-impact or prior-lesson questions, read `<copilot-home>/skills/codebase-context/references/structural-evidence.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/codebase-context/references/structural-evidence.md --json` prints the same file. Select explicit question kind and bounded seeds, then inspect the cited original sources. Keep simple literal lookups direct.

## Guardrails

- Facts are source-bound observations; stale indexes and omitted rows stay visible.
- A declaration is not evidence that a host executed it.
- Architecture explanation and relevance are agent judgments.
- Write only the requested snapshot. Preserve useful snapshot content and keep the narrative under 300 lines.
