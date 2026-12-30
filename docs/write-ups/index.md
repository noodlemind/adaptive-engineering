# Essays & Deep Dives

These essays explain the reasoning behind Adaptive Engineering: why it is built the way it is, how the parts fit together, and where the approach stops. Read them for the argument. For setup, start with [Getting started](../getting-started.md); for exact contracts, use the [reference pages](../adaptive-engineering.md#reference).

## Harness design

### A Deterministic Harness for Agentic SDLC

Longer prompts do not make a coding agent reliable across sessions, because the model that writes a change cannot also be the authority that gates and verifies it. This essay separates the two: the Engineer decides, and the deterministic `ae` harness checks the work and keeps the record.

It covers:

- the four failure modes that surface with any coding model;
- how the delivery loop locks intent, gates edits and binds proof to the final bytes;
- the seven-layer Verification Ladder, including formal checks with TLA+/TLC and SMT solvers through `ae formal`;
- how capability and memory grow from verified evidence;
- where AE sits next to agent hosts and spec kits, and what it does not claim.

[Read A Deterministic Harness for Agentic SDLC](deterministic-harness-for-agentic-sdlc.md)
