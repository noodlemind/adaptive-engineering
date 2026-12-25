import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderCandidates, qualifiedSubset } from '../benchmarks/cohort.mjs';

test('rank by seed within strata, independent of filesystem order, and never recycle old tasks', () => {
  const tasks = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => ({ id, stratum: index < 4 ? 'one' : 'two' }));
  const ranked = orderCandidates(tasks, ['a', 'b'], 'study');
  assert.deepEqual(ranked, orderCandidates(tasks.toReversed(), ['a', 'b'], 'study'));
  assert.deepEqual(ranked.map(t => t.id).sort(), ['c', 'd', 'e', 'f']);
  assert.equal(new Set(ranked.slice(0, 2).map(t => t.stratum)).size, 2);
  assert.throws(() => orderCandidates([...tasks, tasks[0]], [], 'study'), /duplicate/i);
});

test('only blinded oracle qualification advances a task, without replacements after seeing outcomes', () => {
  const tasks = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const oracle = new Map([['b', 'oracle-fail'], ['c', 'oracle-ok'], ['d', 'oracle-ok']]);
  assert.throws(() => qualifiedSubset(tasks, oracle, 1), /missing/i);
  oracle.set('a', 'setup-error');
  assert.deepEqual(qualifiedSubset(tasks, oracle, 1), [tasks[2]]);
  assert.throws(() => qualifiedSubset(tasks, oracle, 3), /insufficient/i);
});
