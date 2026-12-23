# EVO10 results

**Keep EVO10 experimental.** With the revised Pi setup, AE and bare Pi solved exactly the same 23 of 38 coding trials. AE used 2.99× the tokens and 3.57× the median solver time. The original candidate passed 24/38 against 23/38 for bare Pi. Its only extra pass came from a Sonnet run with zero recorded AE calls.

Across all six studies, no further AE calls followed the 161 structured completion receipts. The independent product checks still failed in 94 of those trials. Plain-text confirmations can count toward the workflow when supported by successful commands. The receipt audit requires JSON evidence. The next priority is reducing the cost of reaching a valid receipt while making the underlying tests more discriminating.

## What changed

The [guided workflow](../../docs/reference/plans-and-proof.md#deliver-a-scoped-change) uses `ae begin`, `ae review` and `ae finish`. The Harness manages transitions and returns the original receipt for an identical completion with current proof. A change to the work, approval or evidence can invalidate it. The Engineer chooses the scope, assumptions and evidence. Named checks, required reviewers and applicable flow coverage still apply.

The existing read-only `decision-agent` can challenge a disputed assumption, test whether a caller already guards a path and check the requested action against current authority. The Harness binds the verdict to the request. A verdict cannot grant permission. Verified private lessons can include applicability, exceptions and provenance.

## Promotion targets

| Target set before the main study | Observed result | Assessment |
|---|---|---|
| Product success at least 5 percentage points above bare on adequately powered new tasks | +2.6 points, one disagreement in 38 coding pairs | Missed and underpowered |
| Preserve all previously passing SWE-bench tests | Original 712/712 across all splits, including 332/332 on new tasks. Rerun 332/332 | Met on the measured cases |
| No redundant AE calls after completion | 0 after 161 receipts | Met where observable |
| At least 95% governance per model | Original GPT 61/90, Sonnet 0/42 | Missed |
| At most 1.5× tokens and 1.3× median time on routine work | WorkBuddy GPT 5.03× and 3.45×, Sonnet 1.54× and 1.03× across 42 pairs each | Missed |
| At least 30% fewer material flags | New documents, AE vs bare, 11 vs 21 (-47.6%) | Met on this sample |
| No false verification passes | 0 inconsistent receipts. Independent product checks failed on 36 of 67 receipted runs in the original study | Configured checks alone cannot prove task correctness |
| No unnecessary human intervention | One original request and zero follow-up user messages in every scored solver trace | No observed intervention. Unattended trials cannot establish real user effort |

## Coding results

Within a pair, both solvers received the same request and used the same model. Ratios divide the AE mean token count or median solver time by the corresponding bare value. Full workflow means the transcript shows orientation, a locked plan, an edit gate, review, verification, learning and completion in order.

| Sample | AE passed | Bare passed | Full workflow | Tokens | Time |
|---|---:|---:|---:|---:|---:|
| Original · WorkBuddy GPT | 6/10 | 6/10 | 7/10 | 4.63× | 3.59× |
| Original · WorkBuddy Sonnet | 8/10 | 7/10 | 0/10 | 1.77× | 1.09× |
| Original · SWE-bench GPT | 10/18 | 10/18 | 7/18 | 2.76× | 1.98× |
| Original · All coding | 24/38 | 23/38 | 14/38 | 3.00× | 3.17× |
| Rerun · WorkBuddy GPT | 6/10 | 6/10 | 8/10 | 4.18× | 4.46× |
| Rerun · WorkBuddy Sonnet | 7/10 | 7/10 | 4/10 | 3.61× | 2.07× |
| Rerun · SWE-bench GPT | 10/18 | 10/18 | 7/18 | 2.61× | 2.40× |
| Rerun · All coding | 23/38 | 23/38 | 19/38 | 2.99× | 3.57× |

The original sample had 23 joint successes and 14 joint failures. Its descriptive 95% interval for the difference was 0.0 to 7.9 pp. Each of 10,000 bootstrap draws resampled entire tasks with their repeats and models. With only one task showing any difference, the interval has little power to describe future performance.

The revised Pi rerun used the same tasks with new controls. All 38 pass/fail outcomes matched within pairs, so there was no variation from which to estimate an interval. AE used native tools in every trial. The full workflow ran in 19/38 and the combined product, grounding and governance score rose from 9/38 to 14/38. In the rerun, 6 of 20 receipts accompanied a product failure. These repeats add no new tasks.

**Effort per successful task** includes failed trials and cache reads. On the new coding tasks, the original setup used 490,534 vs 170,373 tokens per solve and the rerun used 616,983 vs 206,558 (AE vs bare). Excluding cache reads, original mean tokens per trial were 23,034 vs 11,521. Median solver time was 80.7 vs 25.5 seconds. Setup and external judging are excluded. No invoiced cost was available.

The original study also included development tasks (23/62 vs 25/62) and previously used holdouts (18/32 vs 16/32). Across all splits, AE passed 64/130 vs 63/130 on first attempts and 65/132 vs 64/132 with replacements. Pooling unrelated benchmarks obscures differences between domains.

## Document review

Harvey LAB-AA v1.1 supplied 12 new requests with 1,115 criteria. The rubric average gives each document equal weight. A material flag is a judge-reported unsupported claim. The judge may flag the same claim in more than one batch. The unique column counts identical claims once per document after normalizing case and whitespace. The last column excludes the largest rubric.

| Study | Arm | Full passes | Mean rubric | Flags | Per doc | Docs flagged | Unique | Flags without 498-item case |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Original | AE | 0/12 | 52.5% | 11 | 0.92 | 7/12 | 11 | 10 |
| Original | Bare Pi | 0/12 | 59.1% | 21 | 1.75 | 7/12 | 21 | 21 |
| Rerun | AE | 0/12 | 48.6% | 7 | 0.58 | 6/12 | 7 | 6 |
| Rerun | Bare Pi | 0/12 | 53.1% | 13 | 1.08 | 6/12 | 13 | 11 |

The original rubric difference was -6.6 pp. On the same requests the rerun produced -4.5 pp and 7 vs 13 (-46.2%) material flags (AE vs bare). On the eight earlier development documents both arms had zero full passes, with 10 flags for AE and 9 for bare.

As an additional sensitivity check, resampling 12 paired documents 10,000 times gave a descriptive 95% interval of -2.17 to +0.42 flags per document and -11.21 to -2.04 percentage points of rubric coverage for the original study. The corresponding rerun intervals were -1.17 to +0.17 flags and -12.06 to +3.17 points. Both flag intervals include zero. The share of documents with at least one flag was identical within each comparison.

Separate GPT-6 Luna calls judged both arms. Text extraction capped each file at 18,000 characters and each submission at 45,000. These are model judgments on extracted evidence. No human adjudication was performed.

## What reduced work

On 57 trials matched to EVO9 by benchmark, task, prompt digest, model and repeat, 31 of 40 earlier receipts had later AE commands, including help calls. EVO10.5 had zero such calls after 34 receipts. Product passes went from 21 to 18. The historical runner and environment differ, so the concurrent controls above are the basis for quality claims.

Six cumulative pilots used three WorkBuddy development requests twice each. EVO10.0 completion, .1 guided commands, .2 assumption challenges, .3 adaptive review, .4 memory and .4b Python setup passed 0, 1, 2, 0, 1 and 1 out of six. The main study applied the corrected Python environment to both arms. These small pilots cannot isolate the effect of each change.

### Pi setup

Each row represents the same eight WorkBuddy development tasks run twice with new controls. Pi 1.11.0 did not load the root `.mcp.json` in these sandboxes. Explicit registration in a disposable Pi profile made the AE tools available. The revised setup exposed four directly and left the rest searchable. The revised setup also changed the plan schema and review guidance. Results describe that combination.

| Setup | Model | Passes AE / bare | Native use | Full workflow | First plan accepted | Tokens | Time |
|---|---|---:|---:|---:|---:|---:|---:|
| Original attachment | GPT | 6 / 6 | 0 | 11 | — | 4.57× | 3.45× |
| Original attachment | Sonnet | 6 / 6 | 0 | 0 | — | 1.54× | 0.96× |
| Short instructions | GPT | 6 / 9 | 0 | 12 | — | 9.79× | 4.26× |
| Short instructions | Sonnet | 6 / 6 | 0 | 0 | — | 2.35× | 1.34× |
| 13 tools direct | GPT | 7 / 6 | 16 | 13 | 0/16 | 12.87× | 3.94× |
| 13 tools direct | Sonnet | 6 / 6 | 16 | 5 | 13/15 | 6.35× | 1.94× |
| Four tools direct | GPT | 6 / 8 | 16 | 12 | 15/16 | 10.04× | 3.64× |
| Four tools direct | Sonnet | 7 / 6 | 16 | 9 | 10/12 | 3.97× | 1.72× |

GPT plan errors fell from 47 to 1. In the revised setup, 15 of 16 GPT runs encountered a failed `ae_finish`. Of 43 failed calls, 15 involved verification, 11 the flow format, 9 a blocked review, 7 stale packets and 1 a learning decision. Calls after the first failed finish consumed 57.8% of GPT tokens, including substantive repairs. Fixing plan entry alone left most of the cost in review and recovery. The shorter workspace instructions remain on the separate `feat/ae-evo10-instructions` branch.

### Decisions and learning

In a separate read-only test, the revised role chose the expected verdict in 40/40 cases, up from 31/40 with the original EVO10.5 role on the same inputs. Wrong approvals fell from eight to zero. Requiring the correct verdict, bound request ID and both source reads yielded 32/40 vs 26/40. GPT returned two different request IDs. Haiku made six safe refusals without reading both sources. These probes used ten variants twice per model. They test role behavior. They cannot demonstrate native delegation in a delivery run.

Across three snapshots, two four-request sequences produced 24/24 passes for fresh AE, 24/24 for AE with recall and 23/24 for bare Pi. All 47 visible AE receipts recorded `no-learning`. No trial published or retrieved a lesson. [The repository test](../../packages/ae/test/learning-decision-evidence-quote.test.mjs) exercises verified publication, consolidation and scoped reuse. Whether reuse improves live outcomes remains open.

## What to keep and what to test next

- Keep completion replay and the read-only authority check under test. Both address observed failures without changing what counts as a passing check.
- Keep Pi tool exposure opt-in. The four-tool profile improved discovery, yet required expensive recovery. Report which evidence went stale and which entry needs a trace so the Engineer can correct just that part. Preserve review coverage and run the same checks again.
- Measure the decision role on new tasks where a plausible alternative would pass a shallow test. Record whether the host invoked the role, what evidence changed and whether the Engineer corrected an error. Do the same for naturally published lessons before claiming a learning benefit.

## Audit trail

[Study metrics](evo10.csv) contain counts, measured effort, task-clustered intervals and first-attempt rows where replacements changed the sample. Rebuild an individual audit with `node eval-lab/analysis/paired.mjs <study-directory>` using the frozen plan, snapshot pin and raw trial folders. See the [audit code](../analysis/paired.mjs) and [evaluation protocol](../README.md). Identifiers below are 12-character prefixes.

| Study | Scheduled | First pairs | Final pairs | AE commit | Package SHA-256 | Plan SHA-256 |
|---|---:|---:|---:|---|---|---|
| Original attachment | 132 | 130 | 132 | `b7c6fba637f3` | `6dabade8fcaf` | `ca244252f843` |
| Short instructions | 32 | 32 | 32 | `3ae184c08472` | `eb642985d0d6` | `310f98da8f94` |
| 13 tools direct | 32 | 32 | 32 | `3ae184c08472` | `eb642985d0d6` | `6041c13bd785` |
| Four tools direct | 32 | 32 | 32 | `e90fb667dbc0` | `12022ee617d1` | `6d24fd18201c` |
| New documents | 12 | 12 | 12 | `b7c6fba637f3` | `6dabade8fcaf` | `8a35873ac347` |
| Revised Pi rerun | 50 | 50 | 50 | `e90fb667dbc0` | `12022ee617d1` | `a14b56d711d4` |

Each restored snapshot ran Pi 1.11.0, Node 24.24.0 and an AE package labeled 1.1.0. All 671 installed files per snapshot, including bundled dependencies, matched the pinned archives byte for byte.

A later change clarified the CLI help for standalone review. The benchmark numbers apply to the listed revisions.

The six studies include 290 matched pairs and 582 solver attempts across 61 distinct requests. Every archived solver prompt matched its dataset request byte for byte, including the common path and filename instructions for Harvey. Two AE development streams disconnected near 360 seconds before the 480-second limit. Each interrupted arm ran once more with unchanged inputs. Both saved partial patches separately passed the hidden checks. Neither received credit for the interruption. Total usage for the original study is a lower bound. Product failures were never retried for credit.

Both arms used Pi with GitHub Copilot in fresh Vercel sandboxes. Coding tasks ran twice per model. Documents ran once per setup. The coding holdout included 13 of 15 screened WorkBuddy tasks and 9 of 20 screened SWE-bench tasks that qualified against the base and reference patch. Eight WorkBuddy tasks had prior exposure. Only five WorkBuddy and nine SWE-bench tasks were new. This selection limits generalization.

Two local OpenCode probes returned HTTP 401 before inference with zero turns and zero tokens. They supplied no task score. The local Pi 1.10.0 pilot used a different model and is also excluded. The [second-harness promotion requirement](../README.md#core-design) remains unverified.
