---
name: recall
user-invocable: false
description: Recall team and repo knowledge before engineering work. Delegates ranking to ae orient/recall. Not for implementation.
argument-hint: "[task description]"
---

# Recall (CLI-first)

**Phase 0** — load bounded context before investigation. Read `<copilot-home>/skills/references/harness-tool-contract.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/references/harness-tool-contract.md --json` prints the same file.

## Steps

### 1. Orient (preferred)

```bash
ae orient --query "<task keywords>" --workspace . --json
```

Read **only** `.harness/context-pack.md` (≤2 KB) — it also carries the top-3 trigger-matched learnings, attributed by id, with insight-derived claims fenced `[unverified memory — advisory]`. Do not paste CLI stdout into chat.

### 2. Or standalone recall

```bash
ae recall "<keywords>" --limit 3 --workspace . --json
```

`--scope workspace` narrows recall to active learnings for this repository. Use `--scope personal` only at the user's request for their own cross-repository memory. Treat personal matches as advisory and keep them out of workspace artifacts and delegated context.

`read` returned paths only. Keep ≤25 lines per solution. Read `<copilot-home>/skills/references/context-budget.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/references/context-budget.md --json` prints the same file.

### 3. Summarize

Produce ≤15 bullets with `source:` paths. Recommend next step (resume plan, `/capture-issue`, `/code-review`).

Do not edit product code. Do not manually scan manifest or all plans — harness already ranked them.

## Trigger Examples

**Should trigger:**
- "Find lessons relevant to this race."
- "Recall evidence before planning a migration."
- "Retrieve prior solutions for the failing check."

**Should not trigger:**
- "Write an implementation."
- "Publish a new solution."
- "Approve a capability expansion."
