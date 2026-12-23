import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exactInterval, compare, describe, promotion, summarize } from '../analysis.mjs';

const arm = (name, n, wins, overrides = {}) => Array.from({ length: n }, (_, index) => ({
  id: String(index), arm: name, suite: 'workbuddy', raw: wins.includes(index), solved: wins.includes(index),
  validated: name === 'candidate', governance: name === 'candidate', status: 'ok', usageComplete: true,
  changed: true, turns: 2, solverMs: 2000 + index * 10, tokens: { total: 100, input: 10, output: 20, cacheRead: 60, cacheWrite: 10 },
  ...overrides,
}));

test('require every scheduled attempt and keep repeated bare results outside primary comparisons', () => {
  const blocks = [0, 1].map(i => ({ id: String(i), suite: 'workbuddy', order: ['candidate', 'bare', 'previous', 'check', 'repeat'] }));
  const protocol = { inputs: { blocks }, promotion: {} };
  const rows = blocks[0].order.flatMap(name => arm(name, 2, name === 'repeat' ? [0, 1] : [1]));
  const result = summarize(rows, protocol);
  assert.equal(result.all.candidate.solved, 1);
  assert.equal(result.all.vsBare.delta, 0);
  assert.equal(result.all.vsBare.n, 2);
  assert.equal(result.calibration.table.onlyA, 1);
  assert.throws(() => summarize(rows.slice(1), protocol), /schedule/i);
  assert.throws(() => summarize([...rows, rows[0]], protocol), /schedule/i);
});

test('compare requests by identity, split discordant pairs, and reject missing or duplicated observations', () => {
  const a = arm('candidate', 8, [0, 1, 2, 4, 5, 7, 6]);
  const b = arm('bare', 8, [0, 3]);
  const diff = compare(a.toReversed(), b);
  assert.deepEqual(diff.table, { both: 1, onlyA: 6, onlyB: 1, neither: 0 });
  assert.equal(diff.delta, 0.625);
  assert.equal(diff.p, 0.125);
  assert.equal(compare(a, a).p, 1);
  assert.throws(() => compare([...a.slice(1), a[1]], b), /duplicate/i);
  assert.throws(() => compare(a.slice(1), b), /pair/i);
  assert.throws(() => compare(a, b.map(r => ({ ...r, suite: 'swebench' }))), /pair/i);
});

test('paired interval uses conservative exact marginal bounds and nonzero uncertainty at the extremes', () => {
  const bounds = exactInterval(0, 24);
  assert.equal(bounds[0], 0);
  assert.ok(Math.abs(bounds[1] - (1 - 0.0125 ** (1 / 24))) < 1e-12);
  const all = arm('candidate', 24, Array.from({ length: 24 }, (_, i) => i));
  const none = arm('bare', 24, []);
  const { interval, p } = compare(all, none);
  assert.ok(Math.abs(interval[0] - (1 - 2 * bounds[1])) < 1e-12);
  assert.equal(interval[1], 1);
  assert.ok(Math.abs(p - 2 / 2 ** 24) < 1e-13);
  assert.ok(compare(all, all).interval[0] < 0);
});

test('count wrong validated completions, failed repairs and cache reads exactly once', () => {
  const data = arm('candidate', 4, [1, 3]);
  data[0].beforeReview = { changed: true, raw: true };
  data[1].beforeReview = { changed: true, raw: false };
  data[3].validated = false;
  const d = describe(data);
  assert.equal(d.tokens, 400);
  assert.equal(d.nonRead, 160);
  assert.equal(d.tokensPerSolve, 200);
  assert.equal(d.medianMs, 2015);
  assert.equal(d.joint, 1);
  assert.equal(d.validWorkflow, 3);
  assert.equal(d.wrongReceipt, 2);
  assert.equal(d.reviewRepairs, 1);
  assert.equal(d.reviewLosses, 1);
  assert.equal(describe(arm('bare', 3, [])).tokensPerSolve, null);
  assert.equal(compare(arm('candidate', 4, []), data).perSolve, null);
});

test('decompose the measured excess symmetrically without turning invalid observations into zeros', () => {
  const a = arm('candidate', 2, [0], { turns: 4, tokens: { total: 320, cacheRead: 100 } });
  const b = arm('bare', 2, [1]);
  const x = compare(a, b);
  assert.equal(x.turnContribution, 260);
  assert.equal(x.sizeContribution, 180);
  assert.equal(x.sizeContribution + x.turnContribution, 440);
  assert.equal(compare(b, a).turnContribution, -x.turnContribution);
  a[0].turns = 0;
  assert.equal(compare(a, b).turnContribution, null);
});

test('a lower token count or a perfect internal receipt never compensates for a measured outcome loss', () => {
  const gates = { minimumGain: .1, maxExactTwoSidedP: .05, minimumPairedLowerBoundExclusive: 0,
    minValidatedWorkflow: .95, maxNewRegressions: 0, maxAggregateTokenRatio: 1.15, maxMedianDurationRatio: 1.15 };
  const all = arm('candidate', 24, Array.from({ length: 24 }, (_, i) => i));
  const bare = arm('bare', 24, []);
  assert.equal(promotion(all, bare, gates).pass, true);
  assert.equal(promotion(all, all, gates).pass, false);
  for (const patch of [{ tokens: { total: 116 } }, { validated: false }, { solverMs: 10000 }, { usageComplete: false }, { status: 'provider-error' }]) {
    assert.equal(promotion(all.map(row => ({ ...row, ...patch })), bare, gates).pass, false);
  }
  const a = all.map(row => ({ ...row, preservation: ['pass', 'fail'] }));
  const b = bare.map(row => ({ ...row, preservation: ['fail', 'pass'] }));
  assert.equal(promotion(a, b, gates).pass, false);
});
