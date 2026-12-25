import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateGovernance } from '../deliver/scorer.mjs';
import { parsePiJsonlEvents } from '../drivers/pi.mjs';

function trace(entries) {
  const text = entries.flatMap(([command, output, isError], i) => [
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: String(i), name: 'bash', arguments: { command } }] } },
    { type: 'tool_execution_end', toolCallId: String(i), isError, result: { content: [{ type: 'text', text: JSON.stringify(output) }] } },
  ]).map(row => JSON.stringify(row)).join('\n');
  return evaluateGovernance({ arm: 'ae-both', aeCalls: parsePiJsonlEvents(text).aeCalls });
}

test('delivery commands count only with ordered, successful tool results including the actual gate and terminal receipt', () => {
  const orient = ['ae begin --query "solve; inspect"', { step: 'orient', sources: ['x'.repeat(800)] }];
  const start = ["ae begin --file - <<'EOF'\n{}\nEOF", { step: 'implement', gate: { pass: true }, started: true }];
  const finish = ['ae finish --file -', { status: 'ok', terminal: true, verify: { outcome: 'passed' }, compound: { pass: true }, completed: { ok: true } }];
  assert.equal(trace([orient, start, finish]).flags.completed, true);
  for (const calls of [
    [start, finish], [orient, finish], [orient, start, [finish[0], {}]],
    [orient, start, [finish[0], { ...finish[1], terminal: false }]],
    [orient, start, [...finish, true]], [orient, start, ['ae finish --file - --dry-run', finish[1]]],
    [[orient[0] + ' | head', orient[1]], start, finish],
    [orient, [start[0], { ...start[1], gate: { pass: false } }], finish],
    [orient, start, [finish[0] + ' || true', finish[1]]],
  ]) assert.equal(trace(calls).passed, false, JSON.stringify(calls));
});
