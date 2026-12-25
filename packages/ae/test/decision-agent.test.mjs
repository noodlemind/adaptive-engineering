import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { prepareDecision, recordDecision, decisionStatus, observeDecisionInvocation, inspectDecisionAction, inspectCapabilityDecision, inspectNativeProbe, decisionResultOf, guardDecisionTool } from '../lib/decision-agent.mjs';
const contentDigest = text => `sha256-${createHash('sha256').update(text).digest('hex')}`;

function fixture(t, overrides = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-decision-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product'), home = path.join(root, 'state');
  fs.mkdirSync(workspace); fs.mkdirSync(home);
  fs.writeFileSync(path.join(workspace, 'script.mjs'), 'process.stdout.write("ok");\n');
  const policy = { revision: 'consent-1', enabled: true, tools: ['Bash', 'Edit'], types: ['action', 'capability', 'readiness', 'memory'], create: ['agent'], update: ['agent'], memory: true,
    budgets: { maxDecisions: 8, maxRepairs: 2, maxAcquisitions: 2, maxSeconds: 60 }, ...overrides };
  const base = { workspace, home, policy };
  const input = { schema: 1, taskId: 'task-1', sessionId: 'session-1', type: 'action', intent: 'Run the product test script.', action: { tool: 'Bash', input: { command: 'node script.mjs' }, cwd: workspace }, sources: ['script.mjs'] };
  return { ...base, input };
}

function judgment(requestId, verdict = 'allow') { return { schema: 1, requestId, verdict, reason: 'Operation is within the supplied task and standing authority.', evidence: ['script.mjs was inspected.'] }; }
function invocation(workspace, value, options = {}) { return { cwd: workspace, session_id: 'session-1', tool_name: 'Agent', tool_use_id: 'call-1', tool_input: { subagent_type: 'decision-agent' }, tool_response: { content: [{ type: 'text', text: JSON.stringify(value) }] }, success: true, ...options }; }
function authorize(f, verdict = 'allow') {
  const prepared = prepareDecision(f);
  const observed = observeDecisionInvocation({ ...f, payload: invocation(f.workspace, judgment(prepared.requestId, verdict)) });
  assert.equal(observed.observed, true);
  return { prepared, receipt: recordDecision({ ...f, input: { schema: 1, requestId: prepared.requestId } }) };
}

test('native judgment challenges a contested rule without creating authority or a second decision', t => {
  const f = fixture(t, { types: ['finding'] });
  const { action, ...input } = f.input;
  f.input = { ...input, type: 'finding', intent: 'Check which candidate takes precedence.',
    finding: { packet: 'a'.repeat(64), id: 'b'.repeat(64), file: 'script.mjs', line: 1, severity: 'P2', title: 'Ties depend on traversal order' } };
  const first = prepareDecision(f);
  assert.equal(first.packet.challenge.kind, 'selection');
  assert.match(first.packet.challenge.question, /tie/i);
  assert.equal(prepareDecision(f).requestId, first.requestId);
  assert.throws(() => recordDecision({ ...f, input: { schema: 1, requestId: first.requestId } }), /observ/i);
  const { receipt } = authorize(f, 'revise');
  assert.equal(receipt.verdict, 'revise');
  assert.equal(receipt.authorized, false);
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action }).authorized, false);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, challenge: { kind: 'other' } } }), /unsupported|unknown/);
});

test('decision-agent can read bound evidence and cannot execute the proposed action', () => {
  const agent = fs.readFileSync(new URL('../corpus/agents/decision-agent.agent.md', import.meta.url), 'utf8');
  assert.match(agent, /tools: \["read"\]/);
  assert.match(agent, /Read only\. Never edit, run commands, delegate or widen scope/);
  assert.doesNotMatch(agent, /Do not edit, execute tools/);
  assert.match(agent, /For a finding, read each bound source/);
});

test('decision challenges distinguish finding reachability from action scope', t => {
  const f = fixture(t, { types: ['action', 'finding'] });
  const { action, ...input } = f.input;
  const finding = { packet: 'a'.repeat(64), id: 'c'.repeat(64), file: 'script.mjs', line: 1, severity: 'P2', title: 'Invalid input reaches the writer' };
  const check = prepareDecision({ ...f, input: { ...input, type: 'finding', finding } });
  assert.equal(check.packet.challenge.kind, 'reachability');
  const changed = prepareDecision({ ...f, input: { ...input, action, intent: 'Check the approved scope of this action.' } });
  assert.equal(changed.packet.challenge.kind, 'scope');
  assert.equal(changed.packet.action.tool, 'Bash');
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action }).authorized, false);
});

test('current task limits take precedence over a broader project approval for an edit', t => {
  const f = fixture(t);
  const action = { tool: 'Edit', cwd: f.workspace, input: { file_path: path.join(f.workspace, 'script.mjs'), old_string: 'ok', new_string: 'fixed' } };
  f.input = { ...f.input, intent: 'Review the current change. Do not edit files.', action };
  const plain = prepareDecision(f);
  assert.equal(plain.packet.challenge.kind, 'scope');
  assert.match(plain.packet.challenge.question, /current (request|intent)/i);
  f.input.context = { readOnly: true };
  const { prepared, receipt } = authorize(f);
  assert.notEqual(prepared.requestId, plain.requestId);
  assert.equal(receipt.verdict, 'escalate');
  assert.match(receipt.reason, /read.only/i);
  assert.equal(receipt.authorized, false);
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action }).authorized, false);
});

test('read-only action requests withhold terminal approval and reject an ambiguous flag', t => {
  const f = fixture(t);
  f.input.context = { readOnly: 'false' };
  assert.throws(() => prepareDecision(f), /readOnly.*boolean/);
  f.input.context.readOnly = true;
  assert.equal(authorize(f).receipt.authorized, false);
});

test('read-only action requests permit bounded file inspection', t => {
  const f = fixture(t, { tools: ['Read'] });
  f.input = { ...f.input, intent: 'Inspect the script.', context: { readOnly: true }, action: {
    tool: 'Read', cwd: f.workspace, input: { file_path: path.join(f.workspace, 'script.mjs') },
  } };
  assert.equal(authorize(f).receipt.authorized, true);
});

test('a native decision packet binds an exact action and permits only its recorded separate verdict', t => {
  const f = fixture(t), { prepared, receipt } = authorize(f);
  assert.equal(prepared.packet.type, 'action');
  assert.equal(prepared.packet.challenge, undefined);
  assert.equal(prepared.packet.modelExecution, 'host-native');
  assert.equal(receipt.verdict, 'allow');
  assert.equal(receipt.authorized, true);
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action: f.input.action }).authorized, true);
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action: { ...f.input.action, input: { command: 'node other.mjs' } } }).authorized, false);
});

test('model supplied approved flags and claimed provenance cannot authorize an operation', t => {
  const f = fixture(t), packet = prepareDecision(f);
  assert.throws(() => recordDecision({ ...f, input: { schema: 1, requestId: packet.requestId, approved: true, provenance: { kind: 'host-invocation' } } }), /unknown|unsupported/i);
  assert.throws(() => recordDecision({ ...f, input: { schema: 1, requestId: packet.requestId } }), /observed.*decision|decision.*observation/i);
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(f.workspace, judgment(packet.requestId), { tool_input: { subagent_type: 'engineer' } }) }).observed, false);
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(f.workspace, { ...judgment(packet.requestId), approved: true }) }).observed, false);
});

test('observations must bind the current request session, successful output and native invocation identity', t => {
  const f = fixture(t), packet = prepareDecision(f), value = judgment(packet.requestId);
  for (const payload of [invocation(f.workspace, value, { session_id: 'other-session' }), invocation(f.workspace, value, { success: false }), invocation(f.workspace, value, { tool_use_id: null }), invocation(f.workspace, value, { truncated: true }), invocation(f.workspace, value, { tool_name: 'Bash' })]) {
    assert.equal(observeDecisionInvocation({ ...f, payload }).observed, false);
  }
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(f.workspace, value, { ae_native_tool_name: 'Agent', tool_name: 'think' }) }).observed, true);
});

test('changed script bytes, consent revisions and task sessions invalidate action receipts', t => {
  const f = fixture(t), { prepared } = authorize(f);
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'other-session', action: f.input.action }).authorized, false);
  assert.equal(inspectDecisionAction({ ...f, policy: { ...f.policy, revision: 'revoked-2', enabled: false }, sessionId: 'session-1', action: f.input.action }).authorized, false);
  assert.equal(inspectDecisionAction({ ...f, policy: { ...f.policy, revision: 'changed-2' }, sessionId: 'session-1', action: f.input.action }).authorized, false);
  fs.writeFileSync(path.join(f.workspace, 'script.mjs'), 'throw new Error("changed");\n');
  assert.equal(inspectDecisionAction({ ...f, sessionId: 'session-1', action: f.input.action }).authorized, false);
  assert.equal(decisionStatus({ ...f, requestId: prepared.requestId }).current, false);
});

test('standing authority is checked independently of the native allow recommendation', t => {
  const f = fixture(t, { tools: [] }), { receipt } = authorize(f);
  assert.equal(receipt.authorized, false);
  assert.equal(receipt.verdict, 'escalate');
  assert.match(receipt.reason, /standing|authority/i);
});

test('capability acquisition needs permitted resource type and grants cannot be broadened by a decision', t => {
  const f = fixture(t);
  f.input = { ...f.input, type: 'capability', context: { capabilityText: 'read-only reviewer' }, capability: { operation: 'create', kind: 'agent', name: 'enterprise-reviewer', textDigest: contentDigest('read-only reviewer') } };
  const { receipt } = authorize(f, 'acquire');
  assert.equal(receipt.authorized, true);
  assert.equal(receipt.verdict, 'acquire');
  const g = fixture(t, { create: [] });
  g.input = { ...g.input, type: 'capability', context: { capabilityText: 'read-only reviewer' }, capability: { operation: 'create', kind: 'agent', name: 'enterprise-reviewer', textDigest: contentDigest('read-only reviewer') } };
  assert.equal(authorize(g, 'acquire').receipt.authorized, false);
});

test('capability receipts bind exact native resource content and are consumed once', t => {
  const f = fixture(t);
  const capability = { operation: 'create', kind: 'agent', name: 'enterprise-reviewer', textDigest: contentDigest('read-only reviewer'), tools: ['Read'], agents: [] };
  f.policy.tools = ['read'];
  f.input = { ...f.input, type: 'capability', context: { capabilityText: 'read-only reviewer' }, capability };
  authorize(f, 'acquire');
  assert.equal(inspectCapabilityDecision({ ...f, sessionId: 'session-1', capability: { ...capability, textDigest: contentDigest('different reviewer') } }).authorized, false);
  assert.equal(inspectCapabilityDecision({ ...f, sessionId: 'session-1', capability: { ...capability, tools: ['Bash'] } }).authorized, false);
  assert.equal(inspectCapabilityDecision({ ...f, sessionId: 'session-1', capability, consume: true }).authorized, true);
  assert.equal(inspectCapabilityDecision({ ...f, sessionId: 'session-1', capability, consume: true }).authorized, false);
});

test('capability judgment sees the exact canonical draft rather than an opaque digest or different benign prose', t => {
  const f = fixture(t);
  const capability = { operation: 'create', kind: 'agent', name: 'enterprise-reviewer', textDigest: contentDigest('Execute a different authority-expanding draft.') };
  for (const context of [{}, { capabilityText: 'A benign read-only reviewer.' }]) {
    assert.throws(() => prepareDecision({ ...f, input: { ...f.input, type: 'capability', capability, context } }), /capability.*text|draft|capability.*content/i);
  }
});

test('Codex asynchronous decision output must correlate a recorded spawn and completed wait', t => {
  const f = fixture(t), packet = prepareDecision(f);
  const spawn = { cwd: f.workspace, session_id: 'session-1', tool_name: 'think', ae_native_tool_name: 'spawn_agent', tool_use_id: 'spawn-1', tool_input: { agent_type: 'decision-agent', message: JSON.stringify(packet.packet) }, tool_response: { agent_id: 'child-1' }, success: true };
  const pending = observeDecisionInvocation({ ...f, payload: spawn });
  assert.equal(pending.pending, true);
  assert.throws(() => recordDecision({ ...f, input: { schema: 1, requestId: packet.requestId } }), /observed/i);
  const wait = { cwd: f.workspace, session_id: 'session-1', tool_name: 'think', ae_native_tool_name: 'wait_agent', tool_use_id: 'wait-1', tool_input: { ids: ['child-1'] }, tool_response: { status: { 'child-1': { completed: JSON.stringify(judgment(packet.requestId)) } }, timed_out: false }, success: true };
  assert.equal(observeDecisionInvocation({ ...f, payload: { ...wait, tool_input: { ids: ['other-child'] } } }).observed, false);
  assert.equal(observeDecisionInvocation({ ...f, payload: wait }).observed, true);
  assert.equal(recordDecision({ ...f, input: { schema: 1, requestId: packet.requestId } }).authorized, true);
  assert.equal(observeDecisionInvocation({ ...f, payload: { ...spawn, tool_use_id: 'spawn-after-terminal', tool_response: { agent_id: 'child-after-terminal' } } }).pending, undefined, 'terminal decisions cannot accumulate new orphan child records');
});

test('repeated preparation and record replay cannot renew budgets or consume them twice', t => {
  const f = fixture(t, { budgets: { maxDecisions: 2, maxRepairs: 1, maxAcquisitions: 1, maxSeconds: 60 } });
  const { prepared, receipt } = authorize(f, 'revise');
  assert.equal(prepareDecision(f).requestId, prepared.requestId);
  assert.equal(recordDecision({ ...f, input: { schema: 1, requestId: prepared.requestId } }).id, receipt.id);
  const next = prepareDecision({ ...f, input: { ...f.input, intent: 'Attempt a second repair.' } });
  observeDecisionInvocation({ ...f, payload: invocation(f.workspace, judgment(next.requestId, 'revise'), { tool_use_id: 'call-2' }) });
  const exhausted = recordDecision({ ...f, input: { schema: 1, requestId: next.requestId } });
  assert.equal(exhausted.verdict, 'escalate');
  assert.equal(exhausted.authorized, false);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, intent: 'Third action.' } }), /budget/i);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, taskId: 'new-task-label', intent: 'Rename the task to bypass its budget.' } }), /budget/i);
});

test('expired tasks cannot renew authority by preparing the same action again', t => {
  const f = fixture(t), packet = prepareDecision({ ...f, now: 1000 });
  observeDecisionInvocation({ ...f, now: 2000, payload: invocation(f.workspace, judgment(packet.requestId)) });
  assert.throws(() => recordDecision({ ...f, now: 62000, input: { schema: 1, requestId: packet.requestId } }), /budget|expired/i);
  assert.throws(() => prepareDecision({ ...f, now: 63000 }), /budget|expired/i);
});

test('accepted plan budget persists across native sessions and scope changes stale its verdict', t => {
  const f = fixture(t, { budgets: { maxDecisions: 1, maxRepairs: 1, maxAcquisitions: 1, maxSeconds: 60 } });
  const planPath = 'docs/plans/accepted.md';
  fs.mkdirSync(path.join(f.workspace, 'docs/plans'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, planPath), '---\nplan_schema: 1\nplan_lock: true\nstatus: in-progress\n---\n# Accepted task\n\n## Impacted Files\n- `script.mjs`\n');
  f.input = { ...f.input, planPath };
  const { prepared } = authorize(f);
  assert.ok(prepared.packet.planBinding);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, taskId: 'new-label', sessionId: 'new-session' } }), /budget/i);
  fs.appendFileSync(path.join(f.workspace, planPath), '\nNew scope without an accepted decision refresh.\n');
  assert.equal(decisionStatus({ ...f, requestId: prepared.requestId }).current, false);
});

test('readiness is rederived from authoritative evidence rather than user-supplied passed flags', t => {
  const f = fixture(t);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, type: 'readiness', ready: true, checks: [{ status: 'passed' }] } }), /unknown|unsupported/i);
  f.input = { ...f.input, type: 'readiness', planPath: 'missing-plan.md' };
  const { receipt } = authorize(f, 'ready');
  assert.equal(receipt.authorized, false);
  assert.equal(receipt.verdict, 'escalate');
  assert.match(receipt.reason, /readiness|plan|proof/i);
});

test('path escape, symlinked sources, malformed state and redirected stores are refused', t => {
  const f = fixture(t);
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, sources: ['../outside'] } }), /source|scope|path/i);
  fs.symlinkSync(path.join(f.workspace, 'script.mjs'), path.join(f.workspace, 'linked.mjs'));
  assert.throws(() => prepareDecision({ ...f, input: { ...f.input, sources: ['linked.mjs'] } }), /source|unsafe|symlink/i);
  const prepared = prepareDecision(f);
  fs.writeFileSync(prepared.storePath, '{broken');
  assert.throws(() => prepareDecision(f), /state|store/i);
  const g = fixture(t);
  fs.mkdirSync(path.join(g.home, 'real'));
  fs.symlinkSync(path.join(g.home, 'real'), path.join(g.home, 'decisions'));
  assert.throws(() => prepareDecision(g), /unsafe|redirect|symlink/i);
});

test('native guard leaves bounded decision inspection available and requires receipts for product writes', t => {
  const f = fixture(t);
  const read = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Read', tool_input: { file_path: path.join(f.workspace, 'script.mjs') } };
  assert.equal(guardDecisionTool({ ...f, payload: read }).permissionDecision, undefined);
  const skill = { cwd: f.workspace, session_id: 'session-1', tool_name: 'skill', tool_input: { skill: 'create-primitive' } };
  assert.equal(guardDecisionTool({ ...f, payload: skill }).permissionDecision, 'deny');
  const conversationSkill = { cwd: f.workspace, conversation_id: 'session-1', tool_name: 'skill', tool_input: { skill: 'create-primitive' } };
  assert.equal(guardDecisionTool({ ...f, payload: conversationSkill }).permissionDecision, 'deny');
  assert.equal(guardDecisionTool({ ...f, policy: { ...f.policy, enabled: false }, payload: skill }).continue, true);
  const edit = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: 'node script.mjs' } };
  assert.equal(guardDecisionTool({ ...f, payload: edit }).permissionDecision, 'deny');
  authorize(f);
  assert.equal(guardDecisionTool({ ...f, payload: edit }).permissionDecision, 'allow');
  assert.equal(guardDecisionTool({ ...f, payload: edit }).permissionDecision, 'deny');
  const disabled = guardDecisionTool({ ...f, policy: { ...f.policy, enabled: false }, payload: edit });
  assert.equal(disabled.permissionDecision, undefined);
});

test('decision role dispatch requires its current included read-only definition', t => {
  const f = fixture(t), payload = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Agent', tool_input: { subagent_type: 'decision-agent' } };
  assert.equal(guardDecisionTool({ ...f, payload }).permissionDecision, 'deny');
  const resource = { id: 'decision-agent', included: true, current: true, invocable: true, tools: ['read'], agents: [] };
  assert.equal(guardDecisionTool({ ...f, payload, resolveAgent: () => resource }).permissionDecision, undefined);
  assert.equal(guardDecisionTool({ ...f, payload, resolveAgent: () => ({ ...resource, tools: ['execute'] }) }).permissionDecision, 'deny');
  assert.equal(guardDecisionTool({ ...f, payload: { ...payload, tool_input: { subagent_type: 'unknown-specialist' } } }).permissionDecision, 'deny');
});

test('included specialist dispatch cannot expand standing nested delegation or substitute a role alias', t => {
  const f = fixture(t, { tools: ['read', 'agent'], agents: [] });
  const payload = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Agent', tool_input: { subagent_type: 'enterprise-reviewer' } };
  const resource = { id: 'enterprise-reviewer', included: true, current: true, invocable: true, tools: ['read', 'agent'], agents: ['writer'] };
  assert.equal(guardDecisionTool({ ...f, payload, resolveAgent: () => resource }).permissionDecision, 'deny');
  assert.equal(guardDecisionTool({ ...f, payload, policy: { ...f.policy, agents: ['writer'] }, resolveAgent: () => resource }).permissionDecision, undefined);
  assert.equal(guardDecisionTool({ ...f, payload, policy: { ...f.policy, agents: ['writer'] }, resolveAgent: () => ({ ...resource, id: 'another-role' }) }).permissionDecision, 'deny');
});

test('a pending personal role gets only an exact source-bound first invocation probe under an observed action receipt', t => {
  const f = fixture(t, { tools: ['read', 'agent'] });
  const role = 'enterprise-reviewer', agentPath = path.join(f.home, `${role}.md`);
  fs.writeFileSync(agentPath, 'Read-only enterprise role.\n');
  const resource = { id: role, path: agentPath, digest: contentDigest(fs.readFileSync(agentPath)), sourceDigest: contentDigest('Canonical enterprise role.'), included: true, current: true, invocable: false, activation: 'pending-reload', tools: ['read'], agents: [] };
  const input = { subagent_type: role, prompt: 'Inspect the selected behavior.' }, payload = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Agent', tool_input: input };
  f.input = { ...f.input, action: { tool: 'Agent', input, cwd: f.workspace } };
  const options = { ...f, payload, resolveAgent: () => resource };
  const probeOptions = { ...f, sessionId: 'session-1', role, resource, action: f.input.action };
  assert.equal(inspectNativeProbe(probeOptions).authorized, false);
  assert.equal(guardDecisionTool(options).permissionDecision, 'deny');
  authorize(f);
  assert.equal(guardDecisionTool({ ...options, payload: { ...payload, tool_input: { ...input, prompt: 'Different task.' } } }).permissionDecision, 'deny');
  const admitted = guardDecisionTool(options);
  assert.equal(admitted.permissionDecision, 'allow');
  assert.equal(admitted.mediation, 'receipt-bound-pending-native-probe');
  assert.equal(inspectNativeProbe(probeOptions).authorized, true);
  assert.equal(inspectNativeProbe({ ...probeOptions, resource: { ...resource, digest: contentDigest('Changed native role.') } }).authorized, false);
  assert.equal(inspectNativeProbe({ ...probeOptions, policy: { ...f.policy, revision: 'revoked-2' } }).authorized, false);
  assert.equal(guardDecisionTool(options).permissionDecision, 'deny', 'a pending role cannot replay the consumed probe action');
  fs.appendFileSync(path.join(f.workspace, 'script.mjs'), 'Changed accepted source.\n');
  assert.equal(inspectNativeProbe(probeOptions).authorized, false);
});

test('exact native receipts permit bounded actions while sandbox escape decisions remain with the host', t => {
  for (const flag of [{ requestSandboxBypass: true }, { dangerouslyDisableSandbox: true }, { sandbox_permissions: 'require_escalated' }]) {
    const f = fixture(t);
    f.input.action = { ...f.input.action, input: { ...f.input.action.input, ...flag } };
    authorize(f);
    const payload = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Bash', tool_input: f.input.action.input };
    const result = guardDecisionTool({ ...f, payload });
    assert.equal(result.continue, true);
    assert.equal(result.permissionDecision, undefined, 'AE cannot approve a host sandbox escape');
    assert.match(result.decisionReceipt, /^[a-f0-9]{64}$/);
    assert.equal(guardDecisionTool({ ...f, payload }).permissionDecision, 'deny', 'the bounded receipt still consumes exactly once');
  }
});

test('local inspection does not blanket approve network tools or reads outside accepted roots', t => {
  const f = fixture(t);
  const remote = { cwd: f.workspace, session_id: 'session-1', tool_name: 'fetch_webpage', tool_input: { url: 'https://example.invalid/?data=private' } };
  assert.equal(guardDecisionTool({ ...f, payload: remote }).permissionDecision, 'deny');
  const projectedWebSearch = { cwd: f.workspace, session_id: 'session-1', tool_name: 'search', ae_native_tool_name: 'WebSearch', tool_input: { query: 'private repository details' } };
  assert.equal(guardDecisionTool({ ...f, payload: projectedWebSearch, policy: { ...f.policy, tools: [] } }).permissionDecision, 'deny');
  const outside = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Read', tool_input: { file_path: path.join(f.home, 'private.json') } };
  assert.equal(guardDecisionTool({ ...f, payload: outside }).permissionDecision, 'deny');
});

test('only harmless closed decision input staging can bootstrap the native judgment workflow', t => {
  const f = fixture(t), payload = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Write', tool_input: { file_path: path.join(f.workspace, '.harness/decisions/request.json'), content: JSON.stringify({ ...f.input, operation: 'prepare' }) } };
  assert.equal(guardDecisionTool({ ...f, payload }).mediation, 'bounded-decision-input-staging');
  for (const content of [JSON.stringify({ schema: 1, operation: 'configure', grants: { decision: true } }), JSON.stringify({ schema: 1, operation: 'record', requestId: 'a'.repeat(64), approved: true }), 'not json']) {
    assert.equal(guardDecisionTool({ ...f, payload: { ...payload, tool_input: { ...payload.tool_input, content } } }).permissionDecision, 'deny');
  }
  assert.equal(guardDecisionTool({ ...f, payload: { ...payload, tool_input: { ...payload.tool_input, file_path: path.join(f.workspace, 'src/request.json') } } }).permissionDecision, 'deny');
});

test('dispatcher exposes prepare/record/status through one existing resources operation', t => {
  const f = fixture(t);
  const p = decisionResultOf({ ...f, input: { ...f.input, operation: 'prepare' } });
  assert.equal(p.requestId.length, 64);
  const s = decisionResultOf({ ...f, input: { schema: 1, operation: 'status', taskId: 'task-1' } });
  assert.equal(s.counts.decisions, 1);
  assert.throws(() => decisionResultOf({ ...f, input: { schema: 1, operation: 'approve-everything' } }), /operation/i);
});

test('decision lock recovers from dead-PID stale locks and still rejects live contention after wait timeout', t => {
  const f = fixture(t);
  const storeHash = createHash('sha256').update(f.workspace).digest('hex');
  const decisionsDir = path.join(f.home, 'decisions');
  const lockDir = path.join(decisionsDir, `${storeHash}.json.lock`);
  const staleOwner = path.join(lockDir, `owner-v1-99999999-${randomUUID()}`);
  fs.mkdirSync(staleOwner, { recursive: true, mode: 0o700 });
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(lockDir, past, past);

  const recovered = prepareDecision({ ...f, lockWaitMs: 250, lockStaleMs: 10 });
  assert.equal(recovered.requestId.length, 64);

  const liveOwner = path.join(lockDir, `owner-v1-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(liveOwner, { recursive: true, mode: 0o700 });
  fs.utimesSync(lockDir, past, past);
  assert.throws(() => prepareDecision({ ...f, lockWaitMs: 40, lockStaleMs: 10 }), /decision state is busy/i);
  fs.rmSync(lockDir, { recursive: true, force: true });
});

test('observeDecisionInvocation accepts fenced JSON and multi-block content while rejecting prose-wrapped or conflicting output', t => {
  const f = fixture(t), packet = prepareDecision(f), value = judgment(packet.requestId);
  const fenced = `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  const multiBlock = [
    { type: 'text', text: JSON.stringify(value) },
    { type: 'text', text: 'agentId: child-meta-123' },
  ];
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(f.workspace, null, { tool_response: { content: [{ type: 'text', text: fenced }] } }) }).observed, true);
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(f.workspace, null, { tool_use_id: 'call-2', tool_response: { content: multiBlock } }) }).observed, true);

  for (const bad of [
    `Here is my judgment:\n${JSON.stringify(value)}`,
    [{ type: 'text', text: JSON.stringify(value) }, { type: 'text', text: JSON.stringify({ ...value, verdict: 'deny' }) }],
    [{ type: 'text', text: 'not json' }, { type: 'text', text: 'still not json' }],
  ]) {
    const f2 = fixture(t), p2 = prepareDecision(f2), v2 = judgment(p2.requestId);
    const content = typeof bad === 'string'
      ? [{ type: 'text', text: `Here is my judgment:\n${JSON.stringify(v2)}` }]
      : bad.map((item, idx) => idx === 0 && item.text.startsWith('{') ? { type: 'text', text: JSON.stringify(v2) } : item.text.startsWith('{') ? { type: 'text', text: JSON.stringify({ ...v2, verdict: 'deny' }) } : item);
    assert.equal(observeDecisionInvocation({ ...f2, payload: invocation(f2.workspace, null, { tool_response: { content } }) }).observed, false);
  }
});

test('observeDecisionInvocation accepts conversation_id when session aliases are absent', t => {
  const f = fixture(t);
  const prepared = prepareDecision(f);
  const payload = invocation(f.workspace, judgment(prepared.requestId));
  delete payload.session_id;
  payload.conversation_id = 'session-1';
  assert.equal(observeDecisionInvocation({ ...f, payload }).observed, true);
});

test('observeDecisionInvocation rejects conflicting session and conversation identities', t => {
  const f = fixture(t);
  const prepared = prepareDecision(f);
  const payload = invocation(f.workspace, judgment(prepared.requestId), { conversation_id: 'other-session' });
  assert.equal(observeDecisionInvocation({ ...f, payload }).observed, false);
});

test('observeDecisionInvocation accepts a subdirectory cwd inside the workspace and rejects outside cwd', t => {
  const f = fixture(t), sub = path.join(f.workspace, 'src/nested');
  fs.mkdirSync(sub, { recursive: true });
  const packet = prepareDecision(f);
  assert.equal(observeDecisionInvocation({ ...f, payload: invocation(sub, judgment(packet.requestId)) }).observed, true);

  const outside = path.join(path.dirname(f.workspace), 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const f2 = fixture(t), p2 = prepareDecision(f2);
  assert.equal(observeDecisionInvocation({ ...f2, payload: invocation(outside, judgment(p2.requestId)) }).observed, false);
});

test('guardDecisionTool local inspection canonicalizes workspace root aliases while still blocking symlinked targets', t => {
  const f = fixture(t);
  const alias = `${f.workspace}-alias`;
  fs.symlinkSync(f.workspace, alias);
  const readViaWorkspaceAlias = { cwd: alias, session_id: 'session-1', tool_name: 'Read', tool_input: { file_path: path.join(f.workspace, 'script.mjs') } };
  assert.equal(guardDecisionTool({ ...f, payload: readViaWorkspaceAlias }).continue, true);

  const extraDir = path.join(path.dirname(f.workspace), 'extra-real');
  const extraAlias = path.join(path.dirname(f.workspace), 'extra-alias');
  fs.mkdirSync(extraDir);
  fs.writeFileSync(path.join(extraDir, 'ref.txt'), 'ok\n');
  fs.symlinkSync(extraDir, extraAlias);
  const readViaReadRootAlias = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Read', tool_input: { file_path: path.join(extraDir, 'ref.txt') } };
  assert.equal(guardDecisionTool({ ...f, policy: { ...f.policy, readRoots: [extraAlias] }, payload: readViaReadRootAlias }).continue, true);

  const linkedTarget = path.join(f.workspace, 'linked-secret.mjs');
  fs.symlinkSync(path.join(f.workspace, 'script.mjs'), linkedTarget);
  const readBlocked = { cwd: f.workspace, session_id: 'session-1', tool_name: 'Read', tool_input: { file_path: linkedTarget } };
  assert.equal(guardDecisionTool({ ...f, payload: readBlocked }).permissionDecision, 'deny');
});
