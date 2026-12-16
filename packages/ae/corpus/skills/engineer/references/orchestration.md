# Engineer orchestration

## Plan and execution handoff

Use the [delegation matrix](../../references/engineer-delegation-matrix.md) and [context packet](../../references/subagent-context-packet.md). Give the implementer the current plan and revision, the exact allowed paths, the criterion to satisfy, and the focused check. On a small settled task the Engineer can execute the accepted plan directly. Use the selected host role models when available.

When the implementer returns a blocker or the user steers the task, check the observed facts and current diff against the accepted intent. Recover within scope when possible. If the scope or intent must change, use the revision-bound plan amendment and require a fresh implement gate before more edits. Resolve any new authority through the existing policy. Continue with the unfinished work and the current plan revision.

## Resume a plan

Preserve completed tasks through the plan's structured progress operation. Keep material decisions and outstanding questions in its notes. After a restart, compaction, or host switch, use the same AE home and inspect the selected checkout. If several plans fit, identify the intended one before continuing. Pass the exact plan path to the `ae_orient` MCP tool's `plan` argument when the tool is bound to that checkout, or run `ae orient --read --context-version 2 --dry-run --plan <path> --json`. Read the returned progress, current workflow, and source evidence. If the selected plan is unavailable, locate it in the correct store before continuing. Reconcile user steering and inspect the current diff to recover unrecorded work. Reorient the touched files and establish the current gate before editing. Validate current review and proof before completion.

## Swarm pilot

For an explicit swarm request, select two or three independent read-only tracks with distinct questions and evidence. Omit unauthorized tracks and report their missing coverage. If authorized tracks depend on one another, or the host cannot constrain workers to the authorized read-only scope, inspect them serially and report the limit. Use the host's native delegation only for eligible and available roles. Do not add access, tools, or workspaces to enable parallelism.

Keep a short tracker with each track's owner, question, and state. Give each worker its own packet and expect source references, a conclusion, and any blocker. Resolve conflicting evidence before synthesizing. The Engineer owns edits, integration, and the final decision. During delivery, use the accepted plan and existing review and verification. Worker results cannot authorize an edit or replace independently observed review of the integrated change.
