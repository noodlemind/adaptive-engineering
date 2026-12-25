import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { computeBlendedScore, computeParetoFrontier, evaluatePromotion, isParetoOptimal } from '../meta-harness/scoring.mjs';
import { auditLeakage } from '../meta-harness/leakage.mjs';
import { targetResults } from '../meta-harness/loop.mjs';
import { runQuery } from '../meta-harness/query.mjs';
import { redactSecrets } from '../docker/run-container.mjs';
import { buildLabPrompt } from '../benchmarks/harvey-lab/run.mjs';
import { buildSwePrompt } from '../benchmarks/swebench/run.mjs';

test('study rejects different task prompts across bare and attached arms', t => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-pair-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const rows = ['bare', 'ae-both'].map(arm => {
    const trialId = 'cart__' + arm + '__t1';
    const dir = path.join(out, 'trials', trialId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'prompt.txt'), 'Fix cart totals.');
    return { caseId: 'cart', trialId, arm, status: 'ok', score: {} };
  });
  const compare = () => targetResults({ rows, summary: { 'ae-both': {} } }, { arm: 'ae-both', suite: 'deliver' }, out);
  assert.doesNotThrow(compare);
  fs.appendFileSync(path.join(out, 'trials', rows[1].trialId, 'prompt.txt'), ' Follow the AE lifecycle.');
  assert.throws(compare, /prompt.*differ/i);
});

test('synthetic WorkBuddy dry runs do not require an unsent prompt', t => {
  const study = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dry-study-'));
  t.after(() => fs.rmSync(study, { recursive: true, force: true }));
  const loop = fileURLToPath(new URL('../meta-harness/loop.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [loop, 'init', '--study', study, '--suite', 'workbuddy',
    '--arms', 'bare', '--arm', 'bare', '--driver', 'pi', '--dry-run', '--limit', '1', '--repeats', '1'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(study, 'frontier.json'))).promptDigests, [null]);
});

test('benchmark prompts preserve task text and required paths across arms', () => {
  const task = 'Resolve the calculation error.\n';
  for (const arm of [{ attach: null }, { attach: 'both' }]) {
    assert.equal(buildSwePrompt({ problem_statement: task }, arm), task);
    assert.equal(buildLabPrompt({ instructions: task, deliverables: { 'report.docx': {} } }, arm),
      task + '\n\nSource documents are in documents/. Write deliverables in output/ using these filenames: report.docx.');
  }
});

test('study refuses a missing arm and mismatched candidate settings before evaluation', t => {
  const study = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'study-'));
  t.after(() => fs.rmSync(study, { recursive: true, force: true }));
  const loop = fileURLToPath(new URL('../meta-harness/loop.mjs', import.meta.url));
  const run = (command, ...args) => spawnSync(process.execPath, [
    loop, command, '--study', study, '--arms', 'bare', '--repeats', '1', ...args,
  ], { encoding: 'utf8' });
  const invalid = run('init', '--arm', 'ae-both');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /target arm/i);
  const init = run('init', '--arm', 'bare');
  assert.equal(init.status, 0, init.stderr);
  const pending = path.join(study, 'pending.json');
  fs.writeFileSync(pending, JSON.stringify({ name: 'next', hypothesis: 'faster', changes: 'test' }));
  const result = run('evaluate', '--arm', 'bare', '--pending', pending, '--skip-smoke', '--model', 'different');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /model/);
  const frontierPath = path.join(study, 'frontier.json');
  const frontier = JSON.parse(fs.readFileSync(frontierPath));
  assert.equal(frontier.history.length, 1);
  const legacy = { ...frontier };
  delete legacy.promptDigests;
  fs.writeFileSync(frontierPath, JSON.stringify(legacy));
  const missing = run('evaluate', '--pending', pending, '--skip-smoke');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /prompt digests/);
  fs.writeFileSync(frontierPath, JSON.stringify(frontier));
  const matched = run('evaluate', '--pending', pending, '--skip-smoke');
  assert.equal(matched.status, 0, matched.stderr);
  const updated = JSON.parse(fs.readFileSync(frontierPath));
  assert.equal(updated.history.length, 2);
  assert.equal(updated.history[0].promoted, false);
  assert.equal(updated.history[1].promoted, false);
  assert.equal(updated.currentRawMetrics.evidence, 'diagnostic');
  assert.ok(updated.trialIds.length);
  assert.match(updated.promptDigests[0], /^[a-f0-9]{64}$/);
  const changed = structuredClone(updated);
  changed.promptDigests[0] = '0'.repeat(64);
  fs.writeFileSync(frontierPath, JSON.stringify(changed));
  const drift = run('evaluate', '--pending', pending, '--skip-smoke');
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /prompt/i);
  fs.writeFileSync(pending, JSON.stringify({ name: 'other', hypothesis: 'faster', changes: 'test' }));
  updated.trialIds[0] = 'other-case';
  fs.writeFileSync(frontierPath, JSON.stringify(updated));
  const mismatch = run('evaluate', '--pending', pending, '--skip-smoke');
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /trial/i);
  assert.equal(JSON.parse(fs.readFileSync(frontierPath)).history.length, 2);
});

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

test('a higher blended score cannot buy a drop in completion or governance', () => {
  const base = { denseCriterionRate: 0.4, gatedAllPassRate: 0.4, rawAllPassRate: 0.5, governancePassRate: 1 };
  for (const metric of ['rawAllPassRate', 'gatedAllPassRate', 'governancePassRate']) {
    const decision = evaluatePromotion({ incumbentRawMetrics: base, challengerRawMetrics: { ...base, denseCriterionRate: 0.9, [metric]: 0.3 } });
    assert.equal(decision.promoted, false, metric);
    assert.match(decision.reason, new RegExp(metric));
  }
});

test('promotion requires external results, intact quality and a material gain at bounded cost', () => {
  const base = {
    validTrials: 20, evidence: 'external', meanTotalTokens: 100000, denseCriterionRate: 0.7,
    rawAllPassRate: 0.6, gatedAllPassRate: 0.5, governancePassRate: 0.95,
    groundingPassRate: 1, passToPassRate: 1,
  };
  const decide = (change, incumbent = base) => evaluatePromotion({
    incumbentRawMetrics: incumbent, challengerRawMetrics: { ...incumbent, ...change },
  });
  assert.equal(decide({ meanTotalTokens: 300000, denseCriterionRate: 0.712 }).promoted, false);
  assert.equal(decide({ denseCriterionRate: 0.8 }).promoted, false);
  assert.equal(decide({ meanTotalTokens: 115001, gatedAllPassRate: 0.55 }).promoted, false);
  assert.equal(decide({ meanTotalTokens: 115000, gatedAllPassRate: 0.55 }).promoted, true);
  assert.equal(decide({ meanTotalTokens: 50000 }).promoted, true);
  assert.equal(decide({ meanTotalTokens: 85000 }).promoted, true);
  assert.equal(decide({ meanTotalTokens: 85001 }).promoted, false);
  assert.equal(decide({ meanTotalTokens: 50000, denseCriterionRate: 0.69 }).promoted, false);
  assert.equal(decide({ meanTotalTokens: 50000 }, { ...base, rawAllPassRate: 0, gatedAllPassRate: 0 }).promoted, false);
  for (const bad of [
    { evidence: 'diagnostic' }, { evidence: undefined }, { validTrials: 0 }, { validTrials: 19 },
    { validTrials: undefined }, { meanTotalTokens: null }, { meanTotalTokens: 0 }, { meanTotalTokens: NaN },
    { rawAllPassRate: undefined }, { passToPassRate: null }, { governancePassRate: 1.2 },
    { denseCriterionRate: Infinity }, { gatedAllPassRate: 0.95 },
  ]) assert.equal(decide({ gatedAllPassRate: 0.55, ...bad }).promoted, false, JSON.stringify(bad));
});

test('a live run cannot use zero or missing tokens to improve a mean', () => {
  const input = { summary: { bare: { meanTotalTokens: 100 } }, rows: [
    { arm: 'bare', trialId: 'a', score: {}, status: 'ok', driver: { tokens: { total: 200 } } },
    { arm: 'bare', trialId: 'b', score: {}, status: 'timeout', driver: { tokens: { total: 0 } } },
  ] };
  assert.throws(() => targetResults(input, { arm: 'bare', driver: 'pi', suite: 'workbuddy' }, ''), /usage/i);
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
