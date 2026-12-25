# EVO11 study protocol

The question is whether a user with the same Pi host, GitHub Copilot model and task budget gets more correct deliveries from AE. This is an estimate for a small public sample. A public task can be in model training data. New here means held out from earlier lab splits and development work.

## Allocation

Before calling a solver, order eligible SWE-bench Verified and WorkBuddy Code tasks by a fixed, stratified seed. Exclude both earlier splits. Run the external tests on clean code and the supplied reference. For SWE-bench require every target to fail on clean code and every preservation test to pass. On WorkBuddy require a positive, stable test count and an initially incomplete score. Require all tests to pass on the reference. Take the first 12 qualified tasks from each list. Use the frozen manifest to detect drift. Keep any extra qualification runs out of the solver sample. No task substitution after freeze.

Run these four policies once per task in counterbalanced order within each suite. Each policy occupies each position three times. Repeat bare Pi last on the first and seventh task of each suite to measure noise. Never select a patch based on grader output or use repeats to inflate sample size.

- **Bare** uses the original request and existing project instructions. This is the primary control. Both bare policies failed both development tasks and ordinary Pi cost less.
- **Check** adds one generic self-check instruction to the project context. It is a stronger-effort comparison. It does not guarantee an additional review actually occurred.
- **Previous** runs the pinned EVO10 archive with its original four direct MCP tools and deferred search.
- **Candidate** uses the focused starter and three other direct tools on Pi. Other operations remain available through the CLI. This measures the whole product and exposure configuration together. It cannot isolate one change.

## Execution

Use the same pinned Pi SDK, Copilot model alias, reasoning level, four product tools, checkout, dependencies and per-task ceilings. Disable automatic retries and compaction. Keep credentials, research, hidden tests and all controller feedback out of solver workspaces. Use a separate network-disabled VM per solver and per grader from one clean task snapshot. Grade only the submitted Git diff. Reset official SWE-bench test-patch paths before applying the benchmark tests. Use all named preservation tests. This is a local implementation of the external graders in Vercel Sandbox, not an official leaderboard submission.

Count input, output, cache creation and cache reads. Stop before a call if less than the previous turn plus 1,024 tokens remains. Provider usage arrives after a response. Charge any overshoot, block its tools and disallow the result. Allow an already produced patch when a turn or reserve stop remains under both ceilings. Exclude setup and grading from the solver clock. Log those separately. Count provider errors, missing usage, no change and elapsed-time overruns as unsuccessful. Pre-host infrastructure failures can be retried up to three setup attempts. Never rerun a solver after the host is provisioned. A grader interruption can be recovered by grading the identical saved patch under identical bindings. Disclose any such recovery.

## Decision

The primary outcome is an independently passing patch under budget. Use paired tasks as units. Report both discordant counts, a two-sided exact McNemar test and a conservative 95% paired difference interval. Subtract opposite endpoints of two 97.5% Clopper–Pearson intervals for the candidate-only and control-only probabilities. Secondary comparisons and suite breakdowns are descriptive.

Require all primary pairs to be observed, a gain of at least 10 percentage points, a positive interval lower bound, exact p at most 0.05, and no newly broken preservation tests. Require at least 95% of deliveries to satisfy the observed lifecycle and revalidate the same completion record on the final workspace. Require total gross tokens and median solver time each within 1.15 times bare. Report successful delivery with both valid workflow and external correctness separately. Neither an internal receipt nor a fractional grade can substitute for an independent pass.

For first observed review preparations, capture a patch in a disposable Git index. If the final patch differs, grade both independently. Report failure-to-pass and pass-to-failure transitions. A transition shows what changed after review and cannot by itself identify what caused the correction. Do not infer specialist participation, learning transfer, human supervision time or subscription charges from tool counts or token counts.
