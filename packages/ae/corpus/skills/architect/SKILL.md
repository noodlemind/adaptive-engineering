---
name: architect
description: "Sketch types, signatures, and module boundaries before code. Use for a new shape or /architect. Not for a one-file bug that matches the local pattern -- implement it. Not for a diff -- use /code-review."
user-invocable: false
---

# Architect

Sketch the shape of a product change before writing it, when that shape is not already the local pattern. This skill decides types, signatures, and module boundaries. It does not sequence the work and it does not judge a diff.

## When to Use

- The change introduces a module, type, or responsibility the repo does not already have
- Two designs are plausible and the wrong boundary would be expensive to unwind
- The user asks to sketch, design the shape, or run `/architect`

## Trigger Examples

**Should trigger:**

- "Sketch the module boundaries before we add this subsystem"
- "This change does not match a pattern already in the repo"
- "Design the types and signatures first"

**Should not trigger:**

- "Fix this null check in the existing parser" — implement the one-file bug
- "Review this diff" — use /code-review
- "Break this known change into phases" — use /plan-issue

## Workflow

### 1. Ground

Read the code the change would sit beside. Name the module that already owns this job, or say that none does. Record the local pattern in a few lines: the type, the function that callers already use, and the file that owns the decision.

Read `<copilot-home>/skills/engineer/references/performance-engineering.md` and `<copilot-home>/skills/references/verification-ladder.md` with the host read tool when choosing types, module boundaries, algorithms, queries, concurrency, or dependencies. Outside the enforce hook, `ae get --reference skills/engineer/references/performance-engineering.md --json` prints the performance file. For journey design, assess both architecture/flow and implementation/dependency choices using the full reference.

### 2. Sketch

Write the sketch before code. Keep it to one screen:

- the types, refinement bounds, and fields that cross a boundary (make illegal states unrepresentable)
- the function signatures callers will use
- the deep module that owns each decision (and any `.ae-project/boundaries.yaml` rule if new)
- dead code and legacy APIs deleted first so agents never copy stale patterns (prefer AST codemods over text find-and-replace for repo-wide changes)
- what was subtracted so a new module was not added by default

No implementation in this step.

### 3. Screen

Read `<copilot-home>/skills/architect/references/design-red-flags.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/architect/references/design-red-flags.md --json` prints the same file. Check the sketch for a shallow module, leaked knowledge, a split that follows time instead of knowledge, and a pass-through. If one of those is the structure, scrap the sketch. Remove a module before adding one, then draw the boundary again.

### 4. Proceed

When the user asked to decide the shape, show the sketch and wait. When Deliver loaded this skill to unblock an edit, write the sketch into the plan with `ae plan-update` and continue. Do not open a `~/.ae` plan in the editor.

### 5. Implement

Stop and redraw when implementation changes ownership, a public type, a signature or a promise to callers. A local rename that preserves the boundary can proceed within scope.

## Error Handling

- **No local pattern to read** — say what is absent, then sketch the smallest boundary that hides one decision.
- **The user rejects the sketch** — scrap it and draw one alternative. Do not keep both.
- For a missing file or a failed plan update, read `<copilot-home>/skills/references/error-handling-patterns.md` with the host read tool. Outside the enforce hook, `ae get --reference skills/references/error-handling-patterns.md --json` prints the same file.
