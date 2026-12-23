import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armOrder, gradeOutcome, trialPrompt } from '../study.mjs';
import { digest } from '../tasks.mjs';

test('the product request is byte-identical and the reference, feedback and evaluator never enter it', () => {
  const prompt = 'Please fix the display.\n';
  const task = { suite: 'swebench', instance: { problem_statement: prompt, hints_text: 'do not send', patch: 'private' }, promptSha256: digest(prompt) };
  assert.equal(trialPrompt(task), prompt);
  assert.throws(() => trialPrompt({ ...task, promptSha256: digest('changed') }), /prompt/i);
});

test('counterbalance the arms without selecting a result', () => {
  const arms = ['bare', 'previous', 'candidate'];
  const orders = Array.from({ length: 6 }, (_, i) => armOrder(arms, i));
  for (const order of orders) assert.deepEqual(order.toSorted(), arms.toSorted());
  for (const arm of arms) for (const i of [0, 1, 2]) assert.equal(orders.filter(row => row[i] === arm).length, 2);
});

test('a receipt cannot replace external correctness and a correct patch can exist without a receipt', () => {
  const base = { status: 'ok', tokens: 550, maxTokens: 800, usageComplete: true, terminal: true, governance: true, changed: true };
  assert.deepEqual(gradeOutcome({ ...base, raw: true }), { solved: true, joint: true });
  for (const change of [{ raw: false }, { usageComplete: false }, { tokens: 801 }, { changed: false }, { status: 'provider-error' }]) {
    assert.deepEqual(gradeOutcome({ ...base, raw: true, ...change }), { solved: false, joint: false });
  }
  for (const change of [{ terminal: false }, { governance: false }, { terminal: false, status: 'budget' }]) {
    assert.deepEqual(gradeOutcome({ ...base, raw: true, ...change }), { solved: true, joint: false });
  }
});
