import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkGrade, checkObservation, qualificationLedger, workflowFacts } from '../audit.mjs';
import { digest } from '../tasks.mjs';

test('show rejected controls and extra qualification runs without disclosing grader logs or skipping an earlier success', () => {
  const control = { basePassed: 1, baseTotal: 2, goldPassed: 2, goldTotal: 2 };
  const sample = { suite: 'workbuddy', rank: 2, id: 'second', promptSha256: digest('two') };
  const protocol = { perSuite: 1, snapshotId: 'image', inputs: { blocks: [{ ...sample, control }] } };
  const row = { ...sample, ...control, status: 'oracle-ok', ok: true, baseExit: 1, referenceExit: 0, snapshotId: 'image' };
  const rejected = { ...row, id: 'first', rank: 1, status: 'oracle-fail', ok: false, goldPassed: 1, referenceExit: 1, goldTail: 'private' };
  const extra = { ...row, rank: 3, id: 'third' };
  const ledger = qualificationLedger([extra, row, rejected], protocol);
  assert.deepEqual(ledger.map(r => [r.id, r.selected]), [['first', false], ['second', true], ['third', false]]);
  assert.equal(JSON.stringify(ledger).includes('private'), false);
  assert.deepEqual(qualificationLedger(ledger, protocol), ledger);
  assert.throws(() => qualificationLedger([row], protocol));
  assert.throws(() => qualificationLedger([{ ...rejected, ok: true, status: 'oracle-ok' }, row], protocol));
  assert.throws(() => qualificationLedger([rejected, { ...row, goldPassed: 1 }], protocol));
  assert.throws(() => qualificationLedger([rejected, { ...row, snapshotId: 'other' }], protocol));
});

test('re-evaluate submitted data without letting a score field establish correctness', () => {
  const verified = { exitCode: 0, testPassRate: 1, testsTotal: 4, testsPassed: 4, reward: 1 };
  const task = { qualified: { goldTotal: 4 } };
  const score = { ...verified, rawAllPass: true };
  assert.equal(checkGrade(task, score, verified).raw, true);
  for (const changes of [{ exitCode: 1 }, { testPassRate: .75 }, { testsPassed: 3 }, { testsTotal: 0 }, { testsTotal: 3, testsPassed: 3 }]) {
    assert.throws(() => checkGrade(task, score, { ...verified, ...changes }), /verdict/i);
  }
});

test('individual preservation outcomes come from the external test output', () => {
  const task = { instance: { repo: 'sphinx-doc/sphinx', FAIL_TO_PASS: ['test.py::test_one'], PASS_TO_PASS: ['test.py::test_two'] } };
  const score = { exitCode: 1, rawAllPass: false, f2pPassed: 1, p2pPassed: 0 };
  const log = 'PASSED test.py::test_one\nFAILED test.py::test_two\n';
  const result = checkGrade(task, score, log);
  assert.equal(result.raw, false);
  assert.deepEqual(result.preservation, ['fail']);
  assert.throws(() => checkGrade(task, { ...score, p2pPassed: 1 }, log), /preservation/i);
});

test('a changed prompt, patch or budget verdict cannot survive reconciliation', () => {
  const result = { promptSha256: digest('task'), patch: digest('patch'), status: 'ok', usageComplete: true,
    tokens: { total: 200 }, changed: true, solved: true, joint: false };
  const evidence = { prompt: 'task', patch: 'patch', maxTokens: 200, raw: true };
  checkObservation(result, evidence);
  for (const changes of [{ prompt: 'steered' }, { patch: 'changed' }, { raw: false }, { maxTokens: 199 }]) {
    assert.throws(() => checkObservation(result, { ...evidence, ...changes }));
  }
});

test('separate a missing test from a failed finish and count only explicit, validated learning decisions', () => {
  const ready = { type: 'tool_execution_end', toolName: 'mcp__ae__ae_review_prepare', toolCallId: 'review', result: {
    content: [{ text: JSON.stringify({ assembleTemplate: {}, missingTestTargets: [{ check: 'one' }] }) }] } };
  const begin = { deliveryStep: 'implement', exitCode: 0 };
  const review = { command: 'ae_review_prepare', exitCode: 0, id: 'review' };
  const finish = { command: 'ae_finish', args: { decision: { learning_decision: { decision: 'publish' } } }, exitCode: 1 };
  assert.equal(workflowFacts([ready], [begin, review], {}).stop, 'missing-test');
  const rejected = workflowFacts([ready], [begin, review, finish], {});
  assert.equal(rejected.stop, 'finish-rejected');
  assert.equal(rejected.learning, undefined);
  const accepted = workflowFacts([ready], [begin, review, { ...finish, exitCode: 0, deliveryStep: 'finish' }], { validated: true, governance: true });
  assert.equal(accepted.stop, 'complete');
  assert.equal(accepted.learning, 'publish');
  assert.equal(accepted.prepared, true);
});
