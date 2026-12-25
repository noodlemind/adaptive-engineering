import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { packageRoot, tempDir } from './helpers/index.mjs';
import { initGit } from './helpers/cli-fixtures.mjs';
import { approveProject } from '../lib/trust.mjs';
import { checkoutRuntimeDir } from '../lib/project-layout.mjs';
import { harnessControlCommand } from '../corpus/hooks/lib/tool-payload.mjs';

test('guided delivery maps only the bounded forms to their underlying host operations', t => {
  const { workspace } = fixture(t);
  const operation = args => harnessControlCommand(['ae', ...args], workspace);
  assert.equal(operation(['begin', '--query', 'Handle flags']), 'orient');
  assert.equal(operation(['begin', '--file', '-']), 'plan-new');
  assert.equal(operation(['finish', '--file', '-']), 'review');
  assert.equal(operation(['begin', '--query', 'x', '--file', '-']), null);
  assert.equal(operation(['begin', '--file', 'some-file']), null);
  assert.equal(operation(['finish', '--file', '-', '--unknown']), null);
});

function fixture(t, { approved = true } = {}) {
  const root = fs.realpathSync.native(tempDir('ae-copilot-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product');
  const home = path.join(root, 'state');
  const copilotHome = path.join(root, 'copilot');
  const policy = path.join(workspace, '.ae-project');
  const cwd = workspace;
  fs.mkdirSync(policy, { recursive: true });
  fs.writeFileSync(path.join(policy, 'policy.yaml'), 'version: 1\nenforcement: enforce\n');
  fs.writeFileSync(path.join(policy, 'checks.yaml'), 'version: 1\nchecks:\n  behavior:\n    command: ["node", "--version"]\n');
  fs.writeFileSync(path.join(workspace, 'example.txt'), 'before\n');
  if (approved) assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const sessionId = 'copilot-task';
  let timestamp = Date.now();
  function run(relative, args = [], input) {
    const result = spawnSync(process.execPath, [path.join(packageRoot, relative), ...args], {
      cwd, input: input === undefined ? undefined : JSON.stringify(input),
      env: { ...process.env, AE_HOME: home, HARNESS_HOME: home, COPILOT_HOME: copilotHome },
      encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message || result.stdout);
    return JSON.parse(result.stdout);
  }
  const prompt = (overrides = {}) => run('corpus/hooks/observe-user-intent.mjs', [], {
    cwd, sessionId, timestamp: ++timestamp, prompt: 'Implement acceptance criteria for the product.', ...overrides,
  });
  const pre = (toolName, toolArgs, overrides = {}) => run('corpus/hooks/require-plan-gate.mjs', [], {
    cwd, sessionId, timestamp: ++timestamp, toolName, toolArgs, ...overrides,
  });
  const preOrient = (deliver, caller = sessionId) => pre('mcp_ae_ae_orient', { deliver }, { sessionId: caller });
  const post = (toolName, toolArgs, result, overrides = {}) => run('corpus/hooks/record-successful-edit.mjs', [], {
    cwd, sessionId, timestamp: ++timestamp, toolName, toolArgs,
    toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(result) }, ...overrides,
  });
  const failed = (toolName, toolArgs) => run('corpus/hooks/observe-delivery-failure.mjs', [], {
    cwd, sessionId, timestamp: ++timestamp, toolName, toolArgs, error: 'The tool did not finish.',
  });
  const failedBoth = (toolName, toolArgs) => {
    run('corpus/hooks/record-successful-edit.mjs', [], {
      cwd, sessionId, timestamp: ++timestamp, hook_event_name: 'PostToolUseFailure', toolName, toolArgs, error: 'The tool did not finish.',
    });
    run('corpus/hooks/observe-delivery-failure.mjs', [], {
      cwd, sessionId, timestamp: ++timestamp, hook_event_name: 'PostToolUseFailure', toolName, toolArgs, error: 'The tool did not finish.',
    });
  };
  const orient = (...options) => {
    const deliver = options.includes('--deliver') && !options.includes('--dry-run');
    const plan = options.includes('--plan') ? options[options.indexOf('--plan') + 1] : undefined;
    const args = { deliver, ...(plan ? { plan } : {}) };
    pre('mcp_ae_ae_orient', args);
    const result = run('bin/ae.mjs', ['orient', '--read', '--context-version', '2',
      '--workspace', workspace, '--query', 'Acceptance criteria for the product', '--json', '--no-events', ...options]);
    post('mcp_ae_ae_orient', args, result);
    return result;
  };
  const planDecision = input => ({ version: 1, format: 'full', status: 'open', goal: 'Deliver acceptance criteria for the product', acceptance: ['Update the example'], scope: ['example.txt'], check: 'behavior', ...input });
  const createPlan = ({ deferResult = false, input = {}, event = {} } = {}) => {
    const decision = planDecision(input);
    pre('mcp_ae_ae_plan_new', { decision }, event);
    const result = run('bin/ae.mjs', ['plan-new', '--file', '-', '--workspace', workspace, '--json', '--no-events'], decision);
    assert.equal(result.created, true);
    const finish = () => post('mcp_ae_ae_plan_new', { decision }, result, event);
    if (!deferResult) finish();
    return { ...result, finish, decision };
  };
  const stop = (overrides = {}) => run('corpus/hooks/require-verification.mjs', [], {
    cwd, sessionId, hookEventName: 'agentStop', ...overrides,
  });
  return { workspace, home, copilotHome, prompt, pre, post, run, preOrient, orient, planDecision, createPlan, stop, failed, failedBoth };
}

test('a focused MCP start continues the gated work without asking for a second plan', t => {
  const f = fixture(t);
  initGit(f.workspace);
  f.prompt();
  f.orient('--deliver');
  const args = { goal: 'Update the example', acceptance: ['Change the text'], constraints: ['Keep the file name'], scope: ['example.txt'], check: 'behavior' };
  const tool = 'mcp_ae_ae_begin';
  f.pre(tool, args);
  const result = f.run('bin/ae.mjs', ['begin', '--file', '-', '--workspace', f.workspace, '--json', '--no-events'], { version: 1, format: 'short', ...args });
  assert.equal(result.gate.pass, true);
  f.post(tool, args, result);
  const next = f.stop();
  assert.equal(next.decision, 'block');
  assert.match(next.reason, /unfinished AE plan task/i);
  assert.equal(f.stop().decision, undefined);
});

test('explicit Deliver can continue from intake and then from a persisted plan, bounded on unchanged work', t => {
  const f = fixture(t);
  f.orient('--deliver', '--dry-run');
  assert.equal(f.stop().decision, undefined);
  f.prompt();
  f.orient('--deliver');
  assert.equal(f.stop({ stopReason: 'cancelled' }).decision, undefined);
  const first = f.stop();
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /persist.*plan/i);
  // Re-orientation in the same request cannot reset a no-progress retry.
  f.orient('--deliver');
  assert.equal(f.stop().decision, undefined);

  assert.equal(f.createPlan().workflow.plan?.status, 'open');
  const next = f.stop();
  assert.equal(next.decision, 'block');
  assert.match(next.reason, /start decision/i);
  assert.equal(f.stop().decision, undefined);
});

test('invalid Stop identity blocks Deliver continuation', t => {
  const f = fixture(t);
  f.prompt();
  f.orient('--deliver');
  assert.equal(f.stop().decision, 'block');
  const conflict = f.stop({ sessionId: 'alpha', conversation_id: 'beta' });
  assert.equal(conflict.decision, 'block');
  assert.match(conflict.reason || '', /host session identity is invalid/);
  assert.doesNotMatch(conflict.reason || '', /ae verify|ae compound|ae plan-update/);
  const whitespace = f.stop({ sessionId: '   ' });
  assert.equal(whitespace.decision, 'block');
  assert.doesNotMatch(whitespace.reason || '', /ae verify|ae compound|ae plan-update/);
  const retry = f.stop({ sessionId: 'alpha', conversation_id: 'beta', stop_hook_active: true });
  assert.notEqual(retry.decision, 'block');
  assert.match(retry.systemMessage || '', /host session identity is invalid/);
});

test('invalid Stop identity is reported before an unreadable session', t => {
  const f = fixture(t);
  const sessionPath = path.join(checkoutRuntimeDir(f.workspace, { home: f.home }), 'session.json');
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, '{');
  const conflict = f.stop({ sessionId: 'alpha', conversation_id: 'beta' });
  assert.equal(conflict.decision, 'block');
  assert.match(conflict.reason || '', /host session identity is invalid/);
  assert.doesNotMatch(conflict.reason || '', /session is unreadable|ae verify|ae compound|ae plan-update/);
});

test('read-only turns, another chat, and a newer request do not inherit Deliver continuation', t => {
  const f = fixture(t);
  f.prompt();
  f.orient();
  assert.equal(f.stop().decision, undefined);
  f.preOrient(true);
  f.prompt({ sessionId: 'different-chat', prompt: 'Read-only question in another chat.' });
  f.preOrient(false, 'different-chat');
  assert.equal(f.stop({ sessionId: 'different-chat' }).decision, undefined);
  assert.equal(f.stop().decision, 'block');
  f.prompt({ prompt: 'Give me read-only status.' });
  assert.equal(f.stop().decision, undefined);
});

test('a heuristic orientation candidate stays unbound until explicitly selected', t => {
  const f = fixture(t);
  const unrelated = f.createPlan({ input: { goal: 'Wait for legal copy', status: 'needs-info' } });
  f.prompt();
  assert.equal(f.orient('--deliver').workflow.plan?.path, unrelated.path);
  assert.match(f.stop().reason || '', /persist.*plan/i);

  f.prompt({ prompt: 'Resume the saved work.' });
  const selected = f.createPlan();
  f.orient('--deliver', '--plan', selected.path);
  assert.match(f.stop().reason || '', /start decision/i);
});

for (const event of [{ toolCallId: 'earlier-call' }, {}]) {
  test(`a late plan result stays with its original prompt ${event.toolCallId ? 'with' : 'without'} a host call ID`, t => {
    const f = fixture(t);
    f.prompt();
    f.preOrient(true);
    const previous = f.createPlan({ deferResult: true, event });

    f.prompt({ prompt: 'Work on a different task.' });
    f.preOrient(true);
    previous.finish();

    assert.match(f.stop().reason || '', /persist.*plan/i);
  });
}

test('overlapping identical calls without a host ID do not transfer a plan to another prompt', t => {
  const f = fixture(t);
  f.prompt();
  f.preOrient(true);
  const previous = f.createPlan({ deferResult: true });

  f.prompt({ prompt: 'Begin a new Deliver request.' });
  f.preOrient(true);
  f.pre('mcp_ae_ae_plan_new', { decision: previous.decision });
  previous.finish();

  assert.match(f.stop().reason || '', /persist.*plan/i);
});

test('a delayed result cannot replace a newer plan selection in the same prompt', t => {
  const f = fixture(t);
  f.prompt();
  f.preOrient(true);
  const earlier = f.createPlan({ deferResult: true });
  f.createPlan({ input: { goal: 'Wait for the required product decision', status: 'needs-info' } });
  earlier.finish();
  assert.equal(f.stop().decision, undefined);
});

test('an observed failure releases an anonymous invocation for an identical retry', t => {
  const f = fixture(t);
  f.prompt();
  f.preOrient(true);
  const input = { status: 'needs-info' };
  const toolArgs = { decision: f.planDecision(input) };
  f.pre('mcp_ae_ae_plan_new', toolArgs);
  f.failed('mcp_ae_ae_plan_new', toolArgs);
  f.createPlan({ input });
  assert.equal(f.stop().decision, undefined);
});

test('both PostToolUseFailure hooks cannot let a later prompt inherit an overlapping plan result', t => {
  const control = fixture(t);
  control.prompt();
  control.preOrient(true);
  const controlPlan = control.createPlan({ deferResult: true });
  control.prompt({ prompt: 'Begin a new Deliver request.' });
  control.preOrient(true);
  control.pre('mcp_ae_ae_plan_new', { decision: controlPlan.decision });
  control.failed('mcp_ae_ae_plan_new', { decision: controlPlan.decision });
  control.prompt({ prompt: 'A third Deliver request.' });
  control.preOrient(true);
  control.pre('mcp_ae_ae_plan_new', { decision: controlPlan.decision });
  controlPlan.finish();
  const unbound = control.stop().reason || '';
  assert.match(unbound, /persist the plan via its create action/i);
  assert.doesNotMatch(unbound, /from its persisted AE plan/);

  const f = fixture(t);
  f.prompt();
  f.preOrient(true);
  const previous = f.createPlan({ deferResult: true });
  f.prompt({ prompt: 'Begin a new Deliver request.' });
  f.preOrient(true);
  f.pre('mcp_ae_ae_plan_new', { decision: previous.decision });
  f.failedBoth('mcp_ae_ae_plan_new', { decision: previous.decision });
  f.prompt({ prompt: 'A third Deliver request.' });
  f.preOrient(true);
  f.pre('mcp_ae_ae_plan_new', { decision: previous.decision });
  previous.finish();
  const inherited = f.stop().reason || '';
  assert.match(inherited, /persist the plan via its create action/i);
  assert.doesNotMatch(inherited, /from its persisted AE plan/);
});

test('the first required human approval can end the turn and the next Deliver can continue once approved', t => {
  const f = fixture(t, { approved: false });
  f.prompt();
  f.orient('--deliver');
  assert.equal(f.stop().decision, undefined);
  assert.equal(approveProject(f).trusted, true);
  f.prompt();
  f.orient('--deliver');
  assert.equal(f.stop().decision, 'block');
});
