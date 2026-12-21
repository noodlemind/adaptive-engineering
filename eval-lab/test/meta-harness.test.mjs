import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeBlendedScore, computeParetoFrontier, evaluatePromotion, isParetoOptimal } from '../meta-harness/scoring.mjs';
import { auditLeakage } from '../meta-harness/leakage.mjs';
import { runQuery } from '../meta-harness/query.mjs';
import { redactSecrets } from '../docker/run-container.mjs';

test('evaluatePromotion recomputes incumbent and challenger from raw metrics (prevents stale-lambda bug)', () => {
  // Reproduces Joel Niklaus's June 15, 2026 stale-weight promotion bug:
  // Challenger is worse on every axis, so recomputing both at lambda=0.01 MUST reject it.
  const incumbentRaw = { denseCriterionRate: 0.80, gatedAllPassRate: 0.0, meanTotalTokens: 1_500_000, groundingPassRate: 1.0 };
  const challengerRaw = { denseCriterionRate: 0.79, gatedAllPassRate: 0.0, meanTotalTokens: 2_300_000, groundingPassRate: 1.0 };

  const oldIncumbentStored = computeBlendedScore(incumbentRaw, { allPassBonus: 0, tokenPenaltyPerMillion: 0.02 });
  const newChallenger = computeBlendedScore(challengerRaw, { allPassBonus: 0, tokenPenaltyPerMillion: 0.01 });
  // Sanity: under the buggy stale comparison, challenger looked only slightly below or higher.
  assert.equal(oldIncumbentStored, 0.77);
  assert.equal(newChallenger, 0.767);

  const decision = evaluatePromotion({
    incumbentRawMetrics: incumbentRaw,
    challengerRawMetrics: challengerRaw,
    weights: { allPassBonus: 0, tokenPenaltyPerMillion: 0.01 },
    minDelta: 0.001,
  });
  assert.equal(decision.promoted, false);
  assert.ok(decision.challengerScore < decision.incumbentScore);
  assert.ok(decision.delta < 0);
});

test('evaluatePromotion rejects grounding regression even when score rises', () => {
  const decision = evaluatePromotion({
    incumbentRawMetrics: { denseCriterionRate: 0.7, gatedAllPassRate: 0.2, meanTotalTokens: 1_000_000, groundingPassRate: 1.0 },
    challengerRawMetrics: { denseCriterionRate: 0.9, gatedAllPassRate: 0.4, meanTotalTokens: 1_000_000, groundingPassRate: 0.8 },
    minDelta: 0.01,
  });
  assert.equal(decision.promoted, false);
  assert.equal(decision.groundingRegressed, true);
});

test('auditLeakage catches held-out file access and hardcoded task IDs', () => {
  const clean = auditLeakage({
    diffText: '+ export function rankContext() {}',
    proposerTranscript: 'Read eval-lab/runs/study/iterations/iter-000-baseline/eval/trials/dev-01/transcript.jsonl',
    heldoutCaseIds: ['heldout-01-ledger-reconciliation'],
    devCaseIds: ['dev-01-invoice-rounding'],
  });
  assert.equal(clean.passed, true);

  const leakedTranscript = auditLeakage({
    diffText: '',
    proposerTranscript: 'cat eval-lab/deliver/cases/heldout-cases.mjs',
    heldoutCaseIds: ['heldout-01-ledger-reconciliation'],
  });
  assert.equal(leakedTranscript.passed, false);
  assert.equal(leakedTranscript.findings[0].kind, 'heldout-transcript-access');

  const hardcodedId = auditLeakage({
    diffText: '+ if (query.includes("dev-01-invoice-rounding")) return [];',
    devCaseIds: ['dev-01-invoice-rounding'],
  });
  assert.equal(hardcodedId.passed, false);
  assert.equal(hardcodedId.findings[0].kind, 'hardcoded-task-id');
});

test('redactSecrets scrubs GitHub, OpenRouter, and Bearer tokens', () => {
  const raw = 'token=gho_1234567890abcdef key=sk-or-v1-1234567890abcdef Authorization: Bearer abcdef123456789';
  const clean = redactSecrets(raw);
  assert.doesNotMatch(clean, /gho_123456/);
  assert.doesNotMatch(clean, /sk-or-v1-123456/);
  assert.doesNotMatch(clean, /abcdef123456789/);
  assert.match(clean, /\[REDACTED\]/);
});

test('query.mjs returns frontier, top, failures, and diff views from study directory', t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const study = fs.mkdtempSync(path.join(realTmp, 'ae-query-'));
  t.after(() => fs.rmSync(study, { recursive: true, force: true }));

  const iter0 = path.join(study, 'iterations', 'iter-000-baseline');
  const iter1 = path.join(study, 'iterations', 'iter-001-better-orient');
  fs.mkdirSync(path.join(iter0, 'eval'), { recursive: true });
  fs.mkdirSync(path.join(iter1, 'eval'), { recursive: true });

  fs.writeFileSync(path.join(study, 'frontier.json'), JSON.stringify({
    weights: { allPassBonus: 0.5, tokenPenaltyPerMillion: 0.005 },
    current: 'iter-001-better-orient',
    lineage: ['iter-000-baseline', 'iter-001-better-orient'],
  }));
  fs.writeFileSync(path.join(iter0, 'meta.json'), JSON.stringify({ name: 'baseline', promoted: true, hypothesis: 'base' }));
  fs.writeFileSync(path.join(iter0, 'eval', 'summary.json'), JSON.stringify({ 'ae-both': { denseCriterionRate: 0.5, gatedAllPassRate: 0, meanTotalTokens: 10000 } }));
  fs.writeFileSync(path.join(iter0, 'eval', 'results.json'), JSON.stringify({
    rows: [{
      trialId: 'dev-01__ae-both__t1', caseId: 'dev-01', arm: 'ae-both', traceDir: 'trials/dev-01',
      driver: { tokens: { total: 10000 } },
      score: { denseCriterionRate: 0.5, rawAllPass: false, gatedAllPass: false, criterionResults: [{ id: 'c1', passed: false, message: 'boom' }], grounding: { materialFlags: [] }, governance: { flags: {}, friction: { nonZeroExits: 1 } }, scope: { violations: [] } },
    }],
  }));

  fs.writeFileSync(path.join(iter1, 'meta.json'), JSON.stringify({ name: 'better-orient', promoted: true, hypothesis: 'orient tweak' }));
  fs.writeFileSync(path.join(iter1, 'eval', 'summary.json'), JSON.stringify({ 'ae-both': { denseCriterionRate: 0.8, gatedAllPass: 0.5, meanTotalTokens: 9000 } }));
  fs.writeFileSync(path.join(iter1, 'eval', 'results.json'), JSON.stringify({
    rows: [{
      trialId: 'dev-01__ae-both__t1', caseId: 'dev-01', arm: 'ae-both', traceDir: 'trials/dev-01',
      driver: { tokens: { total: 9000 } },
      score: { denseCriterionRate: 0.8, rawAllPass: false, gatedAllPass: false, criterionResults: [], grounding: { materialFlags: [] }, governance: { flags: {}, friction: { nonZeroExits: 0 } }, scope: { violations: [] } },
    }],
  }));

  const frontier = runQuery({ command: 'frontier', study, arm: 'ae-both' });
  assert.equal(frontier.current, 'iter-001-better-orient');
  assert.equal(frontier.lineage.length, 2);

  const top = runQuery({ command: 'top', study, arm: 'ae-both', k: 1 });
  assert.equal(top[0].id, 'iter-001-better-orient');

  const failures = runQuery({ command: 'failures', study, arm: 'ae-both', iter: 'iter-000-baseline' });
  assert.equal(failures.failureCount, 1);
  assert.equal(failures.failures[0].failedCriteria[0].id, 'c1');

  const diff = runQuery({ command: 'diff', study, arm: 'ae-both', a: 'iter-000-baseline', b: 'iter-001-better-orient' });
  assert.ok(diff.scoreDelta > 0);
  assert.equal(diff.perCase[0].denseDelta, 0.3);
});

test('computeParetoFrontier keeps non-dominated quality vs token trade-offs', () => {
  const history = [
    { id: 'cheap', rawMetrics: { gatedAllPassRate: 0.4, denseCriterionRate: 0.7, meanTotalTokens: 100_000 } },
    { id: 'balanced', rawMetrics: { gatedAllPassRate: 0.6, denseCriterionRate: 0.85, meanTotalTokens: 300_000 } },
    { id: 'dominated', rawMetrics: { gatedAllPassRate: 0.5, denseCriterionRate: 0.8, meanTotalTokens: 400_000 } },
  ];
  assert.equal(isParetoOptimal(history[2].rawMetrics, [history[1].rawMetrics]), false);
  assert.deepEqual(computeParetoFrontier(history), ['cheap', 'balanced']);
});
