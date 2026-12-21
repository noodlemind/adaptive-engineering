import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWorkbuddySplits } from '../benchmarks/workbuddy/fetch.mjs';
import { scoreWorkbuddyResult } from '../benchmarks/workbuddy/run.mjs';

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
      { command: 'ae plan-new --file -', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(pass.rawAllPass, true);
  assert.equal(pass.gatedAllPass, true);
  const fail = scoreWorkbuddyResult({ exitCode: 1, reward: 0, finalMessage: 'Failed', aeCalls: [], armDef: { id: 'bare', attach: null } });
  assert.equal(fail.rawAllPass, false);
  assert.equal(fail.gatedAllPass, false);
});
