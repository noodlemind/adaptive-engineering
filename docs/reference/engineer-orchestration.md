# Engineer orchestration

The Engineer owns the outcome, accepted plan, and final decision. An implementer gets the current plan revision, allowed paths, acceptance criterion, and focused check. The implementer returns control when an interface contradicts the plan, it encounters an unresolved design choice, it needs a scope change, or the same required check fails twice. The Engineer reviews the evidence and current diff. An accepted change to plan intent or scope goes through `ae plan-update`, then a fresh implement gate. [Plans, gates and proof](plans-and-proof.md)

## What AE learned from other tools

| Host behavior | Application in AE |
| --- | --- |
| Antigravity Orchestrator pairs planning and execution in one conversation and hands control back on failures or user steering. Its `/swarm` separately coordinates independent workers and a verifier. [Orchestrator](https://antigravity.google/docs/models#orchestrator) · [Swarm](https://antigravity.google/docs/swarm) | Reuse the Engineer and implementer roles. Resume from the current plan and diff after a handoff. Keep the independent reviewer separate. |
| Copilot CLI `/fleet` delegates parallelizable plan steps. The Copilot app `/orchestrate` guides child sessions across repositories. [Fleet](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/speed-up-task-completion) · [Orchestrate](https://docs.github.com/en/copilot/reference/github-copilot-app-reference/built-in-skills) | Give tracks separate questions, record their owners and status, and wait for prerequisites before dispatch. |
| Grok Build can give a subagent an isolated worktree. Claude Code's experimental teams share a task list and let teammates message one another. [Grok Build worktrees](https://docs.grok.com/build/features/worktrees) · [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams) | Use distinct worktrees before piloting parallel edits. Keep task ownership and integration decisions with the Engineer. |

## Swarm pilot

Ask the Engineer to use a swarm for two or three independent research tracks. For example, ask one worker to trace who publishes an event in one authorized repository and another to trace how a second repository consumes it. The Engineer records each question, owner, and status, then synthesizes findings with source references. It omits and reports sources outside the authorized scope. When authorized questions depend on each other or native workers lack read-only isolation, the Engineer investigates them serially. The current pilot covers investigation. Delivery still uses the accepted plan and runs named verification on the final integrated change. [Hosts](../hosts.md)

## Qualification plan

1. On a native host, run the same two-repository investigation with the current serial Engineer and the swarm pilot. Include an unavailable source and two sources that disagree. Require correct repository and revision attribution, and require the session to disclose missing evidence.
2. Compare elapsed time, model calls, and completed acceptance criteria. Record the observed worker invocations and effective scope. Keep the pilot on demand until it saves time without reducing evidence quality.
3. Before enabling parallel writes, prototype a plan-bound worklist with disjoint paths, dependencies, and isolated worktrees. Exercise overlapping assignments, worker failure, and a changed plan revision. Require the current implement gate for each writer, explicit integration by the Engineer, and independent review and named checks on the integrated diff.

Fixtures cover the shipped instructions and role mappings. Live host behavior and speed need the native runs above.
