import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { prepareDecision, observeDecisionInvocation, recordDecision, guardDecisionTool, decisionPolicyFromDiscovery } from '../lib/decision-agent.mjs';
import { configureDiscovery, discoveryPolicy, resolveCapability } from '../lib/capability-catalog.mjs';

// Published command-hook schemas: https://docs.github.com/en/copilot/reference/hooks-reference
// task(agent_type=...): https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories
const packageRoot = path.resolve(import.meta.dirname, '..');
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-decision-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product'), home = path.join(root, 'ae'), copilotHome = path.join(root, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'test.mjs'), 'console.log("test");\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/decision-agent.agent.md'), '---\nname: decision-agent\ndescription: Bounded read-only decision role\ntools: [read]\nagents: []\n---\nJudge the supplied packet.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, grants: { decision: true, tools: ['execute'], budgets: { maxDecisions: 10 } } } });
  const policy = decisionPolicyFromDiscovery(discoveryPolicy(options));
  const input = { schema: 1, taskId: 'native-copilot', sessionId: 'session-copilot', type: 'action', intent: 'Run the accepted test.', action: { tool: 'Bash', input: { command: 'node test.mjs' }, cwd: workspace }, sources: ['test.mjs'] };
  const packet = prepareDecision({ ...options, policy, input });
  const judgment = { schema: 1, requestId: packet.requestId, verdict: 'allow', reason: 'The inspected test matches the accepted intent.', evidence: ['test.mjs'] };
  return { ...options, policy, input, packet, judgment };
}

test('documented Copilot camel task post output records an event identity without invented tool_call_id', t => {
  const f = fixture(t);
  const payload = { sessionId: 'session-copilot', timestamp: Date.now(), cwd: f.workspace, toolName: 'task', toolArgs: { agent_type: 'decision-agent', prompt: JSON.stringify(f.packet.packet) }, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(f.judgment) } };
  const observed = observeDecisionInvocation({ ...f, payload });
  assert.equal(observed.observed, true, observed.reason);
  assert.match(observed.invocationId, /^copilot-post-event:/);
  const receipt = recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } });
  assert.equal(receipt.authorized, true);
  assert.match(receipt.observationAssurance, /not.*authenticated/i);
});

test('documented Pascal task post output uses tool_result text_result_for_llm and actual session identity', t => {
  const f = fixture(t);
  const payload = { hook_event_name: 'PostToolUse', session_id: 'session-copilot', timestamp: new Date().toISOString(), cwd: f.workspace, tool_name: 'Agent', tool_input: { agent_type: 'decision-agent' }, tool_result: { result_type: 'success', text_result_for_llm: JSON.stringify(f.judgment) } };
  assert.equal(observeDecisionInvocation({ ...f, payload }).observed, true);
  assert.equal(recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } }).authorized, true);
});

test('documented Copilot SubagentStop uses full final response and actual child identity', t => {
  for (const camel of [true, false]) {
    const f = fixture(t);
    const payload = camel
      ? { sessionId: 'session-copilot', timestamp: Date.now(), cwd: f.workspace, transcriptPath: '/not-read-by-the-hook', agentId: 'actual-child-id', agentType: 'custom', agentName: 'decision-agent', response: JSON.stringify(f.judgment), stopReason: 'end_turn' }
      : { hook_event_name: 'SubagentStop', session_id: 'session-copilot', timestamp: new Date().toISOString(), cwd: f.workspace, transcript_path: '/not-read-by-the-hook', agent_id: 'actual-child-id', agent_type: 'custom', agent_name: 'decision-agent', last_assistant_message: JSON.stringify(f.judgment), stop_reason: 'end_turn' };
    const observed = observeDecisionInvocation({ ...f, payload });
    assert.equal(observed.observed, true, observed.reason);
    assert.equal(observed.invocationId, 'actual-child-id');
    assert.equal(recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } }).authorized, true);
  }
});

test('Copilot failed, clipped, conflicting, wrong-role and wrong-session envelopes never approve', t => {
  const f = fixture(t);
  const base = { sessionId: 'session-copilot', timestamp: Date.now(), cwd: f.workspace, toolName: 'task', toolArgs: { agent_type: 'decision-agent' }, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(f.judgment) } };
  for (const payload of [
    { ...base, toolResult: { ...base.toolResult, resultType: 'failure' } },
    { ...base, toolResult: { ...base.toolResult, result_type: 'failure' } },
    { ...base, toolResult: { ...base.toolResult, result_type: 'success', resultType: 'failure' } },
    { ...base, tool_use_id: 'conflicting-result-status', toolResult: { ...base.toolResult, result_type: 'success', resultType: 'failure' } },
    { ...base, truncated: true },
    { ...base, session_id: 'conflicting-session' },
    { ...base, tool_input: { agent_type: 'engineer' } },
    { ...base, toolArgs: { agent_type: 'engineer' } },
    { ...base, timestamp: undefined },
    { ...base, toolResult: { ...base.toolResult, text_result_for_llm: JSON.stringify({ ...f.judgment, verdict: 'deny' }) } },
    { ...base, tool_result: { result_type: 'success', text_result_for_llm: JSON.stringify({ ...f.judgment, verdict: 'deny' }) } },
  ]) assert.equal(observeDecisionInvocation({ ...f, payload }).observed, false);
  assert.throws(() => recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } }), /observed/);
});

test('configured discovery allows an included skill read and denies an unknown skill', t => {
  const f = fixture(t);
  const skillDir = path.join(f.copilotHome, 'skills/create-primitive');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  assert.equal(resolveSkill('create-primitive')?.included, true);
  const included = { sessionId: 'session-copilot', cwd: f.workspace, toolName: 'skill', toolArgs: { skill: 'create-primitive' } };
  assert.equal(guardDecisionTool({ ...f, resolveSkill, payload: included }).continue, true);
  const unknown = { ...included, toolArgs: { skill: 'excluded-or-unknown' } };
  assert.equal(guardDecisionTool({ ...f, resolveSkill, payload: unknown }).permissionDecision, 'deny');
});

test('configured discovery denies malformed, conflicting, and path-only excluded skill reads', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  assert.equal(resolveSkill('create-primitive')?.included, true);
  assert.notEqual(resolveSkill('excluded-skill')?.included, true);
  const deny = toolArgs => assert.equal(guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, toolName: 'skill', toolArgs } }).permissionDecision, 'deny');
  deny({ skill: 'Excluded-Skill', filePath: 'README.md' });
  deny({ skill: 'create-primitive', name: 'excluded-skill' });
  deny({ filePath: path.join(excludedDir, 'SKILL.md') });
  assert.equal(guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, toolName: 'read_skill', toolArgs: { filePath: path.join(excludedDir, 'SKILL.md') } } }).permissionDecision, 'deny');
});

test('configured discovery binds skill reads to included current resource paths', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  const customRoot = path.join(f.home, 'alt-skills');
  const customExcluded = path.join(customRoot, 'custom-excluded');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.mkdirSync(customExcluded, { recursive: true });
  fs.mkdirSync(path.join(f.workspace, 'skills/create-primitive'), { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(customExcluded, 'SKILL.md'), '---\nname: custom-excluded\ndescription: Custom-root excluded skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'skills/create-primitive/SKILL.md'), '---\nname: create-primitive\ndescription: Workspace decoy\n---\nThis is not the catalog skill.\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, roots: [{ path: f.copilotHome, kind: 'config', included: true }, { path: customRoot, kind: 'skills', included: true }], exclusions: [path.join(excludedDir, 'SKILL.md'), path.join(customExcluded, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  assert.equal(resolveSkill('create-primitive')?.included, true);
  assert.equal(resolveSkill('create-primitive')?.path, path.join(includedDir, 'SKILL.md'));
  assert.notEqual(resolveSkill('excluded-skill')?.included, true);
  assert.notEqual(resolveSkill('custom-excluded')?.included, true);
  const guard = (toolName, toolArgs) => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, toolName, toolArgs } });
  assert.equal(guard('skill', { filePath: path.join(includedDir, 'SKILL.md') }).continue, true);
  assert.equal(guard('read_skill', {}).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: path.join(excludedDir, 'SKILL.md') }).permissionDecision, 'deny');
  assert.equal(guard('read_skill', { filePath: path.join(customExcluded, 'SKILL.md') }).permissionDecision, 'deny');
  if (process.platform === 'win32') assert.equal(guard('read_skill', { filePath: path.join(includedDir, 'skill.md') }).continue, true);
  else assert.equal(guard('read_skill', { filePath: path.join(includedDir, 'skill.md') }).permissionDecision, 'deny');
  assert.equal(guard('read_skill', { filePath: path.join(f.workspace, 'skills/create-primitive/SKILL.md') }).permissionDecision, 'deny');
});

test('configured discovery binds ordinary file reads of SKILL.md and rejects unsafe skill paths', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  const fixtureRoot = path.dirname(f.workspace);
  const escapedDir = path.join(fixtureRoot, 'escaped/create-primitive');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.mkdirSync(escapedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(escapedDir, 'SKILL.md'), 'ESCAPED\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const guard = (toolName, toolArgs) => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, toolName, toolArgs } });
  const included = path.join(includedDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  assert.equal(guard('skill', { skill: 'create-primitive' }).continue, true);
  assert.equal(guard('read_file', { filePath: included }).continue, true);
  assert.equal(guard('Read', { filePath: included }).continue, true);
  assert.equal(guard('read_file', { filePath: path.join(f.workspace, 'README.md') }).continue, true);
  assert.equal(guard('read_file', { filePath: excluded }).permissionDecision, 'deny');
  assert.equal(guard('Read', { filePath: excluded }).permissionDecision, 'deny');
  assert.equal(guard('readFile', { filePath: excluded }).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', name: null }).permissionDecision, 'deny');
  assert.equal(guard('read_file', { files: [{ filePath: included, path: excluded }] }).permissionDecision, 'deny');
  const traversal = `${includedDir}/decoy/../SKILL.md`;
  assert.equal(guard('read_skill', { filePath: traversal }).permissionDecision, 'deny');
  const alias = path.join(f.copilotHome, 'skills/alias');
  fs.mkdirSync(path.join(fixtureRoot, 'escaped/deep'), { recursive: true });
  fs.symlinkSync(path.join(fixtureRoot, 'escaped/deep'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = `${alias}/../create-primitive/SKILL.md`;
  assert.equal(fs.readFileSync(escaped, 'utf8'), process.platform === 'win32' ? fs.readFileSync(included, 'utf8') : 'ESCAPED\n');
  assert.equal(guard('read_skill', { filePath: escaped }).permissionDecision, 'deny');
  assert.equal(guard('read_file', { filePath: pathToFileURL(included).href }).continue, true);
  for (const uri of [
    `${pathToFileURL(alias).href}/../create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%2e%2e/create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%2e./create-primitive/SKILL.md`,
    `${pathToFileURL(includedDir).href}/decoy/../SKILL.md`,
    `${pathToFileURL(includedDir).href}/decoy/%2e%2e/SKILL.md`,
    `${pathToFileURL(alias).href}/x%ZZ/%2e%2e/%2e%2e/create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%80/%2e%2e/%2e%2e/create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/.\t./create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/.\n./create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%2\te%2e/create-primitive/SKILL.md`,
  ]) {
    assert.equal(guard('read_skill', { filePath: uri }).permissionDecision, 'deny', uri);
    assert.equal(guard('read_file', { filePath: uri }).permissionDecision, 'deny', uri);
    assert.equal(guard('read_skill', { skill: 'create-primitive', filePath: uri }).permissionDecision, 'deny', uri);
  }
});

test('configured discovery denies case-variant, inspection-tool, and malformed skill path reads', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const guard = (toolName, toolArgs) => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, toolName, toolArgs } });
  const included = path.join(includedDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: included }).continue, true);
  assert.equal(guard('read_file', { filePath: path.join(excludedDir, 'skill.md') }).permissionDecision, 'deny');
  assert.equal(guard('Read', { filePath: path.join(excludedDir, 'Skill.MD') }).permissionDecision, 'deny');
  assert.equal(guard('read_file', { filePath: `${excluded}.` }).permissionDecision, 'deny');
  assert.equal(guard('open_file', { filePath: excluded }).permissionDecision, 'deny');
  assert.equal(guard('grep_search', { path: excluded, query: 'secret' }).permissionDecision, 'deny');
  assert.equal(guard('search', { path: excluded, query: 'secret' }).permissionDecision, 'deny');
  assert.equal(guard('semantic_search', { path: excluded, query: 'secret' }).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: null }).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: '   ' }).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: `${included} ` }).permissionDecision, 'deny');
  assert.equal(guard('skill', { skill: 'create-primitive', filePath: [excluded] }).permissionDecision, 'deny');
  assert.equal(guard('read_skill', { skill: 'create-primitive', path: 123 }).permissionDecision, 'deny');
});

test('configured discovery denies includePattern skill inspection, conflicting paths, and top-level malformed aliases', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const otherDir = path.join(f.copilotHome, 'skills/recall');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(otherDir, 'SKILL.md'), '---\nname: recall\ndescription: Recall fixture skill\n---\nRecall.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const other = path.join(otherDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  assert.equal(guard({ toolName: 'skill', toolArgs: { skill: 'create-primitive', filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: excluded, query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: excluded, query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_skill', toolArgs: { filePath: included, path: other } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'skill', filePath: `${included} `, toolArgs: { skill: 'create-primitive' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'skill', filePath: null, toolArgs: { skill: 'create-primitive' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'skill', filePath: '   ', toolArgs: { skill: 'create-primitive' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'skill', filePath: [included], toolArgs: { skill: 'create-primitive' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: 123, toolArgs: {} }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: `${included} `, toolArgs: {} }).permissionDecision, 'deny');
});

test('configured discovery denies glob and URI skill inspection and allows blank optional filters', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  const fileUri = pathToFileURL(excluded).href;
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[m]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { include: '**/excluded-skill/{SKILL.md,README.md}', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '{**/excluded-skill/SKILL.md,README.md}', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.md,README.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.m*', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { files: [{}] } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', files: [{ filePath: excluded }], toolArgs: {} }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: fileUri.replace(/SKILL\.md$/, 'SKILL%2Emd') } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${fileUri}#L1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${fileUri}?x=1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: fileUri.replace('/SKILL.md', '%2FSKILL.md') } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}#L1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}?x=1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { query: 'TODO', includePattern: '' } }).continue, true);
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { query: 'TODO', glob: '' } }).continue, true);
  assert.equal(guard({ toolName: 'list_dir', toolArgs: { path: '' } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md'), path: '' } }).continue, true);
  assert.equal(guard({ toolName: 'read_skill', toolArgs: { skill: 'create-primitive', filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: pathToFileURL(path.join(f.workspace, 'README.md')).href } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: '/etc/hosts' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: 'file:///etc/hosts' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'Read', toolArgs: { file_path: 'file:///etc/hosts' } }).permissionDecision, 'deny');
});

test('configured discovery denies glob, character-class, and literal query skill inspection', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  const hashDir = path.join(f.copilotHome, 'skills#archive/excluded-skill');
  const queryDir = process.platform === 'win32' ? null : path.join(f.copilotHome, 'skills?archive/excluded-skill');
  const customRoot = path.join(path.dirname(f.workspace), 'custom-skills');
  const customExcluded = path.join(customRoot, 'secret-helper');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.mkdirSync(hashDir, { recursive: true });
  if (queryDir) fs.mkdirSync(queryDir, { recursive: true });
  fs.mkdirSync(customExcluded, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(hashDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Hash-directory excluded skill\n---\nDo not load this skill.\n');
  if (queryDir) fs.writeFileSync(path.join(queryDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Query-directory excluded skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(customExcluded, 'SKILL.md'), '---\nname: secret-helper\ndescription: Custom-root excluded skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, roots: [{ path: f.copilotHome, kind: 'config', included: true }, { path: customRoot, kind: 'skills', included: true }], exclusions: [path.join(excludedDir, 'SKILL.md'), path.join(hashDir, 'SKILL.md'), ...(queryDir ? [path.join(queryDir, 'SKILL.md')] : []), path.join(customExcluded, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.m?', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.m?', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SK?LL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.??', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[!x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.[!x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: '[s]kill.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: '[Ss]KILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { path: excludedDir, glob: '[Ss]KILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/secret-helper/[s]kill.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(hashDir, 'SKILL.md') } }).permissionDecision, 'deny');
  if (queryDir) assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(queryDir, 'SKILL.md') } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}#L1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}?x=1` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: '*.md', query: 'TODO' } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
  assert.equal(guard({ toolName: 'read_skill', toolArgs: { skill: 'create-primitive', filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', filePath: included, tool_input: 42 }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: included, tool_input: [] }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: included, tool_input: '123' }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: included, tool_input: 'null' }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: JSON.stringify([excluded]) }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: '{a,b}'.repeat(8), query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: 'file:a?b,**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: 'file:///a#b,**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: 'file:a?b,{**/excluded-skill/SKILL.md,README.md}', query: 'secret' } }).permissionDecision, 'deny');
  for (const pattern of [
    '**/excluded-skill/SKILL.[a-b-z]d',
    '**/excluded-skill/SKILL.[a-l-z]d',
    '**/excluded-skill/SKILL.m[a-b-e]',
    '**/excluded-skill/[A-B-Z]KILL.md',
    '**/excluded-skill/SKILL.[0-9-z]d',
    '**/excluded-skill/SKILL.[\\-a-z]d',
    '**/excluded-skill/SKILL.[!a-z-l]d',
    '**/excluded-skill/SKILL.[^a-z-l]d',
    '**/excluded-skill/[!A-Z-R]KILL.md',
    '**/excluded-skill/SKILL.m[!a-z-c]',
    '**/excluded-skill/SKILL.[!A-z-\\z]d',
    '**/excluded-skill/SKILL.[^A-z-\\z]d',
    '**/excluded-skill/SKILL.m[!A-z-\\z]',
  ]) {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
  }
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: '[]S]KILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[!]x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[^]x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.{}md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.md{}', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: included, tool_input: null }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', filePath: included, toolArgs: null }).permissionDecision, 'deny');
});

test('configured discovery binds original skill paths and denies encoded, glob, stream, and list bypasses', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(includedDir, 'SKILL%2Emd'), 'ENCODED-DECOY\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const excluded = path.join(excludedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: pathToFileURL(included).href } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: excluded } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(includedDir, 'SKILL%2Emd') } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included.replace(/SKILL\.md$/, 'SKILL%2Emd') } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: includedDir + '%2FSKILL.md' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}::$DATA` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: `${excluded}::$data` } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[m,x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.[m,x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[!a,b]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[]m,x]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[!]a,b]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL.[^]a,b]d', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '{[[]a,**/excluded-skill/SKILL.md,README.md}', query: 'secret' } }).permissionDecision, 'deny');
  if (process.platform !== 'win32') {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '{a\\[,**/excluded-skill/SKILL.md,README.md}', query: 'secret' } }).permissionDecision, 'deny');
  }
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: 'README.md, SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '{README.md, SKILL.md}', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: 'README.md, SKILL.m?', query: 'secret' } }).permissionDecision, 'deny');
  if (process.platform !== 'win32') {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'SKILL\\.md', query: 'secret' } }).permissionDecision, 'deny');
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL\\.md', query: 'secret' } }).permissionDecision, 'deny');
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { glob: 'S\\KILL.md', query: 'secret' } }).permissionDecision, 'deny');
  }
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
});

test('configured discovery denies colon-class and escaped-brace skill inspection', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  for (const pattern of [
    'SKILL.[m:]d',
    '**/excluded-skill/SKILL.[m:]d',
    'SKILL.[!:]d',
    'SKILL.m[d:]',
    '[S:]KILL.md',
    '**/excluded-skill/[S:]KILL.md',
    '{[}],SKILL.md}',
    '**/excluded-skill/{[}],SKILL.md}',
    '{[{],SKILL.md}',
    '**/excluded-skill/{[{],SKILL.md}',
  ]) {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
  }
  if (process.platform !== 'win32') {
    for (const pattern of [
      '{a\\},SKILL.md}',
      '**/excluded-skill/{a\\},SKILL.md}',
      '{a\\{,SKILL.md}',
      '**/excluded-skill/{a\\{,SKILL.md}',
    ]) {
      assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
    }
  }
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '{README.md,SKILL.md}', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
});

test('configured discovery denies case-sensitive negated classes, leading-bracket colons, and globset brace classes', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  for (const pattern of [
    'SKILL.[!A-Z]d',
    '**/excluded-skill/SKILL.[!A-Z]d',
    'SKILL.[!M]d',
    '**/excluded-skill/SKILL.[!M]d',
    '**/excluded-skill/SKILL.[^A-Z]d',
    '**/excluded-skill/SKILL.[^M]d',
    '[!a-z]KILL.md',
    '**/excluded-skill/[!a-z]KILL.md',
    '**/excluded-skill/S[!k]ILL.md',
    '**/excluded-skill/SKILL.m[!D]',
    'SKILL.[]m:]d',
    '**/excluded-skill/SKILL.[]m:]d',
    'SKILL.[!]:]d',
    '**/excluded-skill/SKILL.[!]:]d',
    'SKILL.[^]:]d',
    '**/excluded-skill/SKILL.[^]:]d',
    '**/excluded-skill/SKILL.[]a-z:]d',
    '**/excluded-skill/{a[[:x:],SKILL.md}',
    '**/excluded-skill/{a[[.x.],SKILL.md}',
    '**/excluded-skill/{a[[=x=],SKILL.md}',
    '**/excluded-skill/{a[[:x:],{b,SKILL.md}}',
  ]) {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
  }
  if (process.platform !== 'win32') {
    for (const pattern of [
      '**/excluded-skill/{a[\\],SKILL.md}',
      '**/excluded-skill/{a[!\\],SKILL.md}',
      '**/excluded-skill/{a[^\\],SKILL.md}',
    ]) {
      assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
    }
  }
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
});

test('configured discovery denies escaped class and slash-in-class skill selectors that ripgrep matches', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  for (const pattern of [
    '**/excluded-skill/SKILL.[m/]d',
    '**/excluded-skill/S[K/]ILL.md',
    '**/excluded-skill/SKILL.[!A-Z/]d',
    '**/excluded-skill/SKILL.m[d/]',
    '**/excluded-skill/SKILL.[m/n]d',
    '**/excluded-skill/SKILL.[m/\\:]d',
  ]) {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
  }
  if (process.platform !== 'win32') {
    for (const pattern of [
      '**/excluded-skill/SKILL.[\\!m]d',
      '**/excluded-skill/SKILL.[\\^m]d',
      '**/excluded-skill/[\\!S]KILL.md',
      '**/excluded-skill/[\\^S]KILL.md',
      '**/excluded-skill/SKILL.[\\!a-z]d',
      '**/excluded-skill/SKILL.m[\\!d]',
      '**/excluded-skill/SKILL.m[\\^d]',
      '**/excluded-skill/SKILL.[\\\\!m]d',
      '**/excluded-skill/SKILL.[\\-z]d',
      '**/excluded-skill/SKILL.[\\-n]d',
      '**/excluded-skill/SKILL.m[\\-e]',
      '**/excluded-skill/[A-\\]KILL.md',
    ]) {
      assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
    }
  }
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
});

test('configured discovery denies slash-separator class skill selectors that ripgrep matches', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const excludedDir = path.join(f.copilotHome, 'skills/excluded-skill');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(excludedDir, 'SKILL.md'), '---\nname: excluded-skill\ndescription: Excluded fixture skill\n---\nDo not load this skill.\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), 'fixture\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [path.join(excludedDir, 'SKILL.md')] } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  for (const pattern of [
    '**/excluded-skill[/]SKILL.md',
    '**/excluded-skill[a/b]SKILL.md',
    '**/excluded-skill[!x]SKILL.md',
    '**/excluded-skill[!a-z]SKILL.md',
    '**/excluded-skill[^a-z]SKILL.md',
    '**/excluded-skill[/]SKILL.[m]d',
    '**/excluded-skill[!a-z]SKILL.[m]d',
    '**/skills[/]excluded-skill[/]SKILL.md',
    '**/excluded-skill{[/]SKILL.md,x}',
  ]) {
    assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: pattern, query: 'secret' } }).permissionDecision, 'deny', pattern);
  }
  assert.equal(guard({ toolName: 'grep_search', toolArgs: { includePattern: '**/excluded-skill/SKILL.md', query: 'secret' } }).permissionDecision, 'deny');
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: path.join(f.workspace, 'README.md') } }).continue, true);
});

test('configured discovery allows equivalent collection aliases of an included skill and denies distinct files', t => {
  const f = fixture(t);
  const includedDir = path.join(f.copilotHome, 'skills/create-primitive');
  const otherDir = path.join(f.copilotHome, 'skills/recall');
  fs.mkdirSync(includedDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(includedDir, 'SKILL.md'), '---\nname: create-primitive\ndescription: Create primitives from a repeated procedure\n---\nRead the entire procedure.\n');
  fs.writeFileSync(path.join(otherDir, 'SKILL.md'), '---\nname: recall\ndescription: Recall fixture skill\n---\nRecall.\n');
  const current = discoveryPolicy(f);
  configureDiscovery({ ...f, input: { ...current.policy, expectedRevision: current.policyRevision } });
  const resolveSkill = id => resolveCapability({ ...f, kind: 'skill', id });
  const included = path.join(includedDir, 'SKILL.md');
  const other = path.join(otherDir, 'SKILL.md');
  const uri = pathToFileURL(included).href;
  const guard = payload => guardDecisionTool({ ...f, resolveSkill, payload: { sessionId: 'session-copilot', cwd: f.workspace, ...payload } });
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: uri } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: included, path: uri } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { files: [{ filePath: included, path: uri }] } }).continue, true);
  assert.equal(guard({ toolName: 'read_file', toolArgs: { files: [{ filePath: included, path: other }] } }).permissionDecision, 'deny');
  if (process.platform !== 'win32') {
    const escaped = included.replace('SKILL.md', 'SKILL\\.md');
    assert.equal(guard({ toolName: 'read_file', toolArgs: { filePath: escaped } }).permissionDecision, 'deny');
    assert.equal(guard({ toolName: 'read_file', toolArgs: { files: [{ filePath: included, path: escaped }] } }).permissionDecision, 'deny');
    assert.equal(guard({ toolName: 'read_file', toolArgs: { files: [{ filePath: escaped, path: included }] } }).permissionDecision, 'deny');
  }
});

test('camel task dispatch and native bash action use documented aliases without weakening authority', t => {
  const f = fixture(t), resolveAgent = id => resolveCapability({ ...f, kind: 'agent', id });
  const dispatch = { sessionId: 'session-copilot', timestamp: Date.now(), cwd: f.workspace, toolName: 'task', toolArgs: { agent_type: 'decision-agent' } };
  assert.equal(guardDecisionTool({ ...f, resolveAgent, payload: dispatch }).permissionDecision, undefined);
  assert.equal(guardDecisionTool({ ...f, resolveAgent, payload: { ...dispatch, toolArgs: { agent_type: 'unknown-agent' } } }).permissionDecision, 'deny');
  const payload = { ...dispatch, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(f.judgment) } };
  observeDecisionInvocation({ ...f, payload });
  recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } });
  const conflicting = { ...dispatch, toolName: 'bash', toolArgs: { command: 'node unrelated.mjs' }, tool_input: { command: 'node test.mjs' } };
  assert.equal(guardDecisionTool({ ...f, payload: conflicting }).permissionDecision, 'deny');
  assert.equal(guardDecisionTool({ ...f, payload: { ...dispatch, toolName: 'bash', toolArgs: { command: 'node test.mjs' } } }).permissionDecision, 'allow');
});

test('hydrated SubagentStop observer resolves installed authority and records documented output', t => {
  const f = fixture(t);
  const source = path.join(packageRoot, 'corpus/hooks'), hydrated = path.join(f.copilotHome, 'hooks');
  fs.cpSync(source, hydrated, { recursive: true });
  const payload = { hook_event_name: 'SubagentStop', session_id: 'session-copilot', timestamp: new Date().toISOString(), cwd: f.workspace, transcript_path: '/not-read-by-the-hook', agent_id: 'hydrated-child', agent_type: 'custom', agent_name: 'decision-agent', last_assistant_message: JSON.stringify(f.judgment), stop_reason: 'end_turn' };
  const bin = path.join(packageRoot, 'bin/ae.mjs');
  const env = { ...process.env, AE_HOME: f.home, HARNESS_HOME: f.home, AE_BIN: bin, HARNESS_BIN: bin, COPILOT_HOME: f.copilotHome };
  delete env.AE_SKILLS_HOME; delete env.HARNESS_SKILLS_HOME;
  const result = spawnSync(process.execPath, [path.join(hydrated, 'observe-decision.mjs')], { cwd: f.workspace, env, input: JSON.stringify(payload), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).observed, true);
  assert.equal(recordDecision({ ...f, input: { schema: 1, requestId: f.packet.requestId } }).authorized, true);
});

test('decision hooks reject stdin payloads exceeding 2 MiB cleanly before buffering unbounded data', t => {
  const f = fixture(t);
  const hydrated = path.join(f.copilotHome, 'hooks');
  fs.cpSync(path.join(packageRoot, 'corpus/hooks'), hydrated, { recursive: true });
  const bin = path.join(packageRoot, 'bin/ae.mjs');
  const env = { ...process.env, AE_HOME: f.home, HARNESS_HOME: f.home, AE_BIN: bin, HARNESS_BIN: bin, COPILOT_HOME: f.copilotHome };
  const oversized = `{"session_id":"session-copilot","pad":"${'x'.repeat(2 * 1024 * 1024 + 64)}"}`;

  const guardRes = spawnSync(process.execPath, [path.join(hydrated, 'guard-decision.mjs')], { cwd: f.workspace, env, input: oversized, encoding: 'utf8', timeout: 10000 });
  assert.equal(guardRes.status, 0, guardRes.stderr);
  assert.equal(JSON.parse(guardRes.stdout).permissionDecision, 'deny');
  assert.match(JSON.parse(guardRes.stdout).permissionDecisionReason, /exceeds its bound/i);

  const observeRes = spawnSync(process.execPath, [path.join(hydrated, 'observe-decision.mjs')], { cwd: f.workspace, env, input: oversized, encoding: 'utf8', timeout: 10000 });
  assert.equal(observeRes.status, 0, observeRes.stderr);
  assert.equal(JSON.parse(observeRes.stdout).observed, false);
  assert.match(JSON.parse(observeRes.stdout).reason, /exceeds its bound/i);
});
