import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmarkArms, connectSandboxPi } from '../benchmarks/arms.mjs';
import { evaluateGovernance } from '../deliver/scorer.mjs';
import { parsePiJsonlEvents } from '../drivers/pi.mjs';

test('native Pi is an explicit arm, distinct from workspace attachment and bare control', () => {
  assert.deepEqual(benchmarkArms({ arms: 'bare,ae-both', driver: 'pi' }).map(a => a.piDirect), [false, false]);
  assert.equal(benchmarkArms({ arms: 'ae-pi-direct', driver: 'pi' })[0].piDirect, true);
  assert.throws(() => benchmarkArms({ arms: 'ae-pi-direct', driver: 'opencode' }), /requires Pi/);
  assert.throws(() => benchmarkArms({ arms: 'ae-default', driver: 'pi' }), /Unknown arm/);
});

test('a disposable Pi host must expose the actual delivery tools before a direct trial runs', async () => {
  const calls = [];
  const server = { name: 'ae', exposure: 'direct', state: 'connected', enabled: true,
    tools: ['ae_finish', 'ae_plan_new', 'ae_review_prepare', 'ae_orient'] };
  const sandbox = { async runCommand({ cmd, args, cwd }) {
    calls.push([cmd, ...args]);
    assert.equal(cwd, '/');
    return { exitCode: 0, stdout: JSON.stringify({ servers: [server] }) };
  } };
  const result = await connectSandboxPi(sandbox, '/project space');
  assert.ok(result.connected);
  assert.deepEqual(calls[0], ['pi', 'mcp', 'add', 'ae', '--exposure', 'direct', '--', 'ae', 'mcp', 'serve',
    '--workspace', '/project space', '--ae-home', '/ae-state']);
  assert.deepEqual(calls[1], ['pi', 'mcp', 'list', '--json']);
  server.exposure = 'codemode';
  assert.equal((await connectSandboxPi(sandbox)).connected, false);
  server.exposure = 'direct';
  server.tools.pop();
  assert.equal((await connectSandboxPi(sandbox)).connected, false);
  sandbox.runCommand = async () => ({ exitCode: 1, stdout: 'unavailable' });
  assert.equal((await connectSandboxPi(sandbox)).connected, false);
});

function events(name, data, args = {}, failed = false) {
  return [
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', name, id: name, arguments: args }] } },
    { type: 'tool_execution_end', toolCallId: name, isError: failed, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } },
  ];
}

test('Pi MCP calls retain their server namespace and need actual start and completion results', () => {
  const orient = events('mcp__ae__ae_orient', { contextVersion: 2 });
  const start = events('mcp__ae__ae_plan_new', { started: true, gate: { pass: true } }, { start: true });
  const done = { status: 'ok', terminal: true, completed: { ok: true }, verify: { outcome: 'passed' }, compound: { pass: true } };
  const finish = events('mcp__ae__ae_finish', done);
  const parse = (...parts) => parsePiJsonlEvents(parts.flat().map(e => JSON.stringify(e)).join('\n')).aeCalls;
  const good = calls => evaluateGovernance({ arm: 'ae-pi-direct', aeCalls: calls, profile: 'benchmark' }).passed;
  const calls = parse(orient, start, finish);
  assert.deepEqual(calls.map(c => c.command), ['ae_orient', 'ae_plan_new', 'ae_finish']);
  assert.ok(calls.every(c => c.kind === 'mcp' && c.nativeTool === 'mcp__ae__' + c.command));
  assert.ok(good(calls));
  assert.equal(good(parse(orient, events('mcp__ae__ae_plan_new', { gate: { pass: false } }, { start: true }), finish)), false);
  assert.equal(good(parse(orient, start, events('mcp__other__ae_finish', done))), false);
  assert.equal(good(parse(orient, start, events('mcp__ae__ae_finish', done, {}, true))), false);
  assert.equal(good(parse(orient, start, finish.slice(0, 1))), false);
});
