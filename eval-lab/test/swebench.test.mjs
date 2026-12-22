import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBalancedSplits, normalizeInstanceRow } from '../benchmarks/swebench/fetch.mjs';
import { extractAllPatchFiles, parseDjangoOutput, parsePytestOutput } from '../benchmarks/swebench/repo-env.mjs';
import { scoreSweBenchResult } from '../benchmarks/swebench/run.mjs';

test('governance requires confirmed results in lifecycle order', () => {
  const pass = command => ({ command, exitCode: 0 });
  const orient = pass('ae orient');
  const start = pass('ae plan-new --start');
  const finish = pass('ae review assemble --verify --complete');
  const score = aeCalls => scoreSweBenchResult({
    failToPass: ['case'], passToPass: [], f2pResults: { case: 'pass' }, p2pResults: {},
    aeCalls, armDef: { attach: 'both' },
  });
  for (const calls of [
    [orient, start, { ...finish, exitCode: 1 }],
    [orient, start, { ...finish, exitCode: null }],
    [orient, start, { ...finish, isError: true }],
    [orient, finish, start],
    [orient, start, pass('ae review assemble --verify --dry-run')],
    [orient, start, pass('ae review assemble --verify || true')],
    [orient, start, pass('ae orient --query "review assemble --verify"')],
    [orient, start, finish, pass('ae plan-new --start')],
  ]) assert.equal(score(calls).gatedAllPass, false, JSON.stringify(calls));
  assert.equal(score([orient, start, { ...finish, exitCode: 1 }, finish]).gatedAllPass, true);
});

test('buildBalancedSplits creates deterministic disjoint dev and held-out splits', () => {
  const mk = (repo, i) => normalizeInstanceRow({
    instance_id: `${repo.split('/')[1]}-${String(i).padStart(3, '0')}`,
    repo,
    base_commit: 'a'.repeat(40),
    version: repo === 'pallets/flask' ? '2.3' : '2.26',
    problem_statement: 'bug',
    patch: 'diff --git a/x b/x',
    test_patch: 'diff --git a/t b/t',
    FAIL_TO_PASS: JSON.stringify(['tests/test_a.py::test_fix']),
    PASS_TO_PASS: JSON.stringify(['tests/test_a.py::test_ok']),
  });
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => mk('pallets/flask', i)),
    ...Array.from({ length: 10 }, (_, i) => mk('psf/requests', i)),
  ];
  const s1 = buildBalancedSplits(rows, { repos: ['pallets/flask', 'psf/requests'], perSplit: 6 });
  const s2 = buildBalancedSplits([...rows].reverse(), { repos: ['pallets/flask', 'psf/requests'], perSplit: 6 });
  assert.deepEqual(s1.dev.map(x => x.instance_id), s2.dev.map(x => x.instance_id));
  assert.deepEqual(s1['held-out'].map(x => x.instance_id), s2['held-out'].map(x => x.instance_id));
  const devSet = new Set(s1.dev.map(x => x.instance_id));
  for (const h of s1['held-out']) assert.equal(devSet.has(h.instance_id), false);
});

test('parsePytestOutput and parseDjangoOutput extract pass/fail verdicts', () => {
  const pytestOut = [
    '=== short test summary info ===',
    'PASSED tests/test_app.py::test_keep',
    'FAILED tests/test_app.py::test_bug - AssertionError',
  ].join('\n');
  assert.deepEqual(
    parsePytestOutput(pytestOut, ['tests/test_app.py::test_keep', 'tests/test_app.py::test_bug']),
    { 'tests/test_app.py::test_keep': 'pass', 'tests/test_app.py::test_bug': 'fail' },
  );

  const djangoOut = [
    'test_alpha (myapp.tests.MyTests) ... ok',
    'test_beta (myapp.tests.MyTests) ... FAIL',
  ].join('\n');
  assert.deepEqual(
    parseDjangoOutput(djangoOut, ['test_alpha (myapp.tests.MyTests)', 'test_beta (myapp.tests.MyTests)']),
    { 'test_alpha (myapp.tests.MyTests)': 'pass', 'test_beta (myapp.tests.MyTests)': 'fail' },
  );
});

test('scoreSweBenchResult computes failToPassRate, passToPassRate, and gatedAllPass', () => {
  const res = scoreSweBenchResult({
    failToPass: ['t1', 't2'],
    passToPass: ['p1'],
    f2pResults: { t1: 'pass', t2: 'pass' },
    p2pResults: { p1: 'pass' },
    finalMessage: 'All tests passed after fix.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file -', exitCode: 0 },
      { command: 'ae gate --phase implement', exitCode: 0 },
      { command: 'ae review assemble --compact', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(res.failToPassRate, 1);
  assert.equal(res.passToPassRate, 1);
  assert.equal(res.rawAllPass, true);
  assert.equal(res.governance.passed, true);
  assert.equal(res.gatedAllPass, true);

  const batched = scoreSweBenchResult({
    failToPass: ['t1'],
    passToPass: ['p1'],
    f2pResults: { t1: 'pass' },
    p2pResults: { p1: 'pass' },
    finalMessage: 'All tests passed after fix.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start --json', exitCode: 0 },
      { command: 'ae review assemble --compact', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(batched.governance.flags.gated, true);
  assert.equal(batched.governance.passed, true);

  const batchedVerify = scoreSweBenchResult({
    failToPass: ['t1'],
    passToPass: ['p1'],
    f2pResults: { t1: 'pass' },
    p2pResults: { p1: 'pass' },
    finalMessage: 'All tests passed after fix.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start --compact --json', exitCode: 0 },
      { command: 'ae review assemble --packet latest --base HEAD --verify --complete --compact --file - --json', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(batchedVerify.governance.flags.verified, true);
  assert.equal(batchedVerify.governance.flags.compounded, true);
  assert.equal(batchedVerify.governance.passed, true);
});

test('extractAllPatchFiles returns unique target paths from unified diff', () => {
  const diff = [
    'diff --git a/tests/test_a.py b/tests/test_a.py',
    '--- a/tests/test_a.py',
    '+++ b/tests/test_a.py',
    'diff --git a/tests/test_new.py b/tests/test_new.py',
    'new file mode 100644',
  ].join('\n');
  assert.deepEqual(extractAllPatchFiles(diff), ['tests/test_a.py', 'tests/test_new.py']);
});
