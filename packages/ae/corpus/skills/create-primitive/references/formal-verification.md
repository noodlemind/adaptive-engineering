# Create and maintain repo-local formal verification

Use this creator branch for an accepted critical property whose failure is costly and whose ordering or input space ordinary tests do not cover. The Engineer chooses the property, abstraction, and verifier. Harness continues to run registered checks and bind evidence through its existing contract. AE ships no bundled state-model checker and never downloads one.

## Choose the target

Start from accepted intent and actual source. If the user named an area or a bug, start there. Otherwise rank candidates by the harm a break causes and how rarely tests reach the breaking case: workflow gates, retries, recovery, concurrency, parsers, and state machines.

Reuse the selected product verification directory. Put each specialized verify skill, property test, or verifier wrapper beneath a property subdirectory. These are repo-local supporting skills read explicitly by the Engineer; native editor discovery remains unverified. The existing implement gate applies before creating these files.

## Let the question choose the method

- **Code-level invariants** (memory safety, arithmetic, state transitions, round-trip properties): prefer a verifier, model checker, or property-based test that runs on the real shipped code. A small handwritten copy of a function is not an implementation proof.
- **Boundary and concurrency properties**: test the real code with generated inputs or deterministic schedule interleavings and state explicitly that this is property-based or adversarial testing.

## Generate and prove a specialized verify skill

Write frontmatter naming the guarded area, activation conditions, and exclusions. Include the property and user harm in one plain sentence each, accepted intent sources, covered state writers, the filled-in command, assumptions, and limits. Leave no placeholders. Register the command as a named check through trusted check configuration before running `ae verify`.

Before delivery:
1. Run the check on current code. A skill that has not run remains a draft.
2. Confirm a deliberate invariant violation on a disposable copy is detected by the real check.
3. Preserve check receipts and confirm unmodified code passes cleanly.
