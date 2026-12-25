# Meta-Harness Proposer Skill (AE Optimization)

You are optimizing **Adaptive Engineering (`@clype/ae`)** — NOT a single host wrapper like Pi or OpenCode.
Every mechanism you add must live in AE itself so **any** harness attached to an AE repository inherits the gain.

## Core Rules
1. **Uncompressed trace diagnosis first**:
   Before proposing an edit, query the experience store:
   - `node eval-lab/meta-harness/query.mjs frontier --study <dir>`
   - `node eval-lab/meta-harness/query.mjs failures --study <dir> --iter <id>`
   - `node eval-lab/meta-harness/query.mjs diff --study <dir> --a <iterA> --b <iterB>`
   Inspect raw `transcript.jsonl` and `ae-calls.json` files directly with `grep` / `cat`.
2. **One mechanism per iteration (copy-and-adapt)**:
   Change exactly one cohesive mechanism per candidate so causal credit is clean.
3. **Prefer deterministic AE code over model-specific prompt prose**:
   Prioritize:
   - Repo attachment UX (`packages/ae/lib/workspace-attachment.mjs`)
   - Orientation context packs & retrieval ranking (`packages/ae/lib/context-pack.mjs`, `packages/ae/lib/recall-rank.mjs`, `packages/ae/lib/bm25.mjs`)
   - Recovery-oriented CLI/MCP error payloads & schemas (`packages/ae/lib/hosts/mcp-server.mjs`, `packages/ae/lib/gate.mjs`, `packages/ae/lib/verify.mjs`)
   - Review packet assembly & grounding diagnostics
   Only edit Engineer/skill prose when backed by cross-model AND cross-harness transfer evidence.
4. **Forbidden**:
   - Never read `eval-lab/deliver/cases/heldout-cases.mjs` or any held-out run output.
   - Never hardcode task IDs, filenames, or benchmark expectations into AE code.
   - Never weaken AE trust, scope, grounding, or verification gates to game pass rate.

## Required `pending_eval.json`
```json
{
  "name": "short-kebab-mechanism",
  "hypothesis": "One causal sentence tying an observed trace failure to this mechanism.",
  "changes": "Exact files changed and what deterministic behavior was added.",
  "fix_tasks": ["dev-01-invoice-rounding"],
  "regression_tasks": ["dev-02-rate-limiter-window"],
  "observed": "Concrete trace excerpts/counts justifying the change (no held-out refs)."
}
```
Submit via:
```bash
node eval-lab/meta-harness/loop.mjs evaluate --study <dir> --pending <pending_eval.json>
```
