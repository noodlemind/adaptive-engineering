# EVO11 • More passing patches in this sample, incomplete delivery

**Keep the standard Pi workflow for ordinary fixes.** In this run, one generic self-check came within one solution of EVO11 at 57% of its token use. EVO11 passed three of the eight [predeclared conditions](protocol.md#decision). It did not qualify as the default.

## Results on 23 December 2026

All 100 attempts used Pi 1.11.0 and GitHub Copilot `gpt-6-luna` at low reasoning effort. Each policy faced the same 24 product requests with ceilings of 300,000 gross tokens, 32 turns and 300 seconds per request. Four further bare runs were reserved for calibration. All attempts returned usage. There were no setup retries, provider errors, replays, missing grades or budget stops. The study consumed 4,162,733 tokens including cache reads and calibration.

| Policy | SWE-bench Verified | WorkBuddy Code | Solved | Correct with valid AE workflow | Gross tokens | Excl. cache reads | Tokens per solve | Median solver time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Bare Pi | 6/12 | 5/12 | 11/24 | — | 714,270 | 118,461 | 64,934 | 20.5 s |
| Pi with self-check | 8/12 | 5/12 | 13/24 | — | 713,157 | 111,012 | 54,858 | 17.9 s |
| EVO10 | 6/12 | 6/12 | 12/24 | 0/24 | 1,405,131 | 134,365 | 117,094 | 27.6 s |
| EVO11 | 7/12 | 7/12 | 14/24 | 4/24 | 1,254,459 | 140,938 | 89,604 | 29.7 s |

A solve requires a nonempty patch and a complete external pass within budget. Cost per solve includes failures. Median time includes tool and model calls and excludes setup and grading.

Only six EVO11 solutions finished within 50,000 tokens, compared with 10 for bare Pi, 12 for the self-check and five for EVO10. This is a retrospective count. An agent told to operate on a smaller budget could behave differently. No attempt exhausted the study allowance.

- **Primary comparison.** Both bare Pi and EVO11 solved 10 tasks. Only EVO11 solved four. Only bare Pi solved one. Neither solved nine. The 12.5 percentage point gain clears the 10 point target, but the conservative paired 95% interval spans −20.0 to +40.2 points. The exact two-sided McNemar p-value is 0.375. The four bare repeats kept their original verdicts. Four repeats cannot establish stability.
- **Cost.** EVO11 used 1.76× the tokens of bare Pi, 1.19× excluding cache reads, 1.38× per correct solution and 1.45× the median time. Median first request size fell from 3,734 tokens in EVO10 to 2,187 in EVO11. Bare Pi started at 1,279. EVO11 used 255 turns versus 187 for bare Pi. Both the number and size of turns matter.
- **What improved over EVO10.** EVO11 used 10.7% fewer gross tokens and delivered two more passing patches. It also used 4.9% more tokens excluding cache reads and took 7.7% longer at the median. The paired difference was three wins and one loss. This is a descriptive comparison. Earlier reports used a different mix of tasks and models.
- **Workflow.** Of 24 EVO11 attempts, 23 recorded a passing gate, 14 prepared a review and six tried to finish. Of the 20 attempts with a successful `edit` or `write` call, 18 passed the gate before the first such call. SymPy #23534 passed it after the edits. SymPy #23824 never passed it. Four attempts had a valid lifecycle and a receipt that still matched the final checkout. All four passed the external tests. Ten other correct patches lacked a complete workflow. The 95% requirement needed at least 23 valid workflows.
- **Review and learning.** Of 14 first review checkpoints, only one patch changed afterward. It passed both before and after. We observed no external failure turned into a pass after review. All four valid completions explicitly chose no learning. These trials supply no evidence that review repaired a defect or that a later Engineer reused a lesson.
- **Environment.** The sandbox lacked ripgrep. The published `missingSearch` field counts tool errors that contain `rg: command not found`. A pipeline or a later successful command can hide that error from the tool status. The table counts attempts with at least one match under each definition. We retained every attempt and left the scores unchanged.

| Evidence of missing ripgrep | Bare | Self-check | EVO10 | EVO11 | Calibration |
|---|---:|---:|---:|---:|---:|
| Tool reported an error | 18 | 12 | 11 | 12 | 1 |
| Message in any shell result | 21 | 19 | 14 | 16 | 2 |

## What the grades caught

| Task | Evidence |
|---|---|
| WorkBuddy option resolution | The product request was to write tests. Both AE versions' tests caught a mutation where an explicit false flag was treated as missing. Both Pi controls missed it. |
| SymPy #24661 | EVO11 produced no patch for unevaluated comparisons. All three controls passed. |
| Django #13590 | EVO11 and bare Pi fixed the requested named tuple behavior but broke the same five existing tests. Both failed. Zero *additional* preservation losses against bare Pi does not mean zero regressions. |
| WorkBuddy window aggregates | All four patches passed the external verifier. EVO11 submitted an empty review decision, and AE correctly refused to certify completion. |

## Next experiment

Keep the approval boundary. Record unresolved work in the host and ask for judgment only on an actual gap. A reminder earns no success by itself. Compare the patch before and after intervention in an isolated grader, count every extra turn and keep the low-cost self-check control. Test retrieval separately on later work with and without verified lessons. Measure active human correction time directly.

## What changed

The candidate adds a focused `ae_begin` tool that uses the existing short-plan gate. It returns planned test paths and pending task IDs tied to the current revision. Review preparation calls out missing related tests. Verification separates a blocked check from a product assertion failure. The delivery instructions and review data repeat less context. The general planner remains available. No task is marked done automatically.

The solver received the original task text. The Pi host used the existing GitHub Copilot login on the workstation. Each attempt had a fresh session with the same four product tools. The tools ran in a Vercel sandbox. Grading ran in a separate sandbox that applied only the submitted patch. Both used the same clean project snapshot with outbound network access disabled. The solver never got a hidden test, grader result or controller-written clarification. Copilot supplied a model alias. The underlying weights could not be pinned. Tokens measure model usage, not a subscription bill.

EVO10 had four direct MCP tools including `ae_plan_new`, with deferred discovery for other tools. EVO11 replaced that tool with `ae_begin` and kept the remaining operations accessible via the CLI. Both used the combined attachment. This comparison estimates the entire configuration change. It cannot isolate the effect of one tool. The self-check arm adds a generic reminder in project context. It does not show that a second review actually happened.

## Selection and evidence

We used 14 earlier development attempts on two previously exposed tasks to choose the candidate. Those attempts are excluded here. The [protocol](protocol.md) and [frozen input manifest](protocol.json) predate the first study call. Neither local regression tests nor internal AE claims can earn a solve.

- The [qualification ledger](qualification.json) covers all 36 rank-ordered checks. Of 22 SWE-bench Verified and 14 WorkBuddy Code candidates, 14 and 12 respectively qualified. The first 12 from each suite entered the study. Ten failed qualification. Two extra qualified tasks never reached a solver.
- The original SWE projects failed all 14 targets and passed all 339 named preservation tests. The WorkBuddy projects initially passed 19 of 155 checks. The supplied reference patches passed everything. These are local runs of the external test suites. Public tasks could have been seen during model training.
- The [observations](observations.jsonl) contain per-attempt outcomes, costs, binding hashes and workflow stops. The [summary](summary.json) reports paired outcomes, calibration, uncertainty and the decision. The raw prompts, patches, grader data, transcripts and user account material are excluded from the repository.
- This study does not measure specialist independence, decision-agent accuracy, learning transfer, human time or another model family. A validated receipt is a check of the declared process. It cannot establish that the checks cover the product.

## Reproduce the analysis

From the repo root, use Node 26 and the two locked lab installs. Reading the published observations consumes no model calls.

```sh
study=eval-lab/studies/evo11
npm ci --prefix eval-lab
npm ci --prefix "$study"
npm test --prefix "$study"
node "$study/results.mjs"
```

With the original private run directory and dataset cache, use `node "$study/results.mjs" "$run" "$empty_output"` to reconcile the raw evidence. The script checks the local inputs against the frozen manifest and refuses to overwrite result files. Use `node "$study/results.mjs" "$empty_output"` to recompute the statistics from that export. The public files reproduce the analysis. Regrading requires the private source material.

The frozen package was built in a private checkout with a 077 file creation mask. A fresh archive of the same source unpacked under that mask reproduced the package byte for byte. The executable mode of `bin/ae.mjs` affects the tarball digest.

For a new paid replication, provision a matching Vercel environment, the datasets used in [tasks.mjs](tasks.mjs), a clean candidate checkout and a Pi GitHub Copilot session. The EVO10 pin supplies the original snapshot ID, commit and archive digest. Run [qualify.mjs](qualify.mjs) with a fresh directory and snapshot ID, then [freeze.mjs](freeze.mjs) with that directory, the pin and the EVO10 archive. Save the resulting manifest before using [run.mjs](run.mjs) with the directory and printed SHA-256. Use the new manifest for its analysis. These tasks are now exposed. A new development cycle needs a fresh, disjoint confirmation sample.
