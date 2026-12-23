import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWorkbuddySplits } from '../benchmarks/workbuddy/fetch.mjs';
import {
  parseDockerfileSetupCommands,
  parseVerifierToml,
  rewriteVerifierCommand,
  scoreWorkbuddyResult,
  workbuddyPythonRuntime,
} from '../benchmarks/workbuddy/run.mjs';

test('governance needs an implement gate and assembled review even if verify succeeds', () => {
  for (const steps of [
    ['ae orient', 'ae plan-new', 'ae verify'],
    ['ae orient', 'ae plan-new --start', 'ae review prepare', 'ae verify'],
  ]) {
    const result = scoreWorkbuddyResult({
      reward: 1, armDef: { attach: 'both' }, aeCalls: steps.map(command => ({ command, exitCode: 0 })),
    });
    assert.equal(result.governance.passed, false);
  }
});


test('a passing verifier cannot turn failed AE calls into governance credit', () => {
  const result = scoreWorkbuddyResult({
    testsPassed: 8, testsTotal: 8, armDef: { attach: 'both' },
    aeCalls: ['ae orient', 'ae plan-new', 'ae verify'].map(command => ({ command, exitCode: 1 })),
  });
  assert.equal(result.rawAllPass, true);
  assert.equal(result.governance.passed, false);
  assert.equal(result.gatedAllPass, false);
  assert.equal(result.governance.friction.nonZeroExits, 3);
});
test('the solver uses its virtual environment for project imports and installed console scripts', () => {
  const runtime = workbuddyPythonRuntime('/runtime/bin:/usr/bin:/bin\n');
  assert.deepEqual(runtime.command, ['/opt/venv/bin/python', '-m', 'pytest', '-q', '--maxfail=5']);
  assert.equal(runtime.env.VIRTUAL_ENV, '/opt/venv');
  assert.equal(runtime.env.PATH, '/opt/venv/bin:/runtime/bin:/usr/bin:/bin');
  assert.equal(runtime.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.throws(() => workbuddyPythonRuntime(''), /PATH/);
});

test('parseVerifierToml extracts family, cwd, and multiline command', () => {
  const toml = [
    'schema_version = "workbuddy.code_lite.verifier.v1"',
    'family = "pytest_injected"',
    '',
    '[run]',
    'cwd = "/workspace"',
    "command = '''python -m pytest tests/test_a.py \\",
    '  tests/test_b.py -q --junitxml=/logs/verifier/results.xml\'\'\'',
  ].join('\n');
  const parsed = parseVerifierToml(toml);
  assert.equal(parsed.family, 'pytest_injected');
  assert.equal(parsed.cwd, '/workspace');
  assert.match(parsed.command, /python -m pytest tests\/test_a\.py/);
  assert.match(rewriteVerifierCommand(parsed.command), /\/opt\/venv\/bin\/python -m pytest/);
});

test('parseDockerfileSetupCommands rewrites pip to uv and keeps SETUPTOOLS_SCM env', () => {
  const df = [
    'FROM python:3.12-slim',
    'RUN apt-get update && apt-get install -y git',
    'RUN SETUPTOOLS_SCM_PRETEND_VERSION=4.9.0 python -m pip install --upgrade pip setuptools && SETUPTOOLS_SCM_PRETEND_VERSION=4.9.0 python -m pip install -e . pytest',
  ].join('\n');
  const cmds = parseDockerfileSetupCommands(df);
  assert.equal(cmds.length, 1);
  assert.match(cmds[0], /SETUPTOOLS_SCM_PRETEND_VERSION=4\.9\.0 uv pip install --python \/opt\/venv\/bin\/python/);
  assert.doesNotMatch(cmds[0], /--upgrade pip\b/);
});

test('a standalone pip self-upgrade never leaves an empty uv install in a command chain', () => {
  const [command] = parseDockerfileSetupCommands("RUN bash -lc 'python -m pip install --upgrade pip && python -m pip install -e . pytest'");
  assert.doesNotMatch(command, /uv pip install --python \/opt\/venv\/bin\/python\s*&&/);
  assert.match(command, /uv pip install --python \/opt\/venv\/bin\/python -e \. pytest/);
});

test('buildWorkbuddySplits produces disjoint dev and held-out splits', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    taskId: `cat${i % 3}-task-${i}`,
    category: `cat${i % 3}`,
    difficulty: 'medium',
  }));
  const s = buildWorkbuddySplits(items, { perSplit: 6 });
  assert.equal(s.dev.length, 6);
  assert.equal(s['held-out'].length, 6);
  const devIds = new Set(s.dev.map(t => t.taskId));
  for (const h of s['held-out']) assert.equal(devIds.has(h.taskId), false);
});

test('scoreWorkbuddyResult scores reward and AE governance', () => {
  const pass = scoreWorkbuddyResult({
    exitCode: 0,
    reward: 1,
    finalMessage: 'All checks passed.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start', exitCode: 0 },
      { command: 'ae review assemble --compact', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(pass.rawAllPass, true);
  assert.equal(pass.gatedAllPass, true);
  const fail = scoreWorkbuddyResult({ exitCode: 1, reward: 0, finalMessage: 'Failed', aeCalls: [], armDef: { id: 'bare', attach: null } });
  assert.equal(fail.rawAllPass, false);
  assert.equal(fail.gatedAllPass, false);

  const partial = scoreWorkbuddyResult({
    exitCode: 0,
    testPassRate: 0.5,
    testsPassed: 1,
    testsTotal: 2,
    finalMessage: 'Done',
    aeCalls: [],
    armDef: { id: 'bare', attach: null },
  });
  assert.equal(partial.denseCriterionRate, 0.5);
  assert.equal(partial.rawAllPass, false);
  assert.equal(partial.gatedAllPass, false);

  const empty = scoreWorkbuddyResult({
    exitCode: 0,
    testPassRate: 0,
    testsPassed: 0,
    testsTotal: 0,
    finalMessage: 'Done',
    aeCalls: [],
    armDef: { id: 'bare', attach: null },
  });
  assert.equal(empty.rawAllPass, false);

  const batched = scoreWorkbuddyResult({
    exitCode: 0,
    testPassRate: 1,
    testsPassed: 2,
    testsTotal: 2,
    finalMessage: 'All checks passed.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start --compact --json', exitCode: 0 },
      { command: 'ae review assemble --packet latest --base HEAD --verify --compact --file - --json', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(batched.governance.flags.verified, true);
  assert.equal(batched.governance.passed, true);
});
