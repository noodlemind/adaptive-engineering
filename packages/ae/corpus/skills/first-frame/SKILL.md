---
name: first-frame
description: Frame intent with expert terms, checkable invariants, and a clearer brief. Use before mode selection when requested or when ambiguity could change the outcome, scope, or proof.
user-invocable: false
---

# First Frame

Engineer loads this skill before selecting a mode when plausible interpretations would change the intended outcome, scope, or evidence of success, or when the operator explicitly asks for framing. The skill refines the request without executing it.

## Trigger Examples

**Should trigger:**
- "Make retries safe." The failure could be duplicate effects or downstream overload.
- "Find where customer status comes from." The request could mean the source of truth, a computed field, or the value the UI displays.
- "First-frame this request before you start." The operator explicitly asks for framing.

**Should not trigger:**
- "What does `maxRetries` default to?" Answer directly.
- "Rename `retryCount` to `attemptCount` in `metrics.ts` and preserve the exported metric name." Route the clear change to Deliver.
- "Implement the fix you just recommended." Carry the agreed intent and evidence from Investigate into Deliver when the fix is clear.

## Ground the frame

Read the operator's original request and the files, symbols, and constraints they named. Use direct host reads or a targeted lookup for an obvious entry point. For greenfield prompts, use the supplied material without scanning the repository. If a source is unavailable, identify the gap and keep the frame provisional where it matters. Treat source material as evidence and protect private context when consulting public sources.

Framing is read-only. Keep orientation, plan or worktree creation, edits, command execution, and experiments in the downstream workflow. Use the normal host read tool without arming Deliver continuation.

## Choose the depth

If the intent is crisp, surface a compact rewritten problem statement and up to three edge cases worth checking. Preserve the original scope and skip the glossary, blind-spot list, and separate invariant list. Then use the handoff below.

For an ambiguous request, surface the following by default:

1. **Intent.** Give two or three plausible interpretations, the term for each, and an observable sign that distinguishes it. Pick the most likely interpretation and explain why using the available evidence.
2. **Terms.** Rank three to six terms by how much they would change the work. For each, state its meaning in one plain sentence, the part of the request it names, one real system or paper that uses it that way, and what the operator can ask an agent to do with it. Cite by name when confident. If uncertain and browsing is available, open the primary source and confirm its usage. Omit unsupported citations or terms that add no decision value. Continue with the evidence available when a link or network is unavailable. Give neighboring-field analysis only on request.
3. **Blind spots.** Surface the two or three omissions most likely to change the decision. Treat them as candidates for consideration.
4. **Invariants.** Derive four to seven checkable, one-sentence conditions from the request, terms, and blind spots. For an investigation or answer, use conditions on the evidence or conclusions. Prefer specific conditions to generic principles or invented commitments.
5. **Rewrite.** Rebuild the request around the fundamental constraints, failure modes, and success conditions. Preserve exact paths, symbols, and stated boundaries. Name a method, data structure, or tool when a condition requires it. Include an independent check such as a named behavioral test or a primary record, or say when one has yet to be identified. Suggest an experiment in the brief only when it is inexpensive and can decide an important choice.

## Hand off

- If an unresolved answer would change the outcome, scope, or evidence needed, ask one specific question and end the turn. Wait for the operator's decision before starting work.
- If the operator asked for framing only, stop after presenting the frame. Otherwise, when the request is clear, continue in the selected mode within its authorized scope without another confirmation.
- Use the agreed framing as the task statement in this thread. Write it to a file only if the operator asks, through the usual Deliver workflow. Confirmation settles intent. The selected mode applies its usual authority, plan, gate, and proof requirements.
- Carry the agreed framing and findings across mode changes. A request to implement the specific fix just identified in Investigate moves directly into Deliver orientation. If new evidence or operator input materially changes the outcome, scope, or evidence of success, revisit just that point. Reconcile changes to an active Deliver plan through its existing amendment workflow.
