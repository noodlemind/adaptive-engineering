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

test('selective Pi keeps only the four delivery tools direct in a fresh sandbox profile', async () => {
  const [arm] = benchmarkArms({ arms: 'ae-pi-selective', driver: 'pi' });
  assert.equal(arm.piDirect, true);
  assert.throws(() => benchmarkArms({ arms: arm.id, driver: 'other' }), /requires Pi/);
  let config;
  const tools = ['ae_review_prepare', 'ae_finish', 'ae_plan_new', 'ae_orient'];
  const server = { name: 'ae', scope: 'global', exposure: 'deferred', state: 'connected', enabled: true, tools: [...tools, 'ae_plan_update'] };
  const sandbox = { async runCommand({ cmd, args }) {
    if (cmd === 'node') {
      config = JSON.parse(args.at(-1)).mcpServers.ae;
      assert.match(args.join(' '), /wx/);
      return { exitCode: 0 };
    }
    assert.deepEqual([cmd, ...args], ['pi', 'mcp', 'list', '--json']);
    return { exitCode: 0, stdout: JSON.stringify({ servers: [server] }) };
  } };
  const result = await connectSandboxPi(sandbox, '/project space', arm);
  assert.equal(result.connected, true);
  assert.equal(config.exposure, 'deferred');
  assert.deepEqual(config.args, ['mcp', 'serve', '--workspace', '/project space', '--ae-home', '/ae-state']);
  assert.deepEqual(config.toolExposure, Object.fromEntries(tools.map(name => [name, 'direct'])));
  assert.deepEqual(result.toolExposure, config.toolExposure);
  server.exposure = 'direct';
  assert.equal((await connectSandboxPi(sandbox, '/project space', arm)).connected, false);
});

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
  assert.ok(good(parse(orient, events('mcp__ae__ae_begin', { step: 'implement', started: true, gate: { pass: true } }), finish)));
  assert.equal(good(parse(orient, events('mcp__ae__ae_begin', { step: 'implement', started: true, gate: { pass: false } }), finish)), false);
  assert.equal(good(parse(orient, events('mcp__ae__ae_plan_new', { gate: { pass: false } }, { start: true }), finish)), false);
  assert.equal(good(parse(orient, start, events('mcp__other__ae_finish', done))), false);
  assert.equal(good(parse(orient, start, events('mcp__ae__ae_finish', done, {}, true))), false);
  assert.equal(good(parse(orient, start, finish.slice(0, 1))), false);
});
