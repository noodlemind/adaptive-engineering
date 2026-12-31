# Plans & Gates

What a plan records, when AE lets an edit through, and what it takes to finish. The Engineer runs these steps for you in a host; the commands are here for reading its output and for working from the CLI. For the overview, see [How AE Works](../adaptive-engineering.md).

## Deliver a scoped change

| Step | Command | What to look for |
| --- | --- | --- |
| 1. Inspect | `ae begin --query "Describe the task"` | Relevant files, tests, specs, trust and intent |
| 2. Start | `ae begin --file -` with the plan decision on stdin | `gate.pass` is `true` before any edit |
| 3. Review | `ae review`, after the last edit | Reviewers to run and a results template |
| 4. Finish | `ae finish --file -` with the completed template and a learning decision | A completion receipt |

`ae review` and `ae finish` use the active plan and compare against `HEAD`; pass `--plan` or `--base` to change that. `ae finish` assembles the review, runs the trusted checks, and records the learning and completion only if everything passes.

Each reviewer in the template starts as `pending`. Fill in the real result and set it to `completed`; an unchanged template is refused. After another edit, run `ae review` again.

Over MCP, the same steps are `ae_orient`, `ae_begin`, `ae_review_prepare` and `ae_finish`. Use `ae_plan_new` with `start: true` for a plan with phases, intent sources or a verification recipe.

## The plan lifecycle

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Draft: plan-new
  Draft --> Gated: start decision, with an accepted named check
  Gated --> Verified: verify passes, reviews in, no critical finding
  Verified --> Gated: product bytes change, evidence goes stale
  Gated --> Amend: a locked spec is edited
  Verified --> Amend: a locked spec is edited
  Amend --> Gated: amendment accepts the new text, fresh gate
  Verified --> Learned: learning decision for current proof
  Learned --> Gated: product bytes change, evidence goes stale
  Learned --> Complete: completion decision
  Complete --> [*]
```

Changing the code, the goal, the criteria, the scope or the check mappings invalidates the evidence that depended on them. Recording progress does not.

## What a plan contains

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

Each acceptance criterion maps to the named checks that prove it. Without an accepted named check, a plan stays an unlocked draft.

| Format | Use |
| --- | --- |
| `plan_schema: 2` | New full plans |
| `short-v2` | New focused changes |
| `plan_schema: 1`, `short-v1` | Older plans. Still readable, but they record spec paths without content hashes. |

Give a short plan at least one workspace-relative path. With `ae plan-new --goal`, use `--impacted src/cart.js,test/cart.test.js`. With `--file`, include `"scope": ["src/cart.js", "test/cart.test.js"]` in the JSON decision. An older short plan with an empty list can still pass the scope check when nothing governed has changed. Amend its scope before editing.

The Engineer supplies the decisions: goal, scope, criteria, checks. The Harness writes IDs, dates, progress and hashes. Plans live in `~/.ae/projects/<repo-id>/plans/` and change only through `ae plan-new` and `ae plan-update`, so AE refuses direct edits to them. Every update names the revision it was based on; a stale one is rejected rather than merged. The [plan operations reference](../../packages/ae/corpus/skills/references/plan-operations.md) has the JSON shapes.

When you omit the slug, `ae plan-new` derives the filename from the goal. If the goal contains letters or digits but produces no usable ASCII slug, AE uses `goal-` followed by 12 hexadecimal characters. The plan keeps the original text. Supply a slug such as `sort-books` if you want a readable filename.

## Spec locking

`ae orient` lists the specs it finds as `intentSources`. The plan records the ones that apply, and under `content-v1` AE stores the SHA-256 of each when the plan locks.

- Editing a locked spec invalidates the gate and the proof until an amendment accepts the new text. The amendment records the old and new hashes and the reason.
- If the repository has specs and the plan names none, the gate fails and says which it expected.
- A spec that is missing or is a symlink fails the lock.
- If the code should differ from the spec, change the spec in the same pull request. Do not rewrite it to match the code without saying so.

Long lists are paged: `ae orient --read --intent-page 1 --json`.

## The implement gate

A product edit needs a locked plan and a current gate. Host hooks ask the Harness before each edit and deny it otherwise. What happens after a denial depends on the [enforcement mode](../adaptive-engineering.md#enforcement-modes).

The gate fails when:

- the plan is a draft, or has no accepted named check;
- a spec is missing from the plan or changed since it locked;
- issue work is on the default branch of your main checkout.

`ae worktree --slug <name>` fixes the last one. It opens a linked worktree that shares the same plans. The worktree is populated from committed bytes without running Git filters, so Git LFS files stay as pointers until you run `git lfs pull`.

### Terminal commands

Hooks let a known set of read-only commands through. Scripts, package commands and unclear shell syntax count as opaque, because AE cannot tell what they change. An opaque command needs a current gate, current trust, and an exact match with a required named check in the plan. Any command that might have written files means verification has to run again, even if the command failed.

This checks which commands run. It is not a sandbox and does not inspect what a script does.

## Independent review

Whoever wrote the change cannot also be its reviewer. The Engineer runs `ae review prepare`, the host runs the reviewers in separate contexts, and `ae review assemble` accepts only results that match that exact diff. A self-review or the word "completed" does not count, and `ae verify` fails while a required review is missing or a critical finding is open.

Product plans list `code-review` under `reviews.required`. A docs plan may leave the list empty. When capability discovery is configured, any non-docs plan with an empty required list still needs a current independent code review before `ae verify` passes.

### Flow tracing

Every code review reserves a seat for `spec-flow-analyzer`. For each changed entry point it traces one working flow and every way the flow can go wrong: malformed input, boundary values, dependency failure, concurrency, old state, abuse, and crossing a system boundary.

Each step and test must name a real file and line. The result is refused if a class is skipped without a reason, or if an untested flow is called a pass. Changes to prose or media alone need no trace.

### Findings

A P1 or P2 finding can be sent to the `decision-agent` for a second judgment. If it disagrees, a P2 or P3 is marked refuted. A P1 is marked disputed and keeps blocking until you or a fix resolves it. Every finding stays in the report.

### Review tour

`ae review tour` records a walkthrough for the person approving the change: its purpose, behavior before and after, links into the code and tests, the evidence, and open questions. It is tied to the reviewed revision and does not affect whether verification passes.

### Reviewing a document

`ae review prepare --domain document --file <path>` reviews chosen Markdown files, including draft plans. It does not accept a plan or count as a delivery review.

## Checks and evidence

`ae verify` runs the plan's checks and ties the results to the code. [Behavioral checks](verification.md#behavioral-checks) covers what counts as a pass, and [Named checks](project-setup.md#named-checks) how to configure them.

AE keeps a short excerpt of each output stream, at most 4,000 characters, and redacts secrets it recognizes. It cannot recognize every secret format, so keep credentials out of test output.

A check can also save structured results. List up to 16 JSON files under `artifacts`, and have the command write them to the directory in `HARNESS_CHECK_ARTIFACT_DIR`. Each may be up to 1 MiB. A missing or malformed file fails the check, and a file changed later invalidates the evidence.

## Learning and completion

After verification passes, the Engineer decides what the task taught:

- a lesson worth keeping, published as a private episode with its trigger, claim and limits;
- or `no-learning`, which is a normal outcome for routine work.

Completion then needs current proof, a finished learning decision, and every task in the plan checked off. A code change never checks off a task by itself. On Claude Code and Codex, the Stop hook repeats this test before the session can end.

If a final write is interrupted, run the completion command again. Repeating an identical request returns the same completion ID, while a changed decision or stale proof is refused.

## Playbook worklists

A plan can follow a playbook, a numbered procedure whose exact text is locked with the plan. `ae todo sync --plan <path>` turns its steps into a worklist shared by linked worktrees, so an interrupted task resumes where it stopped. A step that does not apply is recorded on the plan with a reason. Finishing the worklist does not satisfy acceptance criteria; only checks do.

### Caffeinated delivery continuation

`caffeinated` is an experimental internal skill that helps the Engineer carry an accepted plan with a playbook through to completion. It adds no authority and cannot widen the scope. Its [activation tests](../../packages/ae/test/caffeinated.test.mjs) and [lifecycle tests](../../packages/ae/test/deterministic-delivery.test.mjs) check the mechanics; no model benefit has been measured.
