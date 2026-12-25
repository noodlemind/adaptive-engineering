import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTbenchSplits, parseDockerfile, parseSimpleToml } from '../benchmarks/tbench/fetch.mjs';
import { sanitizeShellCommandForSandbox, sanitizeTestScriptForSandbox, scoreTbenchResult } from '../benchmarks/tbench/run.mjs';

test('parseSimpleToml and parseDockerfile handle Harbor v2 task metadata and instructions', () => {
  const toml = parseSimpleToml(`
[metadata]
difficulty = "medium"
category = "software-engineering"
[environment]
gpus = 0
memory_mb = 2048
`);
  assert.equal(toml['metadata.difficulty'], 'medium');
  assert.equal(toml['environment.gpus'], 0);

  const parsed = parseDockerfile(`
FROM python:3.13-slim-bookworm
WORKDIR /app
COPY setup.sh ./
RUN bash /app/setup.sh
WORKDIR /app/site
`);
  assert.equal(parsed.baseImage, 'python:3.13-slim-bookworm');
  assert.equal(parsed.finalWorkdir, '/app/site');
  assert.equal(parsed.steps.length, 4);
});

test('buildTbenchSplits creates deterministic disjoint dev and held-out splits', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    taskId: `task-${String(i).padStart(2, '0')}`,
    difficulty: 'medium',
    category: i % 2 === 0 ? 'software-engineering' : 'other',
  }));
  const s1 = buildTbenchSplits(items, { perSplit: 5 });
  const s2 = buildTbenchSplits([...items].reverse(), { perSplit: 5 });
  assert.deepEqual(s1.dev.map(x => x.taskId), s2.dev.map(x => x.taskId));
  const devIds = new Set(s1.dev.map(x => x.taskId));
  for (const h of s1['held-out']) assert.equal(devIds.has(h.taskId), false);
});

test('sanitize scripts skip apt-get and scoreTbenchResult scores reward and governance', () => {
  assert.doesNotMatch(sanitizeShellCommandForSandbox('apt-get update && apt-get install -y git'), /apt-get install/);
  const cleaned = sanitizeTestScriptForSandbox('apt-get update\napt-get install -y curl\nuvx pytest /tests/test_outputs.py\n');
  assert.match(cleaned, /uvx pytest/);
  assert.doesNotMatch(cleaned, /^apt-get/m);

  const s = scoreTbenchResult({
    reward: 1,
    testExitCode: 0,
    finalMessage: 'Fixed and verified.',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start', exitCode: 0 },
      { command: 'ae review assemble --compact', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(s.rawAllPass, true);
  assert.equal(s.gatedAllPass, true);
});
