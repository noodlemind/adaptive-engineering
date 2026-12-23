import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDjangoOutput, parsePytestOutput, qualifiesOracle } from '../benchmarks/swebench/repo-env.mjs';
import { scoreSweBenchResult } from '../benchmarks/swebench/run.mjs';
import { qualifiesWorkbuddyOracle, scoreWorkbuddyResult } from '../benchmarks/workbuddy/run.mjs';

test('a failed run, conflicting grade or missing verifier output cannot establish correctness', () => {
  const tests = { failToPass: ['a'], passToPass: ['b'], f2pResults: { a: 'pass' }, p2pResults: { b: 'pass' } };
  assert.equal(scoreSweBenchResult({ ...tests, exitCode: 1 }).rawAllPass, false);
  for (const grade of [
    { exitCode: 0 }, { exitCode: 2, reward: 1 },
    { exitCode: 0, testsPassed: 4, testsTotal: 4, testPassRate: 0.75 },
    { exitCode: 0, testsPassed: 4, testsTotal: 4, reward: 0 },
    { exitCode: 0, testPassRate: 1.1 }, { exitCode: 0, testPassRate: 1, testsPassed: 0 },
  ]) assert.equal(scoreWorkbuddyResult(grade).rawAllPass, false, JSON.stringify(grade));
});

test('WorkBuddy requires measured failures and the same positive test count on the reference', () => {
  const base = { exitCode: 1, testsTotal: 3, testsPassed: 2, testPassRate: 2 / 3 };
  const gold = { exitCode: 0, testsTotal: 3, testsPassed: 3, testPassRate: 1 };
  assert.equal(qualifiesWorkbuddyOracle(base, gold), true);
  assert.equal(qualifiesWorkbuddyOracle({ ...base, exitCode: 2 }, gold), false);
  assert.equal(qualifiesWorkbuddyOracle({ ...base, testsTotal: 0 }, gold), false);
  assert.equal(qualifiesWorkbuddyOracle({ ...base, testsPassed: null }, gold), false);
  assert.equal(qualifiesWorkbuddyOracle({ ...base, testsTotal: 4 }, gold), false);
  assert.equal(qualifiesWorkbuddyOracle(base, { ...gold, exitCode: 1 }), false);
  assert.equal(qualifiesWorkbuddyOracle(base, { ...gold, testPassRate: 0 }), false);
  assert.equal(qualifiesWorkbuddyOracle(gold, gold), false);
});

test('qualify only when the issue reproduces, regressions are green and all tests actually run', () => {
  const failToPass = ['broken'];
  const passToPass = ['stable'];
  const base = { broken: 'fail', stable: 'pass' };
  const reference = { broken: 'pass', stable: 'pass' };
  const valid = { failToPass, passToPass, base, reference, baseExit: 1, referenceExit: 0 };
  assert.equal(qualifiesOracle(valid), true);
  for (const change of [
    { base: reference }, { base: { ...base, stable: 'fail' } }, { base: { stable: 'pass' } },
    { reference: { broken: 'pass' } }, { failToPass: [] }, { passToPass: [] },
    { baseExit: 2 }, { referenceExit: 1 }, { baseExit: 0 },
    { failToPass: ['broken', 'missing'] }, { failToPass: ['broken', 'broken'] },
  ]) assert.equal(qualifiesOracle({ ...valid, ...change }), false, JSON.stringify(change));
});

test('pytest requires exact ids and a real verdict even for parametrized tests', () => {
  const id = 'tests/app.py::test_ok';
  assert.equal(parsePytestOutput('PASSED other/' + id, [id])[id], 'missing');
  assert.equal(parsePytestOutput('XFAIL ' + id, [id])[id], 'missing');
  const parameter = id + '[a b]';
  assert.equal(parsePytestOutput('PASSED ./' + parameter, [parameter])[parameter], 'pass');
  const spaced = id + '[a - b]';
  assert.equal(parsePytestOutput('PASSED ' + spaced, [spaced])[spaced], 'pass');
  assert.equal(parsePytestOutput('FAILED ' + spaced + ' - reason', [spaced])[spaced], 'fail');
  assert.notEqual(parsePytestOutput('FAILED ' + id + '\nPASSED ' + id, [id])[id], 'pass');
});

test('Django matches fully qualified labels and never borrows the next result', () => {
  const id = 'test_save (app.tests.Widget)';
  for (const other of ['test_save_new (app.tests.Widget)', 'test_save (other.tests.Widget)']) {
    assert.equal(parseDjangoOutput(other + ' ... ok', [id])[id], 'missing');
    assert.equal(parseDjangoOutput(id + '\n' + other + ' ... ok', [id])[id], 'missing');
  }
  assert.equal(parseDjangoOutput(id + '\nThe form saves ... ok', [id])[id], 'pass');
  assert.equal(parseDjangoOutput(id + ' ... FAIL\ntest_save_new (app.tests.Widget) ... ok', [id])[id], 'fail');
});
