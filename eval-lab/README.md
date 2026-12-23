# AE Eval Lab (Harness-Agnostic Deliver Suite + Meta-Harness Loop)

The [EVO11 study](studies/evo11/README.md) records 100 Pi attempts with an independently graded patch, a separate workflow check and a self-check control. It includes the frozen selection, results and offline analysis. The candidate missed the adoption criteria.

The [EVO10 report](reports/evo10.md) compares Pi with and without AE on coding and document tasks. It includes matched task outcomes, token use, solver time and the results of separate decision and memory tests.

## Matched prompts

Give all arms the original task text. Harvey also specifies the shared document and deliverable paths. AE guidance comes from workspace attachment. Do not append lifecycle instructions or supply evaluator answers. SWE-bench and WorkBuddy classify compilation fallbacks as type checks.

Start a fresh study for this protocol and preserve prior runs. The loop requires identical task prompts across arms and repeats. It compares recorded prompt digests in sorted target trial order and rejects missing baseline digests or changed prompts. Synthetic Harvey and WorkBuddy runs send no prompt and record null digests. Use matched live reruns for claims about quality, tokens, or latency.

Isolated evaluation and optimization lab for **Adaptive Engineering (`@clype/ae`)**.
Lives outside `packages/ae/` so `@clype/ae` stays deterministic and zero-LLM-dependency.

## Core Design
- **AE is the treatment, not the host.** Runs controlled A/B comparisons between:
  - `bare` (neutral harness, no AE)
  - `ae-cli` (`ae init-repo --attach cli` → `AGENTS.md` + external staged plugin)
  - `ae-mcp` (`ae init-repo --attach mcp` → `.mcp.json` + external staged plugin)
  - `ae-both` (`ae init-repo --attach both` → `AGENTS.md` + `.mcp.json` + external staged plugin)
- **Dual Scoring (Harvey LAB-AA v1.1 inspired)**:
  - `denseCriterionRate` — fraction of private checks passed (smooth optimization signal).
  - `gatedAllPassRate` — 100% private + public + scope clean + zero material grounding/hallucination flags + successful AE lifecycle calls in the recorded transcript.
- **2D Transfer Gate**: Changes promoted on `pi` + primary model must also transfer to a second model family and a second harness (`opencode`).
- **Meta-Harness Outer Loop**: Stores uncompressed `transcript.jsonl`, `ae-calls.json`, `git.diff`, and `score.json` per trial; always recomputes incumbent and challenger scores from raw metrics under current weights.

## Pi with GitHub Copilot

Use Pi's existing GitHub Copilot sign-in for both bare and AE runs. OpenCode is needed only for the separate cross-harness comparison. A sign-in failure before inference cannot measure task quality.

A root `.mcp.json` configures the workspace. [Pi reads its own MCP configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md). To measure structured calls, select `ae-pi-direct` in the WorkBuddy, SWE-bench, Harvey LAB or Terminal-Bench sandbox runner. This adds the same attachment as `ae-both`, then registers AE with direct exposure in that trial's disposable Pi profile. It leaves the host profile unchanged. The runner checks connectivity and saves the tool list in `pi-mcp.json`. Only observed tool results count toward the workflow score.

```bash
node eval-lab/benchmarks/workbuddy/run.mjs --split dev --arms bare,ae-pi-direct \
  --driver pi --provider github-copilot --model "$MODEL" --snapshot-id "$SNAPSHOT" \
  --repeats 2 --out eval-lab/runs/pi-direct
```

Use `ae-pi-selective` to expose `ae_orient`, `ae_plan_new`, `ae_review_prepare` and `ae_finish` directly. Pi makes the other tools available through search. This arm writes a new Pi configuration in the disposable sandbox and stops if one already exists. The trial records the requested overrides and the connected server's inventory. The transcript shows which tools the solver actually used.

Keep the arm label when comparing studies. The ordinary `ae-both` arm still measures workspace attachment alone. A connected server provides no evidence of invocation or native editor qualification.

## Audit paired Pi trials

`node eval-lab/analysis/paired.mjs <study-directory>` reads a frozen study and prints its comparison as JSON. Each job in `plan.json` identifies the benchmark, split, task, model, repeat and arm order. `pin.json` records the plan's SHA-256 and snapshot. Save the two-arm runner output under the job name. Use a separate directory ending in `-retry` for infrastructure replacements only.

The audit checks the live Pi user messages, provider, model, snapshot and token counts. It keeps the first attempts separate from recovered pairs. The raw score measures product success. The gated score follows the benchmark's rules. The strict count requires every recorded lifecycle step through completion. The receipt audit checks internal consistency, while hidden tests assess the product independently.

Cost per solve includes failed attempts and the recorded usage of replaced runs. If a connection drops after a prompt is sent and no usage is recovered, `perSolve` is null. The recorded amount is a lower bound. Pi cost estimates can differ from provider billing. Median time measures the agent run. The descriptive 95% bootstrap interval samples whole tasks with all their repeats and models together. A null interval means the sample cannot estimate variability.

## Cross-task memory

Run the same product prompt on bare Pi, AE with a fresh store, and AE with prior lessons. Every task starts in a new checkout. Only the recall arm carries the series' knowledge store and solution episodes. Plan state and trust stay local to the current task. The optional `ae-seed` arm gives the model a prepared lesson and is a separate diagnostic. It cannot demonstrate learning from a prior task.

```bash
node eval-lab/memory/run.mjs --split held-out --arms bare,ae-fresh,ae-recall \
  --driver pi --provider github-copilot --model "$MODEL" --isolation vercel-sandbox \
  --snapshot-id "$SNAPSHOT" --out eval-lab/runs/memory-study
```

Compare recurrence only when both attempts passed the public and non-trap checks. Inspect recorded retrieval and publication before attributing any improvement to memory.

## Quick Commands

### 1. Run Unit Tests & Offline Dry-Run
```bash
export TMPDIR="$(cd "$TMPDIR" && pwd -P)/"
node --test eval-lab/test/*.test.mjs
node eval-lab/deliver/run.mjs --dry-run --split all --arms bare,ae-cli,ae-mcp,ae-both --isolation local --out /tmp/ae-deliver-dryrun
```

### 2. Build Isolated Docker Image
```bash
node -e "import('./eval-lab/docker/run-container.mjs').then(m => console.log(m.ensureEvalImage({ repoRoot: process.cwd() })))"
```

### 2b. Vercel Sandbox (Cloud MicroVM — No Docker Desktop Required)
Install the optional lab SDK (strictly inside `eval-lab/node_modules`, never inside `packages/ae`):
```bash
npm --prefix eval-lab install
vercel link && vercel env pull eval-lab/.env.local   # auto-loaded (VERCEL_OIDC_TOKEN)
```
Pre-warm a cached snapshot containing `@clype/ae` + Pi (reused automatically while tarball/package match):
```bash
node -e "import('./eval-lab/sandbox/vercel-sandbox.mjs').then(m => console.log(m.ensureVercelSnapshot({ repoRoot: process.cwd() })))"
```
Then run any Deliver suite command below with `--isolation vercel-sandbox` (plus optional `--strict-network`, `--snapshot-id <id>`, `--build-snapshot`, or `--no-broker-credentials`).
- **OpenRouter (zero-credential in sandbox by default):** `OPENROUTER_API_KEY` stays outside the microVM — Vercel's firewall injects `Authorization: Bearer <key>` on outbound requests to `openrouter.ai`, while the sandbox only sees `OPENROUTER_API_KEY=brokered-by-vercel-firewall`.
- **GitHub Copilot subscription:** uploads an ephemeral per-trial copy of `~/.pi/agent/auth.json` (`chmod 600`, destroyed on `sandbox.stop()`) or passes `COPILOT_GITHUB_TOKEN` strictly via `runCommand({ env })` (never in command arguments).
- **Docker Copilot token refresh:** `--isolation docker` mounts a disposable per-trial writable copy of `~/.pi/agent/auth.json` (mode `0600`, deleted on container exit) so short-lived tokens refresh without touching your host file.
- Sandboxes are always stopped in `finally`, and `eval-lab/.env.local` / `.vercel/` are gitignored.

### 3. Run Live Baseline (GitHub Copilot Subscription — Primary)
Mount your existing Pi OAuth auth (`~/.pi/agent/auth.json`, created via `pi` `/login` with GitHub Copilot) or export `COPILOT_GITHUB_TOKEN`:
```bash
node eval-lab/deliver/run.mjs \
  --split dev \
  --arms bare,ae-cli,ae-mcp,ae-both \
  --driver pi \
  --provider github-copilot \
  --model <exact-model-id> \
  --repeats 3 \
  --isolation docker \
  --out eval-lab/runs/baseline-copilot
```

### 4. Run Cross-Model Check (OpenRouter API Key — Secondary)
```bash
export OPENROUTER_API_KEY="sk-or-..."
node eval-lab/deliver/run.mjs \
  --split dev \
  --arms bare,ae-both \
  --driver pi \
  --provider openrouter \
  --model <provider/model-id> \
  --repeats 3 \
  --isolation docker \
  --out eval-lab/runs/baseline-openrouter
```

### 5. Run Cross-Harness Transfer Check (OpenCode)
```bash
node eval-lab/deliver/run.mjs \
  --split held-out \
  --arms bare,ae-both \
  --driver opencode \
  --provider openrouter \
  --model <provider/model-id> \
  --repeats 3 \
  --isolation local \
  --out eval-lab/runs/transfer-opencode
```

### 6. Meta-Harness Optimization Loop

The external benchmark scorers require successful orientation, plan creation, the implement gate, review assembly and verification in order. A successful combined command can satisfy multiple steps. Deliver requires orientation, planning, gating, verification and compounding. The scorer measures recorded command outcomes. It cannot authenticate independent reviewer work. Missing results, dry-run commands and failed calls do not earn credit.

`evaluate` inherits the settings saved by `init`. Start a fresh study when you change the target arm, model, driver, split, repeat count or runtime configuration. Keep setup and provider failures visible. The loop checks trial IDs, prompts, sample counts and usage. Mock, dry-run and local Deliver fixture results serve as diagnostics only.

A candidate can advance on matched live external tasks if dense quality, grounding, governance, raw and gated completion and applicable regression-test rates all hold or improve. At least one solution must pass externally. Mean tokens may grow by at most 15%. Within that limit the candidate must improve raw or gated completion by at least `--min-delta` (default 0.01 absolute) or reduce mean tokens by at least 15%. These thresholds guide development. They do not establish statistical significance. The blended score and Pareto frontier remain exploratory.

```bash
node eval-lab/meta-harness/loop.mjs init --study eval-lab/runs/opt-study --suite swebench --arms bare,ae-both --driver pi --provider github-copilot --model <model>
node eval-lab/meta-harness/query.mjs failures --study eval-lab/runs/opt-study --iter iter-000-baseline
# Proposer reads eval-lab/meta-harness/PROPOSER_SKILL.md, makes 1 change, writes pending_eval.json
node eval-lab/meta-harness/loop.mjs evaluate --study eval-lab/runs/opt-study --pending /path/to/pending_eval.json
```
