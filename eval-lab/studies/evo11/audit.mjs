import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseTestResults } from '../../benchmarks/swebench/repo-env.mjs';
import { evaluateGovernance } from '../../deliver/scorer.mjs';
import { parsePiJsonlEvents } from '../../drivers/pi.mjs';
import { digest, readJSON } from './tasks.mjs';
import { expectedTools } from './runtime.mjs';

// Keep every attempted rank, including rejected and surplus reference runs.
// The original qualification verifier retains the distinction between a missing
// test and a failing test. A summary count alone cannot establish that fact.
export function qualificationLedger(records, protocol) {
  const { blocks } = protocol.inputs;
  const suites = new Set(blocks.map(b => b.suite));
  assert.equal(new Set(records.map(r => r.id)).size, records.length, 'Duplicate qualification');
  assert.ok(records.every(r => suites.has(r.suite) && r.snapshotId === protocol.snapshotId));
  return [...suites].flatMap(suite => {
    const ordered = records.filter(r => r.suite === suite).sort((a, b) => a.rank - b.rank);
    const picked = ordered.filter(r => r.status === 'oracle-ok').slice(0, protocol.perSuite);
    const expected = blocks.filter(b => b.suite === suite);
    assert.deepEqual(picked.map(r => r.id), expected.map(b => b.id), 'Unexpected selection');
    return ordered.map((r, index) => {
      assert.equal(r.rank, index + 1, 'Missing qualification rank');
      assert.ok(['setup-error', 'oracle-ok', 'oracle-fail'].includes(r.status));
      const block = expected.find(b => b.id === r.id);
      if (block) {
        assert.equal(r.rank, block.rank);
        assert.equal(r.promptSha256, block.promptSha256);
        for (const [key, value] of Object.entries(block.control)) assert.equal(r[key], value);
      }
      const fields = ['id', 'suite', 'rank', 'snapshotId', 'promptSha256', 'status', 'baseExit', 'referenceExit',
        'baseF2p', 'baseP2p', 'goldF2p', 'goldP2p', 'basePassed', 'baseTotal', 'goldPassed', 'goldTotal'];
      return { ...Object.fromEntries(fields.filter(k => Object.hasOwn(r, k)).map(k => [k, r[k]])), selected: Boolean(block) };
    });
  });
}

export function checkGrade(task, score, evidence) {
  if (!task.instance) {
    const { exitCode, testsPassed, testsTotal, testPassRate, reward } = evidence;
    const raw = exitCode === 0 && testsTotal === task.qualified.goldTotal && testsTotal > 0 && testsTotal === testsPassed
      && (testPassRate == null || testPassRate === 1) && (reward == null || reward === 1);
    assert.equal(score.rawAllPass, raw, 'WorkBuddy verdict differs from the verifier');
    assert.equal(score.testsPassed, testsPassed);
    assert.equal(score.testsTotal, testsTotal);
    return { raw };
  }
  const { repo, FAIL_TO_PASS: targets, PASS_TO_PASS: keep, test_patch } = task.instance;
  const observed = parseTestResults(repo, evidence, [...targets, ...keep], test_patch);
  const repairs = targets.map(id => observed[id]);
  const preservation = keep.map(id => observed[id]);
  const passes = rows => rows.filter(v => v === 'pass').length;
  assert.equal(score.f2pPassed, passes(repairs), 'Target result mismatch');
  assert.equal(score.p2pPassed, passes(preservation), 'Changed preservation result');
  const raw = score.exitCode === 0 && [...repairs, ...preservation].every(value => value === 'pass');
  assert.equal(score.rawAllPass, raw, 'SWE verdict differs from the runner output');
  return { raw, repairs, preservation };
}

export function checkObservation(row, { prompt, patch, maxTokens, raw }) {
  assert.equal(digest(prompt), row.promptSha256);
  assert.equal(digest(patch), row.patch);
  assert.equal(patch.length > 0, row.changed);
  const ok = row.status === 'ok' || (row.status === 'budget' && row.reason !== 'time');
  const solved = ok && row.usageComplete && row.tokens.total > 0 && row.tokens.total <= maxTokens && row.changed && raw;
  assert.equal(row.solved, solved);
  assert.equal(row.joint, Boolean(solved && row.validated && row.governance && row.terminal));
}

function body(event) {
  try { return JSON.parse(event.result.content[0].text); } catch { return undefined; }
}

// These labels describe observed requests, never the model's motivation.
export function workflowFacts(events, calls, row) {
  const review = calls.findLast(c => c.command === 'ae_review_prepare' || /^ae\s+review(?:\s|$)/.test(c.command));
  const finish = calls.findLast(c => c.command === 'ae_finish' || /^ae\s+finish(?:\s|$)/.test(c.command));
  const gated = calls.some(c => c.deliveryStep === 'implement' && c.exitCode === 0);
  const result = call => call && body(events.find(e => e.type === 'tool_execution_end' && e.toolCallId === call.id));
  const reviewData = result(review);
  const prepared = Boolean(review?.exitCode === 0 && reviewData?.assembleTemplate);
  const candidate = finish?.args?.decision?.learning_decision?.decision;
  const learning = row.validated && ['publish', 'no-learning'].includes(candidate) ? candidate : undefined;
  const stop = row.validated && row.governance ? 'complete'
    : row.validated ? 'sequence-incomplete'
    : row.terminal ? 'unvalidated'
    : finish ? 'finish-rejected'
    : reviewData?.missingTestTargets?.length ? 'missing-test'
    : reviewData?.scopeViolations?.length ? 'scope'
    : reviewData?.pendingTasks ? 'pending-tasks'
    : prepared ? 'after-prepare'
    : review ? 'review-error'
    : gated ? 'before-review'
    : calls.length ? 'before-gate' : 'no-ae';
  return { stop, gated, prepared, finishAttempt: Boolean(finish), learning };
}

function gradeAt(dir, task) {
  const bytes = fs.readFileSync(path.join(dir, task.instance ? 'test-output.txt' : 'verifier.json'));
  const score = readJSON(path.join(dir, 'score.json'));
  return { ...checkGrade(task, score, task.instance ? bytes.toString() : JSON.parse(bytes)), graderOutput: digest(bytes) };
}

export function auditRow({ dir, task, arm, protocol, binding }) {
  const read = file => fs.readFileSync(path.join(dir, file));
  const json = file => JSON.parse(read(file));
  const row = json('result.json');
  const host = json('host.json');
  const mode = arm === 'candidate' ? protocol.candidateMode : arm === 'previous' ? 'both' : null;
  assert.equal(row.id, task.id);
  assert.equal(row.suite, task.suite);
  assert.equal(row.promptSha256, task.promptSha256);
  assert.equal(row.arm, arm);
  assert.equal(row.mode, mode);
  for (const key of ['base', 'tree', 'dependencies', 'policy']) assert.equal(row[key], binding[key], key);
  if (task.instance) assert.equal(row.base, task.instance.base_commit);
  assert.equal(host.model, protocol.limits.model);
  assert.equal(host.provider, protocol.runtime.provider);
  assert.equal(host.thinking, protocol.runtime.reasoning);
  assert.deepEqual(host.active, expectedTools(mode));
  const trace = read('transcript.jsonl').toString();
  const events = trace.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const driver = parsePiJsonlEvents(trace);
  const turns = events.filter(e => e.type === 'message_end').map(e => e.message);
  for (const turn of turns) {
    if (turn.usage?.totalTokens) {
      assert.equal(turn.model, host.model);
      assert.equal(turn.provider, host.provider);
    }
  }
  assert.deepEqual(driver.tokens, row.tokens);
  assert.equal(driver.turns, row.turns);
  if (row.usageComplete) {
    assert.equal(row.requests, row.turns);
    assert.equal(row.tokens.total, row.tokens.input + row.tokens.output + row.tokens.cacheRead + row.tokens.cacheWrite);
  }
  if (row.solved) {
    assert.ok(row.solverMs <= protocol.limits.maxSeconds * 1000);
    assert.ok(row.turns <= protocol.limits.maxTurns);
  }
  const patch = read('product.patch');
  const grade = gradeAt(dir, task);
  assert.equal(row.raw, grade.raw);
  checkObservation(row, { prompt: read('prompt.txt'), patch, raw: grade.raw, maxTokens: protocol.limits.maxTokens });
  if (row.beforeReview) {
    const bytes = read('before-review.patch');
    assert.equal(digest(bytes), row.beforeReview.patch);
    assert.equal(!patch.equals(bytes), row.beforeReview.changed);
    const before = row.beforeReview.changed ? gradeAt(path.join(dir, 'before-review'), task) : grade;
    assert.equal(before.raw, row.beforeReview.raw);
  }
  let workflow;
  if (mode) {
    const receipt = json('receipt.json');
    assert.equal(receipt.validated, row.validated);
    assert.equal(receipt.terminal, row.terminal);
    assert.equal(row.governance, evaluateGovernance({ arm: 'ae', aeCalls: driver.aeCalls, profile: 'benchmark' }).passed);
    if (row.validated) {
      const finish = driver.aeCalls.findLast(c => c.deliveryStep === 'finish' && c.exitCode === 0);
      assert.ok(finish);
      const observed = body(events.find(e => e.type === 'tool_execution_end' && e.toolCallId === finish.id));
      assert.equal(observed.completed.completion, receipt.record);
    }
    workflow = workflowFacts(events, driver.aeCalls, row);
  } else {
    assert.equal(row.validated || row.terminal || row.governance, false);
  }
  const results = events.filter(e => e.type === 'tool_execution_end');
  const first = turns[0]?.usage;
  const fields = [
    'suite', 'id', 'arm', 'mode', 'promptSha256', 'base', 'tree', 'dependencies', 'policy', 'patch',
    'status', 'reason', 'usageComplete', 'requests', 'turns', 'tokens', 'setupMs', 'solverMs', 'elapsedMs', 'gradeMs',
    'changed', 'governance', 'terminal', 'validated', 'beforeReview', 'dense', 'passToPass', 'countMismatch',
    'f2pPassed', 'p2pPassed', 'testsPassed', 'calls', 'failedCalls', 'solved', 'joint',
  ];
  const publicData = Object.fromEntries(fields.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]]));
  return { ...publicData, ...grade, workflow, trace: digest(trace), context: host.projectContextSha256,
    system: host.systemSha256, tools: digest(JSON.stringify(host.active)),
    initialTokens: first ? first.totalTokens - first.output : null,
    toolErrors: results.filter(e => e.isError).length,
    toolSearch: results.filter(e => e.toolName === 'tool_search').length,
    missingSearch: results.filter(e => e.isError && e.result?.content?.some(c => /rg: command not found/.test(c.text))).length };
}
