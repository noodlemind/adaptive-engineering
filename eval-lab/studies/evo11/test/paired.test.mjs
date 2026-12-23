import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armOrder, gradeOutcome, trialPrompt, checkReceipt } from '../study.mjs';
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
  const base = { status: 'ok', tokens: 550, maxTokens: 800, usageComplete: true, terminal: true, validated: true, governance: true, changed: true };
  assert.deepEqual(gradeOutcome({ ...base, raw: true }), { solved: true, joint: true });
  for (const change of [{ raw: false }, { usageComplete: false }, { tokens: 801 }, { changed: false }, { status: 'provider-error' }, { status: 'budget', reason: 'time' }]) {
    assert.deepEqual(gradeOutcome({ ...base, raw: true, ...change }), { solved: false, joint: false });
  }
  for (const change of [{ terminal: false }, { validated: false }, { governance: false }, { terminal: false, status: 'budget' }]) {
    assert.deepEqual(gradeOutcome({ ...base, raw: true, ...change }), { solved: true, joint: false });
  }
});

test('match the observed current completion hash to the actual finish result even after subsequent edits', async () => {
  const record = 'b'.repeat(64);
  const file = '/ae-state/projects/repo/plans/request.md';
  const steps = ['implement', 'finish'].map((deliveryStep, id) => ({ id, deliveryStep, exitCode: 0 }));
  const events = [{ path: file }, { completed: { completion: record } }].map((obj, toolCallId) => ({
    type: 'tool_execution_end', toolCallId, result: { content: [{ type: 'text', text: JSON.stringify(obj) }] },
  }));
  const current = async plan => {
    assert.equal(plan, file);
    return { pass: true, record };
  };
  assert.deepEqual(await checkReceipt(steps, events, current), { terminal: true, validated: true, record });
  for (const status of [{ pass: false, record }, { pass: true }, { pass: true, record: 'c'.repeat(64) }]) {
    assert.equal((await checkReceipt(steps, events, async () => status)).validated, false);
  }
  assert.equal((await checkReceipt(steps, [], current)).validated, false);
  assert.deepEqual(await checkReceipt(steps.slice(0, 1), events, current), { terminal: false, validated: false });
});
