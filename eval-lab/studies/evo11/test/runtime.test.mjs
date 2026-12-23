import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createBudget, startPi, cleanEvent, expectedTools } from '../runtime.mjs';
import { runSingleInstance } from '../../../benchmarks/swebench/run.mjs';
import { runSingleWorkbuddyTask } from '../../../benchmarks/workbuddy/run.mjs';

test('preparing a sandbox for a paired comparison cannot fall through to model login or grading', async t => {
  const tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared-'));
  t.after(() => fs.rmSync(tasksRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tasksRoot, 'task/environment'), { recursive: true });
  fs.writeFileSync(path.join(tasksRoot, 'task/instruction.md'), 'Test');
  fs.writeFileSync(path.join(tasksRoot, 'task/environment/workspace.tar.gz'), 'placeholder');
  for (const suite of [runSingleInstance, runSingleWorkbuddyTask]) {
    const calls = [];
    const vm = {
      runCommand: async call => {
        calls.push(call);
        return { exitCode: 0, stdout: async () => '1', stderr: async () => '' };
      },
      stop: async () => { calls.push('stop'); },
      writeFiles: async files => { calls.push(files.map(f => f.path)); },
    };
    const prepared = async ({ sandbox }) => { assert.equal(sandbox, vm); return 'forked'; };
    const sdk = { Sandbox: { create: async () => vm } };
    const opts = { maxSeconds: 20, maxPassToPass: 50 };
    const instance = { repo: 'django/django', FAIL_TO_PASS: ['case'], PASS_TO_PASS: [], version: '4.1', base_commit: 'a'.repeat(40) };
    const args = { sdk, prepared, opts, instance, tasksRoot, taskMeta: { taskId: 'task' }, armDef: { attach: 'both' }, snapshotId: 'test' };
    assert.equal(await suite(args), 'forked');
    assert.equal(calls.at(-1), 'stop');
    assert.equal(calls.length, suite === runSingleInstance ? 2 : 3);
    assert.doesNotMatch(JSON.stringify(calls), /auth\.json|gold\.patch|test\.patch/);
  }
});

test('charge cache reads and writes once and refuse a call that cannot fit another request', () => {
  const ledger = createBudget({ maxTokens: 3000, maxTurns: 3 });
  const usage = { input: 100, output: 250, cacheRead: 250, cacheWrite: 100, totalTokens: 700 };
  assert.equal(ledger.canRequest(), true);
  ledger.charge(usage);
  assert.equal(ledger.total, 700);
  assert.equal(ledger.turns, 1);
  assert.equal(ledger.canRequest(), true);
  ledger.charge({ ...usage, totalTokens: 1500, input: 900 });
  assert.equal(ledger.canRequest(), false);
  assert.equal(ledger.reason, 'token-reserve');
  assert.equal(ledger.total, 2200);
});

test('charge the crossing response, stop at a turn limit, and never treat missing telemetry as free', () => {
  const usage = { input: 100, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 300 };
  for (const [maxTokens, maxTurns, reason] of [[250, 2, 'tokens'], [5000, 1, 'turns']]) {
    const ledger = createBudget({ maxTokens, maxTurns });
    ledger.charge(usage);
    assert.equal(ledger.canRequest(), false);
    assert.equal(ledger.reason, reason);
    assert.equal(ledger.total, 300);
  }
  for (const bad of [null, {}, { ...usage, input: -1 }, { ...usage, totalTokens: 0 }, { ...usage, output: null }]) {
    const ledger = createBudget({ maxTokens: 5000, maxTurns: 3 });
    ledger.charge(bad);
    assert.equal(ledger.reason, 'missing-usage');
    assert.equal(ledger.canRequest(), false);
  }
});

test('never persist hidden reasoning or request metadata in the solver log', () => {
  const event = cleanEvent({ type: 'message_end', message: {
    role: 'assistant', provider: 'github-copilot', usage: { totalTokens: 100 },
    content: [{ type: 'thinking', thinking: 'ignored' }, { type: 'text', text: 'answer', signature: 'ignored' }],
    headers: { unknown: 'ignored' },
  } });
  assert.doesNotMatch(JSON.stringify(event), /ignored/);
  assert.equal(event.message.content[0].text, 'answer');
});

test('Pi selectable tools are sandbox implementations and get only the project attachment', async t => {
  const calls = [];
  const runtime = await startPi({
    remote: async payload => { calls.push(payload); return { content: [{ type: 'text', text: 'from vm' }] }; },
    model: 'gpt-6-luna', projectContext: 'Project marker 4839', mcp: false,
    maxTokens: 40000, maxTurns: 10,
  });
  t.after(() => runtime.close());
  const { session } = runtime;
  assert.deepEqual(session.getActiveToolNames().sort(), ['bash', 'edit', 'read', 'write']);
  assert.deepEqual(expectedTools(false), session.getActiveToolNames().sort());
  assert.equal(expectedTools(true).length, 9);
  assert.deepEqual(expectedTools('focused'), expectedTools(true)
    .map(name => name.replace('ae_plan_new', 'ae_begin')).sort());
  assert.deepEqual(expectedTools('direct'), expectedTools('focused').filter(tool => tool !== 'tool_search'));
  assert.match(session.systemPrompt, /Project marker 4839/);
  for (const tool of session.agent.state.tools) {
    const res = await tool.execute('probe', { path: '/workspace/not-local' });
    assert.equal(res.content[0].text, 'from vm');
  }
  assert.deepEqual(calls.map(c => c.name).sort(), ['bash', 'edit', 'read', 'write']);
});
