# Write-ups

Architectural deep-dives and engineering notes on Adaptive Engineering, agent harness design, formal verification, and deterministic SDLC gates.

## Essays

- **[Adaptive Engineering: A Deterministic Harness for Agentic SDLC](deterministic-harness-for-agentic-sdlc.md)** — Why prompt-only guardrails hit a ceiling across multi-session coding agents, how AE separates the host Engineer from the deterministic `ae` CLI kernel, the 7-layer Verification Ladder with Layer-4 formal V&V (`ae formal`, TLA+/TLC, and SMT), earned capability lifecycles, and where AE sits alongside agent runtimes and spec kits.

## Adding a write-up

1. Add a Markdown file under `docs/write-ups/<slug>.md` and link it from this index.
2. Register both the source path and permalink in [scripts/build-docs.mjs](../../scripts/build-docs.mjs).
3. Add the source path to `on.pull_request.paths` and `on.push.paths` in [.github/workflows/docs.yml](../../.github/workflows/docs.yml).
