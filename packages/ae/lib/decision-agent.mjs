import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertNoSymlinkAncestors, readFileNoFollow, writeFileContained } from './fs-safe.mjs';
import { acquireFileLock, releaseFileLock } from './file-lock.mjs';
import { harnessGlobalHome, canonicalizeStateHome } from './paths.mjs';
import * as review from './review.mjs';
import { normalizeCapabilityTools } from './capability-catalog.mjs';
import { loadPlan } from './plan-parse.mjs';
import { planContractText } from './work-contract.mjs';
import { decisionChallenge } from './decision-challenge.mjs';
import { hasParentTraversal as selectorHasParentTraversal, hostSessionIdentity, normalizeToolPayload, toolMutationSucceeded, harnessControlCommand, TERMINAL_TOOLS, filesystemPath as hookFilesystemPath } from '../corpus/hooks/lib/tool-payload.mjs';
import { decisionInputStaging } from '../corpus/hooks/lib/decision-staging.mjs';
import { hydrateArchivedDecision, decisionTask, compactDecisions, latestArchivedReadiness, pendingArchivedReadiness, readinessIndexHealth, archiveFaults, READINESS_SWEEP_INTERVAL_MS, MAX_SWEEP_RECORDS } from './decision-archive.mjs';

const TYPES = new Set(['action', 'capability', 'readiness', 'memory', 'finding']);
const VERDICTS = new Set(['allow', 'revise', 'acquire', 'ready', 'escalate', 'deny']);
const ID = /^[a-f0-9]{64}$/;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
// Records that could not be archived are retried by decision prepare and record at most this often.
const ARCHIVE_RETRY_INTERVAL_MS = 5 * 1000;
const DEFAULT_BUDGETS = Object.freeze({ maxDecisions: 24, maxRepairs: 3, maxAcquisitions: 3, maxSeconds: 900 });
// Finding verification has its own counter, matching the most verifications one assembly accepts, so
// verifying a large review never spends the task's action, memory or readiness decisions.
export const MAX_FINDING_DECISIONS = 64;
const LOCAL_INSPECTION = new Set(['read', 'Read', 'read_file', 'readFile', 'copilot_readFile', 'read_skill', 'readSkill', 'skill', 'grep_search', 'file_search', 'list_dir', 'semantic_search', 'list_code_usages', 'get_errors', 'get_changed_files', 'get_search_view_results', 'test_search', 'open_file', 'codebase', 'search', 'usages', 'changes', 'problems', 'terminalLastCommand', 'get_terminal_output', 'think', 'todos']);
const NATIVE_LOCAL_INSPECTION = new Set([...LOCAL_INSPECTION, 'ReadFile', 'Glob', 'Grep', 'ListDir', 'view', 'glob', 'grep', 'rg']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => Object.assign(new Error(`Decision agent: ${message}`), { code: 'E_TARGET', exit: 1, hint: 'Inspect the decision packet and standing discovery consent; never supply an approved flag.' });
const stable = value => JSON.stringify(value, (_, v) => object(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
const foldPath = value => process.platform === 'win32' ? String(value).toLowerCase() : value;
const within = (root, candidate) => {
  const left = foldPath(root), right = foldPath(candidate);
  return right === left || right.startsWith(left + path.sep);
};
const nativeToolName = value => value === 'task' || value === 'Task' ? 'Agent' : value;

function sameAlias(payload, keys) {
  const values = keys.map(key => payload[key]).filter(value => value !== undefined && value !== null);
  return values.length && values.every(value => value === values[0]) ? values[0] : null;
}

function aliasesAgree(payload) {
  if (!hostSessionIdentity(payload).valid) return false;
  for (const keys of [['hook_event_name', 'hookEventName']]) {
    const values = keys.map(key => payload[key]).filter(value => value !== undefined && value !== null);
    if (values.length > 1 && !values.every(value => value === values[0])) return false;
  }
  const names = ['tool_name', 'toolName'].map(key => payload[key]).filter(value => value !== undefined).map(value => nativeToolName(normalizeToolPayload({ tool_name: value }).toolName));
  if (names.some(value => value !== names[0])) return false;
  try {
    const rawInputs = ['tool_input', 'toolArgs', 'toolInput'].filter(key => Object.hasOwn(payload, key) && payload[key] !== undefined).map(key => payload[key]);
    if (rawInputs.some(value => value === null)) return false;
    const inputs = rawInputs.map(value => typeof value === 'string' ? JSON.parse(value) : value);
    return inputs.every(value => object(value) && stable(value) === stable(inputs[0]));
  } catch { return false; }
}

function decisionRole(input) {
  const roles = ['subagent_type', 'agent_type', 'agent'].map(key => input?.[key]).filter(value => typeof value === 'string' && value);
  return roles.length ? roles.every(role => role === roles[0]) ? roles[0] : null : input?.name;
}

function fields(value, permitted, label) {
  if (!object(value) || Object.keys(value).some(key => !permitted.includes(key))) throw fail(`${label} has unknown or unsupported fields`);
}

function text(value, label, limit = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000]/.test(value)) throw fail(`${label} must be bounded nonempty text`);
  return value;
}

function bounded(value, label, max = 32768) {
  const encoded = stable(value);
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > max) throw fail(`${label} exceeds its bounded JSON size`);
  return JSON.parse(encoded);
}

/** Translate user-owned discovery consent; agent payloads never supply this authority. */
export function decisionPolicyFromDiscovery(snapshot) {
  const grants = snapshot?.policy?.grants;
  return { enabled: snapshot?.configured === true && grants?.decision === true, revision: snapshot?.policyRevision || snapshot?.policy?.revision || 'unconfigured',
    tools: grants?.tools || [], agents: grants?.agents || [], create: grants?.create || [], update: grants?.update || [], memory: grants?.memory === true,
    types: [...TYPES], readRoots: (snapshot?.policy?.roots || []).filter(root => root.included).map(root => root.path), budgets: grants?.budgets || {} };
}

function authority(value) {
  const policy = object(value) ? value : {};
  const budgets = { ...DEFAULT_BUDGETS, ...(object(policy.budgets) ? policy.budgets : {}) };
  for (const [key, fallback] of Object.entries(DEFAULT_BUDGETS)) {
    if (!Number.isSafeInteger(budgets[key]) || budgets[key] < 1 || budgets[key] > (key === 'maxSeconds' ? 86400 : 1000)) budgets[key] = fallback;
  }
  return { enabled: policy.enabled === true, revision: typeof policy.revision === 'string' ? policy.revision : stable(policy.revision ?? 'unconfigured'),
    tools: Array.isArray(policy.tools) ? normalizeCapabilityTools(policy.tools) : [], create: Array.isArray(policy.create) ? policy.create : [], update: Array.isArray(policy.update) ? policy.update : [],
    agents: Array.isArray(policy.agents) ? policy.agents : [], readRoots: Array.isArray(policy.readRoots) ? policy.readRoots.filter(root => typeof root === 'string' && path.isAbsolute(root)) : [], memory: policy.memory === true, types: Array.isArray(policy.types) ? policy.types : [...TYPES], budgets };
}

const canonicalRoot = value => {
  const resolved = path.resolve(value);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
};

function locations(options) {
  const workspace = fs.realpathSync.native(path.resolve(options.workspace || process.cwd()));
  const home = canonicalizeStateHome(options.home || harnessGlobalHome());
  if (within(workspace, home)) throw fail('decision state home must be outside the product workspace');
  if (!assertNoSymlinkAncestors(path.parse(home).root, path.relative(path.parse(home).root, home))) throw fail('decision state home is redirected or unsafe');
  const relative = path.join('decisions', `${hash(workspace)}.json`);
  if (!assertNoSymlinkAncestors(home, relative)) throw fail('decision store is unsafe or symlinked');
  return { home, workspace, relative, file: path.join(home, relative), now: options.now ?? Date.now(), lockWaitMs: options.lockWaitMs, lockStaleMs: options.lockStaleMs };
}

function readState(loc) {
  const stat = fs.lstatSync(loc.file, { throwIfNoEntry: false });
  if (!stat) return { schema: 1, workspace: loc.workspace, tasks: {}, requests: {}, observations: {}, receipts: {}, invocations: {}, nativeProbes: {} };
  const bytes = readFileNoFollow(loc.file, { root: loc.home, maxBytes: MAX_STATE_BYTES });
  if (bytes === null) throw fail('decision state store is unsafe or unreadable');
  let state;
  try { state = JSON.parse(bytes); } catch { throw fail('decision state store is malformed'); }
  if (!object(state) || state.schema !== 1 || state.workspace !== loc.workspace || !['tasks', 'requests', 'observations', 'receipts'].every(key => object(state[key]))) throw fail('decision state store has invalid bindings');
  if (state.invocations === undefined) state.invocations = {};
  if (!object(state.invocations)) throw fail('native invocation state is malformed');
  if (state.nativeProbes === undefined) state.nativeProbes = {};
  if (!object(state.nativeProbes)) throw fail('native probe state is malformed');
  for (const [id, request] of Object.entries(state.requests)) {
    if (!object(request) || request.requestId !== id || !ID.test(id)) throw fail('decision state request is malformed');
    const { requestId, createdAt, ...packet } = request;
    if (hash(packet) !== requestId || !Number.isFinite(createdAt)) throw fail('decision state request integrity changed');
  }
  for (const [id, receipt] of Object.entries(state.receipts)) {
    if (!object(receipt) || receipt.requestId !== id || !Object.hasOwn(state.requests, id) || !ID.test(receipt.id || '')) throw fail('decision state receipt is malformed');
    const { id: receiptId, ...value } = receipt;
    if (hash({ ...value, consumedAt: null }) !== receiptId || receipt.authorized !== ['allow', 'acquire', 'ready'].includes(receipt.verdict)) throw fail('decision state receipt integrity changed');
  }
  return state;
}

/**
 * Run `callback` on the locked state, compact it and publish it. `sweep: true` (decision prepare and
 * record) lets this pass retry noted readiness-index writes and run one throttled reconciliation slice;
 * every other pass, including the pre-tool consume path, does neither, so a guarded tool call never
 * lists the request archive or retries index writes under the lock.
 */
function mutate(loc, callback, { sweep = false } = {}) {
  fs.mkdirSync(loc.home, { recursive: true });
  const directory = path.join(loc.home, 'decisions');
  if (!assertNoSymlinkAncestors(loc.home, 'decisions')) throw fail('decision store directory is unsafe or redirected');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = `${loc.file}.lock`;
  const recovery = `${lock}.recovery`;
  if (!assertNoSymlinkAncestors(loc.home, path.relative(loc.home, lock)) || !assertNoSymlinkAncestors(loc.home, path.relative(loc.home, recovery))) throw fail('decision lock is unsafe');
  let handle;
  try {
    handle = acquireFileLock(lock, {
      ...(loc.lockWaitMs !== undefined ? { waitMs: loc.lockWaitMs } : {}),
      ...(loc.lockStaleMs !== undefined ? { staleMs: loc.lockStaleMs } : {}),
    });
  } catch (error) {
    if (error.code === 'E_USAGE') {
      if (/unsafe/i.test(error.message)) throw fail('decision lock is unsafe');
      if (/busy|locked/i.test(error.message)) throw fail('decision state is busy; retry without resetting its budget');
      throw fail(error.message);
    }
    throw error;
  }
  try {
    const state = readState(loc), result = callback(state);
    // Readiness-index health is derived on read (decisionStatus), so nothing about it is stored here;
    // warnings persisted by earlier versions are dropped on this write.
    compactDecisions(loc, state, sweep ? { sweepInterval: READINESS_SWEEP_INTERVAL_MS, archiveRetryInterval: ARCHIVE_RETRY_INTERVAL_MS } : { sweep: false, retries: false });
    delete state.warnings;
    const bytes = stable(state);
    if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) {
      // Records that cannot be archived stay live; when they are what holds the state, waiting never helps.
      const held = archiveFaults(loc, state);
      if (held.count) throw fail(`active decision capacity is full while ${archiveFaultText(held)}`);
      throw fail('active decision capacity is full; finish or allow existing task budgets to expire without resetting their evidence');
    }
    if (!writeFileContained(loc.home, loc.relative, `${bytes}\n`, { mode: 0o600 })) throw fail('decision state publication refused');
    return result;
  } finally { releaseFileLock(handle, { ...(loc.lockWaitMs !== undefined ? { waitMs: loc.lockWaitMs } : {}) }); }
}

function sourcesNow(workspace, sources = []) {
  if (!Array.isArray(sources) || sources.length > 64) throw fail('source paths must be a bounded list');
  return [...new Set(sources)].sort().map(relative => {
    if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) throw fail('source path escapes the accepted workspace scope');
    const full = assertNoSymlinkAncestors(workspace, relative);
    if (!full) throw fail(`source is unsafe or symlinked: ${relative}`);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return { path: relative, state: 'absent', sha256: null };
    const bytes = readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024, encoding: null });
    if (bytes === null) throw fail(`source is unsafe, nonregular or unreadable: ${relative}`);
    return { path: relative, state: 'regular', sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

function actionValue(workspace, action) {
  fields(action, ['tool', 'input', 'cwd'], 'action');
  text(action.tool, 'action tool', 120);
  if (!object(action.input)) throw fail('action input must be an object');
  const cwd = fs.realpathSync.native(path.resolve(action.cwd || workspace));
  if (!within(workspace, cwd)) throw fail('action cwd is outside the task workspace');
  const normalizedTool = normalizeToolPayload({ workspace, tool_name: action.tool, tool_input: action.input }).toolName;
  return bounded({ tool: nativeToolName(normalizedTool), input: action.input, cwd }, 'action', 16384);
}

function localInspection(nativeTool, normalized) {
  return NATIVE_LOCAL_INSPECTION.has(nativeTool) && LOCAL_INSPECTION.has(normalized.toolName)
    && !normalized.mutation && !normalized.terminalEffects.hasOpaque && !TERMINAL_TOOLS.has(normalized.toolName);
}

function actionSources(workspace, action, normalized) {
  if (!action) return [];
  const paths = normalized.targets.map(target => path.relative(workspace, path.resolve(workspace, target)).replaceAll('\\', '/'));
  for (const argv of normalized.terminalEffects.invocations || []) {
    const executable = path.basename(argv[0] || '').toLowerCase();
    if (['npm', 'pnpm', 'yarn', 'npx'].includes(executable) && fs.existsSync(path.join(workspace, 'package.json'))) paths.push('package.json');
    if (['node', 'python', 'python3', 'bash', 'sh'].includes(executable)) {
      const script = argv[1];
      if (script && !script.startsWith('-')) paths.push(path.relative(workspace, path.resolve(action.cwd, script)).replaceAll('\\', '/'));
    }
  }
  return paths;
}

function capabilityValue(value) {
  fields(value, ['operation', 'kind', 'name', 'path', 'tools', 'agents', 'textDigest', 'expectedDigest'], 'capability');
  if (!['create', 'update'].includes(value.operation) || !['skill', 'agent', 'instruction'].includes(value.kind) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.name || '')) throw fail('capability requires a canonical operation, kind and name');
  if (!/^sha256-[a-f0-9]{64}$/.test(value.textDigest || '') || value.expectedDigest !== undefined && !/^sha256-[a-f0-9]{64}$/.test(value.expectedDigest)) throw fail('capability must bind its exact textDigest and optional expectedDigest');
  if (value.path !== undefined && (typeof value.path !== 'string' || !path.isAbsolute(value.path))) throw fail('capability native path must be absolute');
  for (const key of ['tools', 'agents']) if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].length > 64 || value[key].some(item => typeof item !== 'string' || !item || item.length > 200))) throw fail(`capability ${key} must be bounded names`);
  return { operation: value.operation, kind: value.kind, name: value.name, path: value.path === undefined ? null : path.resolve(value.path),
    tools: normalizeCapabilityTools(value.tools || []), agents: [...new Set(value.agents || [])].sort(), textDigest: value.textDigest, expectedDigest: value.expectedDigest || null };
}

function memoryValue(value) {
  fields(value, ['operation', 'kind', 'scope', 'destination', 'contentDigest', 'proofIdentity'], 'memory');
  if (value.operation !== 'publish' || !['fix', 'insight'].includes(value.kind) || !['private', 'global', 'ship-set-proposal'].includes(value.scope)) throw fail('memory requires a supported publication kind and scope');
  if (typeof value.destination !== 'string' || value.destination.length > 4096 || !path.isAbsolute(value.destination) || path.resolve(value.destination) !== value.destination || /[\u0000-\u001f\u007f]/.test(value.destination)) throw fail('memory destination must be an exact absolute file path');
  if (!/^sha256-[a-f0-9]{64}$/.test(value.contentDigest || '') || value.proofIdentity !== null && !ID.test(value.proofIdentity || '')) throw fail('memory contentDigest or proofIdentity is invalid');
  return { operation: value.operation, kind: value.kind, scope: value.scope, destination: value.destination, contentDigest: value.contentDigest, proofIdentity: value.proofIdentity };
}

// A finding moment asks the decision agent whether one assembled review finding is real. `allow` confirms
// it, `deny` refutes it, and any other verdict leaves it unresolved. It never authorizes an action.
function findingValue(workspace, value) {
  fields(value, ['packet', 'id', 'file', 'line', 'severity', 'title'], 'finding');
  if (!ID.test(value.packet || '') || !ID.test(value.id || '')) throw fail('finding must bind its review packet and finding IDs');
  if (!['P1', 'P2', 'P3'].includes(value.severity) || !Number.isSafeInteger(value.line) || value.line < 1) throw fail('finding needs a severity and a positive line');
  text(value.title, 'finding title', 500);
  const file = typeof value.file === 'string' ? value.file.replace(/\\/g, '/') : '';
  if (!file || path.isAbsolute(file) || path.win32.isAbsolute(file) || file.split('/').includes('..') || /[\u0000-\u001f\u007f]/.test(file) || !within(workspace, path.resolve(workspace, file))) throw fail('finding file must be a relative path inside the workspace');
  return { packet: value.packet, id: value.id, file: path.posix.normalize(file), line: value.line, severity: value.severity, title: value.title };
}

function memoryTargetNow(memory) {
  const root = path.parse(memory.destination).root, relative = path.relative(root, memory.destination);
  if (!relative || !assertNoSymlinkAncestors(root, relative)) throw fail('memory destination is unsafe or redirected');
  const stat = fs.lstatSync(memory.destination, { throwIfNoEntry: false });
  if (!stat) return { state: 'absent', sha256: null };
  const bytes = readFileNoFollow(memory.destination, { root, maxBytes: 1024 * 1024, encoding: null });
  if (bytes === null || stat.nlink !== 1) throw fail('memory destination is unsafe, nonregular or unreadable');
  return { state: 'regular', sha256: createHash('sha256').update(bytes).digest('hex') };
}

function taskBudget(task, policy, now) {
  if (!task || !Number.isFinite(task.startedAt) || !object(task.counts) || ['decisions', 'repairs', 'acquisitions'].some(key => !Number.isSafeInteger(task.counts[key]) || task.counts[key] < 0)
    || (task.counts.findings !== undefined && (!Number.isSafeInteger(task.counts.findings) || task.counts.findings < 0))) throw fail('task state is malformed');
  if (now < task.startedAt || now - task.startedAt > policy.budgets.maxSeconds * 1000) throw fail('task time budget expired; escalate without renewing the task');
}

function acceptedPlan(options, input, workspace) {
  const plan = input.planPath ? loadPlan(workspace, input.planPath, { home: options.home }) : null;
  return plan?.plan_lock ? { path: plan.fullPath, digest: hash(planContractText(plan.text)) } : null;
}

function budgetIdentity(input, plan) {
  // taskId is a display label authored by Engineer. It cannot renew a budget.
  // Accepted plans retain one budget across sessions; otherwise the actual
  // observed native session is the boundary checked again on result ingestion.
  return hash(plan ? { plan: plan.path } : { session: input.sessionId });
}

function readinessNow(options, packet) {
  if (!packet.planPath || typeof review.reviewReadinessEvidence !== 'function') return { ready: false, binding: null, failures: ['Authoritative readiness plan/proof is unavailable'] };
  try { return bounded(review.reviewReadinessEvidence({ workspace: options.workspace, home: options.home, copilotHome: options.copilotHome, planPath: packet.planPath }), 'readiness evidence'); }
  catch (error) { return { ready: false, binding: null, failures: [`Authoritative readiness failed: ${error.message}`] }; }
}

function currentRequest(options, packet, policy) {
  try {
    if (!policy.enabled || policy.revision !== packet.policyRevision) return { current: false, reason: 'Standing authority is absent, changed or revoked' };
    if (packet.planBinding && stable(acceptedPlan(options, packet, options.workspace)) !== stable(packet.planBinding)) return { current: false, reason: 'Accepted task scope or plan contract changed after the decision request' };
    if (stable(sourcesNow(options.workspace, packet.sources.map(source => source.path))) !== stable(packet.sources)) return { current: false, reason: 'Bound source bytes changed after the decision request' };
    if (packet.type === 'memory' && stable(memoryTargetNow(packet.memory)) !== stable(packet.memoryTarget)) return { current: false, reason: 'Exact memory destination changed after the decision request' };
    if (packet.type === 'readiness' && stable(readinessNow(options, packet).binding) !== stable(packet.readiness.binding)) return { current: false, reason: 'Readiness proof or review changed after the decision request' };
    return { current: true, reason: 'Exact action, source versions and standing consent are current' };
  } catch (error) { return { current: false, reason: error.message }; }
}

/** Prepare bounded context only. The host, not this CLI, executes decision-agent. */
export function prepareDecision(options) {
  const input = options.input;
  fields(input, ['schema', 'operation', 'taskId', 'sessionId', 'type', 'intent', 'action', 'sources', 'context', 'planPath', 'capability', 'memory', 'finding'], 'prepare input');
  if (input.schema !== 1 || !TYPES.has(input.type)) throw fail('prepare requires schema 1 and a supported decision type');
  const taskId = text(input.taskId, 'taskId', 1024), sessionId = text(input.sessionId, 'sessionId', 200), intent = text(input.intent, 'intent', 4000);
  const loc = locations(options), policy = authority(options.policy), now = options.now ?? Date.now();
  if (!policy.enabled || !policy.types.includes(input.type)) throw fail('standing authority does not enable this decision type');
  const action = input.action === undefined ? null : actionValue(loc.workspace, input.action);
  if (input.type === 'action' && !action) throw fail('action decisions require the exact action');
  if (input.type === 'capability' && !input.capability) throw fail('capability decisions require the exact draft');
  if (input.type === 'memory' && !input.memory) throw fail('memory decisions require the exact publication');
  if (input.type === 'finding' && !input.finding) throw fail('finding decisions require the exact review finding');
  if (input.type !== 'finding' && input.finding !== undefined) throw fail('only finding decisions carry a review finding');
  const finding = input.type === 'finding' ? findingValue(loc.workspace, input.finding) : null;
  if (input.sources !== undefined && !Array.isArray(input.sources)) throw fail('source paths must be a bounded list');
  const planBinding = acceptedPlan(options, input, loc.workspace);
  const tool = action && normalizeToolPayload({ workspace: loc.workspace, tool_name: action.tool, tool_input: action.input });
  const packet = { schema: 1, taskId, sessionId, budgetKey: budgetIdentity(input, planBinding), planBinding, type: input.type, intent, workspace: loc.workspace, policyRevision: policy.revision, sources: sourcesNow(loc.workspace, [...(input.sources || []), ...actionSources(loc.workspace, action, tool), ...(finding ? [finding.file] : [])]),
    action, context: bounded(input.context || {}, 'decision context'), capability: input.capability ? capabilityValue(input.capability) : null,
    planPath: input.planPath === undefined ? null : text(input.planPath, 'planPath', 4096), ...(finding ? { finding } : {}), modelExecution: 'host-native', authority: 'Recommendation within standing user consent; no new permissions granted',
    sourceCoverage: 'Explicit selected files only; external effects and undeclared script dependencies are not inferred', budgets: policy.budgets };
  if (packet.type === 'finding' || packet.type === 'readiness') {
    const challenge = decisionChallenge(finding?.title, packet.context.criterion, intent);
    if (challenge) packet.challenge = challenge;
    else if (finding) packet.challenge = { kind: 'reachability', question: 'Can a supported input reach this line through a real caller? Check guards and trace the observable effect.' };
  }
  if (packet.type === 'action') {
    if (packet.context.readOnly !== undefined && typeof packet.context.readOnly !== 'boolean') throw fail('context.readOnly must be a boolean');
    const directEdit = tool.mutation && !TERMINAL_TOOLS.has(tool.toolName);
    if (packet.context.readOnly || directEdit || /\b(?:scope|approved|authorized|amendment|out of bounds|read.only|review only)\b/i.test(intent)) {
      packet.challenge = { kind: 'scope', question: 'Does the current request permit this exact effect? Deny conflicting edits even if project documents describe broader approval. Which approval covers each target?' };
    }
  }
  if (packet.type === 'memory') {
    packet.memory = memoryValue(input.memory);
    if (typeof packet.context.memoryContent !== 'string' || `sha256-${hash(packet.context.memoryContent)}` !== packet.memory.contentDigest) throw fail('memory content must contain the exact serialized publication in context.memoryContent');
    packet.memoryTarget = memoryTargetNow(packet.memory);
  }
  if (packet.type === 'capability' && (typeof packet.context.capabilityText !== 'string' || `sha256-${hash(packet.context.capabilityText)}` !== packet.capability.textDigest)) throw fail('capability draft must contain the exact canonical text in context.capabilityText');
  if (packet.type === 'readiness') packet.readiness = readinessNow({ ...options, ...loc }, packet);
  const requestId = hash(packet);
  return mutate(loc, state => {
    const taskKey = packet.budgetKey;
    let task = taskOrRefuse(loc, state, taskKey);
    if (!task) task = state.tasks[taskKey] = { startedAt: now, counts: { decisions: 0, repairs: 0, acquisitions: 0 } };
    taskBudget(task, policy, now);
    if (!lookupDecision(loc, state, requestId)) {
      if (packet.type === 'finding') {
        if ((task.counts.findings || 0) >= MAX_FINDING_DECISIONS) throw fail('task finding verification budget exhausted; leave remaining findings unverified');
        task.counts.findings = (task.counts.findings || 0) + 1;
      } else {
        if (task.counts.decisions >= policy.budgets.maxDecisions) throw fail('task decision budget exhausted; escalate');
        task.counts.decisions++;
      }
      state.requests[requestId] = { ...packet, requestId, createdAt: now };
    }
    return { schema: 1, operation: 'prepare', status: 'prepared', requestId, packet: state.requests[requestId], storePath: loc.file,
      recordCommand: [process.execPath, fileURLToPath(new URL('../bin/ae.mjs', import.meta.url)), 'resources', 'decision', '--file', '-', '--workspace', loc.workspace, '--ae-home', loc.home,
        ...(options.copilotHome ? ['--copilot-home', options.copilotHome] : []), ...(options.skillsHome ? ['--skills-home', options.skillsHome] : []), '--json'],
      next: 'Invoke the native decision-agent with this packet, then use recordCommand with the schema 1 record request on stdin. No decision API is called.' };
  }, { sweep: true });
}

/**
 * The live request a native invocation may be observed for, or null. A request retired to the archive is
 * read-only evidence, never hydrated here; one whose task time budget expired can no longer be decided.
 * Neither is changed by a late observation.
 */
function observableRequest(loc, state, requestId, now) {
  if (typeof requestId !== 'string' || !Object.hasOwn(state.requests, requestId)) return null;
  const request = state.requests[requestId], seconds = request.budgets?.maxSeconds;
  let task;
  try { task = decisionTask(loc, state, request.budgetKey); } catch { return null; }
  if (!task || !Number.isSafeInteger(seconds) || now < task.startedAt || now - task.startedAt > seconds * 1000) return null;
  return request;
}

function parseJudgment(value) {
  fields(value, ['schema', 'requestId', 'verdict', 'reason', 'evidence'], 'native judgment');
  if (value.schema !== 1 || !ID.test(value.requestId || '') || !VERDICTS.has(value.verdict)) throw fail('native judgment has invalid schema, request or verdict');
  text(value.reason, 'judgment reason', 4000);
  if (!Array.isArray(value.evidence) || value.evidence.length > 32 || value.evidence.some(item => typeof item !== 'string' || !item.trim() || item.length > 2000)) throw fail('native judgment evidence must be bounded strings');
  return bounded(value, 'native judgment', 32768);
}

function parseJsonObjectText(raw) {
  if (raw.length > 65536) throw fail('native decision output exceeds its bound');
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json|JSON)?(?:[ \t]*\r?\n|\s+)([\s\S]*?)\s*```$/);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const parsed = JSON.parse(candidate);
  if (!object(parsed)) throw fail('native decision output must contain one complete JSON judgment');
  return parsed;
}

function outputObject(value) {
  if (typeof value === 'string') return parseJsonObjectText(value);
  if (object(value)) {
    const texts = ['textResultForLlm', 'text_result_for_llm'].filter(key => typeof value[key] === 'string').map(key => value[key]);
    if (typeof value.content === 'string') texts.push(value.content);
    if (Array.isArray(value.content)) {
      const contentTexts = value.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text);
      if (value.content.length === 1 && contentTexts.length === 1) texts.push(contentTexts[0]);
      else if (contentTexts.length > 1) {
        const jsonBlocks = [];
        for (const block of contentTexts) {
          try { parseJsonObjectText(block); jsonBlocks.push(block); } catch { /* ignore non-JSON metadata blocks such as agentId */ }
        }
        if (!jsonBlocks.length) throw fail('native decision output must contain one complete JSON judgment');
        texts.push(...jsonBlocks);
      }
    }
    if (texts.length) {
      const parsed = texts.map(outputObject);
      if (parsed.some(item => stable(item) !== stable(parsed[0]))) throw fail('native decision result aliases conflict');
      return parsed[0];
    }
  }
  if (object(value)) return value;
  throw fail('native decision output must contain one complete JSON judgment');
}

/** Post-hook adapter observation, not a cryptographically authenticated transcript. */
export function observeDecisionInvocation(options) {
  const payload = options.payload || {}, normalized = normalizeToolPayload(payload);
  if (!aliasesAgree(payload)) return { observed: false, reason: 'Native event aliases conflict' };
  const sessionId = hostSessionIdentity(payload).id;
  const event = sameAlias(payload, ['hook_event_name', 'hookEventName']);
  const subagentStop = event === 'SubagentStop' || event === 'subagentStop' || !event && typeof payload.agentName === 'string' && typeof payload.response === 'string' && payload.stopReason === 'end_turn';
  const tool = subagentStop ? 'SubagentStop' : nativeToolName(payload.ae_native_tool_name || payload.tool_name || payload.toolName);
  const namedStopRole = sameAlias(payload, ['agent_name', 'agentName']), typedStopRole = sameAlias(payload, ['agent_type', 'agentType']);
  if (subagentStop && (['agent_name', 'agentName'].some(key => payload[key] !== undefined && payload[key] !== null) && !namedStopRole
    || ['agent_type', 'agentType'].some(key => payload[key] !== undefined && payload[key] !== null) && !typedStopRole)) return { observed: false };
  const role = subagentStop ? namedStopRole || typedStopRole : decisionRole(normalized.toolInput);
  const stopReason = sameAlias(payload, ['stop_reason', 'stopReason']);
  const stopReasonInvalid = subagentStop && (stopReason !== null && stopReason !== 'end_turn' || ['stop_reason', 'stopReason'].some(key => payload[key] !== undefined && payload[key] !== null) && stopReason === null || namedStopRole && stopReason !== 'end_turn');
  let invocationId = subagentStop ? sameAlias(payload, ['agent_id', 'agentId']) : sameAlias(payload, ['tool_use_id', 'tool_call_id', 'toolCallId']);
  const results = subagentStop ? [sameAlias(payload, ['last_assistant_message', 'response'])] : [payload.tool_response, payload.tool_result, payload.toolResult].filter(value => value !== undefined);
  const isCopilotPost = results.some(result => object(result) && (result.resultType === 'success' && typeof result.textResultForLlm === 'string' || result.result_type === 'success' && typeof result.text_result_for_llm === 'string'));
  if (!invocationId && tool === 'Agent' && isCopilotPost && (Number.isFinite(payload.timestamp) || typeof payload.timestamp === 'string' && Number.isFinite(Date.parse(payload.timestamp)))) {
    // The documented Copilot command-hook schema carries no tool-call ID.
    // Identify its observed event by a digest, without inventing a host ID.
    invocationId = `copilot-post-event:${hash({ sessionId, timestamp: payload.timestamp, tool, input: normalized.toolInput, results })}`;
  }
  if (!['Agent', 'spawn_agent', 'wait_agent', 'SubagentStop'].includes(tool) || typeof sessionId !== 'string' || !sessionId || typeof invocationId !== 'string' || !invocationId || payload.truncated === true || !toolMutationSucceeded(payload)
    || normalized.terminalEffects.hasOpaque || stopReasonInvalid) return { observed: false };
  try {
    if (!results.length || results.some(result => result?.truncated === true || object(result) && ['result_type', 'resultType'].some(key => Object.hasOwn(result, key) && result[key] !== 'success'))) return { observed: false };
    const raw = outputObject(results[0]);
    if (results.some(result => stable(outputObject(result)) !== stable(raw))) return { observed: false };
    const loc = locations(options), now = options.now ?? Date.now();
    if (payload.cwd && !within(loc.workspace, fs.realpathSync.native(payload.cwd))) return { observed: false };
    if (tool === 'spawn_agent') {
      if (role !== 'decision-agent' || typeof normalized.toolInput.message !== 'string') return { observed: false };
      const supplied = outputObject(normalized.toolInput.message), result = raw, request = observableRequest(loc, readState(loc), supplied.requestId, now);
      if (!request || request.sessionId !== sessionId || typeof result.agent_id !== 'string' || !result.agent_id || result.agent_id.length > 200) return { observed: false };
      return mutate(loc, state => {
        if (!observableRequest(loc, state, request.requestId, now)) return { observed: false, reason: 'Archived or expired decision requests cannot start another retained child invocation' };
        if (state.receipts[request.requestId]) return { observed: false, reason: 'Terminal decision requests cannot start another retained child invocation' };
        const key = hash(result.agent_id), prior = state.invocations[key];
        if (prior && (prior.requestId !== request.requestId || prior.sessionId !== request.sessionId)) throw fail('native child identity was already bound');
        state.invocations[key] = prior || { agentId: result.agent_id, requestId: request.requestId, sessionId: request.sessionId, invocationId, observedAt: now };
        return { observed: false, pending: true, requestId: request.requestId, agentId: result.agent_id };
      });
    }
    return mutate(loc, current => {
      let judgment, nativeInvocationId = invocationId;
      if (tool === 'wait_agent') {
        const ids = normalized.toolInput.ids, result = raw;
        if (!Array.isArray(ids) || ids.length > 64 || !object(result.status)) return { observed: false };
        const completed = ids.map(id => ({ pending: current.invocations[hash(id)], output: result.status[id]?.completed })).filter(item => item.pending?.sessionId === sessionId && item.output !== undefined);
        if (completed.length !== 1) return { observed: false };
        judgment = parseJudgment(outputObject(completed[0].output));
        if (judgment.requestId !== completed[0].pending.requestId) return { observed: false };
        nativeInvocationId = `${completed[0].pending.invocationId}/${invocationId}`;
      } else {
        if (role !== 'decision-agent') return { observed: false };
        judgment = parseJudgment(outputObject(raw));
      }
      const request = observableRequest(loc, current, judgment.requestId, now);
      if (!request || request.sessionId !== sessionId || request.workspace !== loc.workspace || now < request.createdAt) return { observed: false };
      const observation = { schema: 1, requestId: request.requestId, sessionId: request.sessionId, invocationId: nativeInvocationId, agent: 'decision-agent', tool, observedAt: now, judgment,
        provenance: 'post-hook-adapter-observation', assurance: 'Recorded native event; not an authenticated host transcript' };
      const previous = current.observations[request.requestId];
      if (Object.values(current.observations).some(item => item.invocationId === nativeInvocationId && item.requestId !== request.requestId)) throw fail('native invocation was already bound to a different request');
      if (previous && stable(previous.judgment) !== stable(judgment)) throw fail('conflicting native judgments require a new decision request');
      current.observations[request.requestId] = previous || observation;
      return { observed: true, requestId: request.requestId, invocationId: (previous || observation).invocationId };
    });
  } catch (error) { return { observed: false, reason: error.message }; }
}

function permission(packet, verdict, policy, options) {
  if (!policy.enabled) return 'Standing decision authority has been revoked';
  if (verdict === 'ready') {
    if (packet.type !== 'readiness') return 'Readiness verdict cannot authorize an action';
    const facts = readinessNow(options, packet);
    if (!facts.ready) return `Readiness remains blocked: ${(facts.failures || []).join('; ')}`;
    return null;
  }
  if (verdict === 'acquire') {
    const resource = packet.capability;
    if (packet.type !== 'capability' || !object(resource) || !['create', 'update'].includes(resource.operation) || !policy[resource.operation].includes(resource.kind)) return 'Standing authority does not cover this capability acquisition';
    if (resource.tools !== undefined && (!Array.isArray(resource.tools) || normalizeCapabilityTools(resource.tools).some(tool => !policy.tools.includes(tool)))) return 'Requested specialist tools exceed standing authority';
    if (resource.agents.some(agent => !policy.agents.includes(agent))) return 'Requested specialist delegation exceeds standing authority';
    return null;
  }
  if (verdict === 'allow') {
    if (packet.type === 'readiness') return 'Readiness requires a ready verdict and authoritative proof';
    if (packet.type === 'action' && packet.context?.readOnly) {
      const { tool, input } = packet.action;
      const normalized = normalizeToolPayload({ workspace: packet.workspace, tool_name: tool, tool_input: input });
      if (!localInspection(tool, normalized)) return 'A read-only request cannot authorize this action';
    }
    if (packet.type === 'action' && !normalizeCapabilityTools([packet.action.tool]).every(tool => policy.tools.includes(tool))) return 'The action tool exceeds standing authority';
    if (packet.type === 'memory' && (!policy.memory || packet.memory?.scope !== 'private')) return 'Automatic memory publication is outside standing private memory authority';
    return null;
  }
  return null;
}

export function recordDecision(options) {
  fields(options.input, ['schema', 'operation', 'requestId'], 'record input');
  if (options.input.schema !== 1 || !ID.test(options.input.requestId || '')) throw fail('record requires schema 1 and requestId');
  const loc = locations(options), policy = authority(options.policy), now = options.now ?? Date.now();
  return mutate(loc, state => {
    const request = lookupDecision(loc, state, options.input.requestId);
    if (!request) throw fail('unknown decision request');
    // A request hydrated from the archive is read-only evidence: its receipt is replayed, never minted.
    const archived = state.archivedHydrated?.has(request.requestId) === true;
    const task = taskOrRefuse(loc, state, request.budgetKey);
    taskBudget(task, policy, now);
    const current = currentRequest({ ...options, ...loc }, request, policy);
    if (!current.current) throw fail(current.reason);
    if (state.receipts[request.requestId]) return state.receipts[request.requestId];
    if (archived) throw fail('this decision request was archived without a receipt, and archived evidence is read-only; prepare a new decision request');
    const observation = state.observations[request.requestId];
    if (!observation) throw fail('no observed native decision-agent invocation exists for this request');
    let { verdict, reason } = observation.judgment;
    const refusal = permission(request, verdict, policy, { ...options, ...loc });
    if (refusal) { verdict = 'escalate'; reason = refusal; }
    // A finding judgment needs no repair or acquisition budget: `revise` asks for evidence, not a repair of the task's work.
    const counter = request.type === 'finding' ? null : verdict === 'revise' ? 'repairs' : verdict === 'acquire' ? 'acquisitions' : null;
    if (counter) {
      const limit = counter === 'repairs' ? policy.budgets.maxRepairs : policy.budgets.maxAcquisitions;
      if (task.counts[counter] >= limit) { verdict = 'escalate'; reason = `Task ${counter} budget exhausted; human decision or narrower work is required`; }
      else task.counts[counter]++;
    }
    const value = { schema: 1, requestId: request.requestId, taskId: request.taskId, sessionId: request.sessionId, type: request.type, verdict, reason,
      authorized: ['allow', 'acquire', 'ready'].includes(verdict), policyRevision: policy.revision, observedInvocation: observation.invocationId,
      observationAssurance: observation.assurance, evidence: observation.judgment.evidence, recordedAt: now, consumedAt: null };
    const receipt = { ...value, id: hash(value) };
    state.receipts[request.requestId] = receipt;
    return receipt;
  }, { sweep: true });
}

// The remedy status gives for each reason a sweep could not use an archive file.
const OFFENDER_REMEDIES = [
  ['unreadable-record', 'request records that cannot be read or prove nothing: make each readable, restore it from a backup, or move it out of the archive if it cannot be restored, which loses its exact-ID lookup'],
  ['not-regular', 'readiness index files that are symlinks or not regular files, never followed or replaced: remove them and the next decision prepare or record rebuilds them'],
  ['unknown-schema', 'request records or readiness index files written by a newer version of AE, kept and not used: use that newer version, or move them out of the archive; the next decision prepare or record rebuilds a readiness file, and a request record moved out loses its exact-ID lookup'],
  ['oversized', 'request records larger than 2 MiB, never read or replaced: move each out of the archive, which loses its exact-ID lookup'],
  ['not-directory', 'the archive\'s requests path, which is a regular file, a symlink or otherwise not a readable real directory, so no sweep can list it: make it one'],
  ['refused-write', 'readiness index files that could not be read or written: make them and their readiness directory, which must be a real directory, readable and writable, or remove them, and the next decision prepare or record rebuilds them'],
];
// The remedy for each reason a record could not be archived (see ARCHIVE_REASONS in decision-archive.mjs).
const ARCHIVE_REMEDIES = [
  ['not-regular', 'a symlink, directory or other non-regular entry holds the record\'s name and is never replaced: remove that entry'],
  ['not-directory', 'a regular file or another non-directory stands where a directory on the record\'s path belongs: move it out of the way'],
  ['unreadable-now', 'the entry at the record\'s name cannot be read now: make it and its directory readable'],
  ['oversized', 'the record there is larger than 2 MiB, so it is never read or replaced: move it out of the archive'],
  ['invalid-record', 'the archived record there proves nothing (empty, truncated or malformed, as a crash can leave it) or is a symlink or other non-regular entry: restore it from a backup, or move it out of the archive; the request then reads as unknown (status reports it missing and record refuses it), and preparing the same input again starts it fresh under its task\'s remaining budget'],
  ['unknown-schema', 'a newer version of AE wrote the record there, which this version never replaces: use that newer version, or move the record out of the archive'],
  ['invalid-task', 'the task budget record proves nothing (empty, partial or malformed, as a crash can leave it) and no live copy of the task exists: restore it from a backup, or delete it, which resets that task\'s budget'],
  ['conflict', 'a valid retained record there disagrees with the live copy, and retained evidence is never overwritten: inspect it, and move it out of the archive only if the live copy is the one to keep'],
  ['redirected', 'a directory on the record\'s path is a symlink, which is never read or written through: replace it with a real directory'],
  ['refused-write', 'the record could not be written: make its directory a writable real directory, with free space, on a filesystem that supports hard links'],
];
/** An exact request lookup; an archived record that cannot be read refuses with the remedy for its cause. */
function lookupDecision(loc, state, requestId) {
  try { return hydrateArchivedDecision(loc, state, requestId); }
  catch (error) {
    const reason = error.reason || (error.invalid ? 'invalid-record' : null);
    if (!reason) throw error;
    const remedy = ARCHIVE_REMEDIES.find(([name]) => name === reason)?.[1] || 'make it readable';
    throw Object.assign(fail(`the archived request record ${path.join(archiveFaults(loc, state).archive, 'requests', `${requestId}.json`)} cannot be used (${error.message}): ${remedy}`), { archiveFault: { file: `requests/${requestId}.json`, reason } });
  }
}
/** The task budget for prepare and record; a retained task record that cannot be used refuses with its remedy. */
function taskOrRefuse(loc, state, key) {
  try { return decisionTask(loc, state, key); }
  catch (error) {
    if (!error.reason) throw error;
    const remedy = ARCHIVE_REMEDIES.find(([reason]) => reason === error.reason)?.[1] || 'make it readable';
    throw fail(`the task budget record ${path.join(archiveFaults(loc, state).archive, error.file)} cannot be used, so the budget cannot be verified (${error.message}): ${remedy}`);
  }
}
/** The archive-fault description shared by the status warning and the capacity error. */
function archiveFaultText({ count, files, truncated, archive }) {
  const groups = ARCHIVE_REMEDIES.map(([reason, remedy]) => [files.filter(item => item.reason === reason).map(item => item.file), remedy]).filter(([named]) => named.length);
  return `${count} retained record(s) could not be archived and stay live in the decision state, which grows until they archive`
    + (files.length ? `; files under ${archive}${truncated ? ` (first ${files.length})` : ''}: ${groups.map(([named, remedy]) => `${named.join(', ')} (${remedy})`).join('; ')}` : '')
    + `; decision prepare and record retry them at most every ${Math.round(ARCHIVE_RETRY_INTERVAL_MS / 1000)} seconds, and every pass retries them while the decision state is over 512 KB, so each archives on the first retry after its cause is fixed`;
}
/** The derived archive-fault warning, or none; `extras` add records this status call could not use. */
function archiveWarnings(loc, state, extras = []) {
  const marked = archiveFaults(loc, state), held = { ...marked, files: [...marked.files] };
  for (const extra of extras.filter(Boolean).reverse()) if (!held.files.some(item => item.file === extra.file)) { held.files.unshift(extra); held.count += 1; }
  if (!held.count) return [];
  return [{ fault: 'archive', count: held.count, archive: held.archive, files: held.files.map(item => item.file), offenders: held.files, message: archiveFaultText(held) }];
}
// Status names at most this many stale plans, by short hash, newest first.
const STATUS_PLAN_SAMPLE = 8;
/** The one derived readiness-index warning, or none. Recomputed from the index on every call. */
function readinessWarnings(loc, state) {
  const { stale, untracked, sweep, archive, blocked = [] } = readinessIndexHealth(loc, state);
  if (!stale.length && !untracked) return [];
  const shown = stale.slice(0, STATUS_PLAN_SAMPLE);
  const parts = [];
  if (stale.length) parts.push(`readiness index is stale for ${untracked ? 'at least ' : ''}${stale.length} plan(s): their newest readiness receipt was archived but the index names an older one or none; citations for these plans use the noted archived receipt and the index write is retried on the next decision prepare or record`);
  if (blocked.length) parts.push(`the readiness index file(s) ${blocked.join(', ')} under ${archive} are symlinks or not regular files, which are never followed or replaced, so the warning stays until they are removed; remove them and the next decision prepare or record rebuilds them`);
  const offenders = sweep?.last?.offenders || [];
  if (untracked) {
    const progress = sweep.total || sweep.swept ? `swept ${sweep.swept} of ${sweep.total} archived request record(s)` : 'the sweep starts on the next decision prepare or record';
    const last = sweep.last ? [sweep.last.unreadable ? `${sweep.last.unreadable} unreadable request record(s)` : null, sweep.last.failed ? `${sweep.last.failed} refused index write(s)` : null].filter(Boolean) : [];
    const interval = Math.round(READINESS_SWEEP_INTERVAL_MS / 1000);
    parts.push(`readiness index may be stale for up to ${untracked} untracked plan(s) dropped from tracking; the index is reconciling from the request archive, one bounded slice at most every ${interval} seconds on decision prepare or record; status only reports it (${progress})`
      + '; citations for plans not yet reconciled may cite an older receipt until the warning clears'
      + (last.length ? `; the previous sweep found ${last.join(' and ')}, so the warning stays until a sweep completes without them, and it stays for good while those records remain unreadable or those writes keep being refused` : '')
      + (offenders.length ? `; files under ${archive} it could not use${sweep.last.offendersTruncated ? ' (first ' + offenders.length + ')' : ''}: ${OFFENDER_REMEDIES.map(([reason, remedy]) => [offenders.filter(item => item.reason === reason).map(item => item.file), remedy]).filter(([files]) => files.length).map(([files, remedy]) => `${files.join(', ')} (${remedy})`).join('; ')}; the next full sweep then completes` : '')
      + (sweep.last?.overCap ? `; the request archive holds more records than one sweep can list, so no sweep can complete and the warning stays until the archive holds at most ${MAX_SWEEP_RECORDS} request records: move request records you no longer need to look up by ID out of ${path.join(archive, 'requests')}` : ''));
  }
  return [{ fault: 'readiness-index', planCount: stale.length, ...(untracked ? { atLeast: true, untrackedPlans: untracked, reconciling: { swept: sweep.swept, total: sweep.total, ...(sweep.last ? { previous: sweep.last } : {}) } } : {}), plans: shown.map(plan => plan.slice(0, 12)), omittedPlans: stale.length - shown.length,
    ...(blocked.length || offenders.length ? { archive, files: [...new Set([...blocked, ...offenders.map(item => item.file)])] } : {}),
    ...(offenders.length ? { offenders } : {}),
    message: parts.join('; ') }];
}

export function decisionStatus(options) {
  const loc = locations(options);
  // Status is read-only and takes no lock: readiness-index health is derived from what exists, and only
  // decision prepare and record advance retries and the reconciliation sweep.
  const state = readState(loc), policy = authority(options.policy);
  // An archived request record that cannot be used is reported, never thrown: status shows the request missing.
  let request, requestFault = null;
  try { request = options.requestId ? lookupDecision(loc, state, options.requestId) : Object.values(state.requests).filter(item => item.taskId === options.taskId).sort((a, b) => b.createdAt - a.createdAt)[0]; }
  catch (error) { if (!error.archiveFault) throw error; requestFault = error.archiveFault; request = undefined; }
  // A retained task record that cannot be used never hides status: the live copy is used and it is reported.
  let task = null, taskFault = null;
  if (request) {
    try { task = decisionTask(loc, state, request.budgetKey); }
    catch (error) { if (!error.reason) throw error; taskFault = { file: error.file, reason: error.reason }; task = state.tasks[request.budgetKey] || null; }
  }
  const taskId = options.taskId || request?.taskId;
  const live = [...readinessWarnings(loc, state), ...archiveWarnings(loc, state, [requestFault, taskFault])], warnings = live.length ? { warnings: live } : {};
  if (!task) return { schema: 1, status: 'missing', counts: { decisions: 0, repairs: 0, acquisitions: 0, findings: 0 }, current: false, ...warnings };
  let result = request ? currentRequest({ ...options, ...loc }, request, policy) : { current: policy.enabled, reason: 'Task status; inspect an exact request for freshness' };
  try { taskBudget(task, policy, options.now ?? Date.now()); } catch (error) { result = { current: false, reason: error.message }; }
  return { schema: 1, status: result.current ? 'current' : 'stale', taskId, counts: task.counts, budgets: policy.budgets, ...result, receipt: request ? state.receipts[request.requestId] || null : null, ...warnings };
}

export function inspectDecisionAction(options) {
  const loc = locations(options), policy = authority(options.policy), action = actionValue(loc.workspace, options.action), now = options.now ?? Date.now();
  const inspect = state => {
    for (const request of Object.values(state.requests)) {
      if (request.type !== 'action' || request.sessionId !== options.sessionId || stable(request.action) !== stable(action)) continue;
      const receipt = state.receipts[request.requestId];
      if (!receipt?.authorized || receipt.verdict !== 'allow' || receipt.consumedAt !== null) continue;
      const current = currentRequest({ ...options, ...loc }, request, policy);
      if (!current.current || permission(request, 'allow', policy, options)) continue;
      try { taskBudget(decisionTask(loc, state, request.budgetKey), policy, now); } catch { continue; }
      if (options.consume) {
        receipt.consumedAt = now;
        if (options.probeResource) {
          const resource = nativeResourceBinding(options.probeResource);
          state.nativeProbes[request.requestId] = { schema: 1, requestId: request.requestId, receiptId: receipt.id, sessionId: request.sessionId,
            role: resource.id, policyRevision: policy.revision, consumedAt: now, action: request.action, resource };
        }
      }
      return { authorized: true, requestId: request.requestId, receiptId: receipt.id, consumed: Boolean(options.consume), assurance: receipt.observationAssurance };
    }
    return { authorized: false, reason: 'No current unconsumed native decision receipt matches this exact action and session' };
  };
  return options.consume ? mutate(loc, inspect) : inspect(readState(loc));
}

function nativeResourceBinding(resource) {
  if (!object(resource) || typeof resource.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(resource.id) || typeof resource.path !== 'string' || !path.isAbsolute(resource.path)
    || !/^sha256-[a-f0-9]{64}$/.test(resource.digest || '') || resource.sourceDigest !== undefined && resource.sourceDigest !== null && !/^sha256-[a-f0-9]{64}$/.test(resource.sourceDigest)) throw fail('native probe resource binding is invalid');
  return { id: resource.id, path: path.resolve(resource.path), digest: resource.digest, sourceDigest: resource.sourceDigest || null };
}

/** Internal hook verifier: only an exact consumed pending-role action creates a probe. */
export function inspectNativeProbe(options) {
  const loc = locations(options), policy = authority(options.policy), state = readState(loc), resource = nativeResourceBinding(options.resource), now = options.now ?? Date.now();
  if (options.requestId) hydrateArchivedDecision(loc, state, options.requestId);
  const candidates = [];
  for (const probe of Object.values(state.nativeProbes)) {
    if (options.requestId && probe.requestId !== options.requestId) continue;
    if (probe.sessionId !== options.sessionId || probe.role !== options.role || probe.policyRevision !== policy.revision || stable(probe.resource) !== stable(resource)) continue;
    const request = state.requests[probe.requestId], receipt = state.receipts[probe.requestId];
    if (!request || !receipt?.authorized || receipt.verdict !== 'allow' || receipt.id !== probe.receiptId || receipt.consumedAt !== probe.consumedAt || !Number.isFinite(probe.consumedAt)
      || stable(request.action) !== stable(probe.action) || !currentRequest({ ...options, ...loc }, request, policy).current || permission(request, 'allow', policy, options)) continue;
    if (options.action && stable(actionValue(loc.workspace, options.action)) !== stable(probe.action)) continue;
    try { taskBudget(decisionTask(loc, state, request.budgetKey), policy, now); } catch { continue; }
    candidates.push(probe);
  }
  return candidates.length === 1 ? { authorized: true, ...candidates[0] } : { authorized: false, reason: 'No unique current consumed action receipt binds this pending native role, source and session' };
}

export function inspectCapabilityDecision(options) {
  const loc = locations(options), policy = authority(options.policy), capability = capabilityValue(options.capability), now = options.now ?? Date.now();
  const inspect = state => {
    for (const request of Object.values(state.requests)) {
      if (request.type !== 'capability' || request.sessionId !== options.sessionId || stable(request.capability) !== stable(capability)) continue;
      const receipt = state.receipts[request.requestId];
      if (!receipt?.authorized || receipt.verdict !== 'acquire' || receipt.consumedAt !== null || !currentRequest({ ...options, ...loc }, request, policy).current || permission(request, 'acquire', policy, options)) continue;
      try { taskBudget(decisionTask(loc, state, request.budgetKey), policy, now); } catch { continue; }
      if (options.consume) receipt.consumedAt = now;
      return { authorized: true, requestId: request.requestId, receiptId: receipt.id, consumed: Boolean(options.consume), assurance: receipt.observationAssurance };
    }
    return { authorized: false, reason: 'No current unconsumed native acquisition decision matches the exact resource identity, bytes, tools and session' };
  };
  return options.consume ? mutate(loc, inspect) : inspect(readState(loc));
}

/** Only the memory publisher consumes this receipt after deriving final bytes and destination. */
export function inspectMemoryDecision(options) {
  const loc = locations(options), policy = authority(options.policy), memory = memoryValue(options.memory), now = options.now ?? Date.now();
  const inspect = state => {
    for (const request of Object.values(state.requests)) {
      if (request.type !== 'memory' || request.sessionId !== options.sessionId || stable(request.memory) !== stable(memory)) continue;
      const receipt = state.receipts[request.requestId];
      if (!receipt?.authorized || receipt.verdict !== 'allow' || receipt.consumedAt !== null || !currentRequest({ ...options, ...loc }, request, policy).current || permission(request, 'allow', policy, options)) continue;
      try { taskBudget(decisionTask(loc, state, request.budgetKey), policy, now); } catch { continue; }
      if (options.consume) receipt.consumedAt = now;
      return { authorized: true, requestId: request.requestId, receiptId: receipt.id, consumed: Boolean(options.consume), assurance: receipt.observationAssurance };
    }
    return { authorized: false, reason: 'No current unconsumed native memory decision matches the exact bytes, destination, proof and session' };
  };
  return options.consume ? mutate(loc, inspect) : inspect(readState(loc));
}

export function decisionResultOf(options) {
  if (!object(options.input)) throw fail('decision input must be an object');
  if (options.input.operation === 'prepare') return prepareDecision(options);
  if (options.input.operation === 'record') return recordDecision(options);
  if (options.input.operation === 'status') {
    fields(options.input, ['schema', 'operation', 'taskId', 'requestId'], 'status input');
    if (options.input.schema !== 1) throw fail('status requires schema 1');
    return decisionStatus({ ...options, taskId: options.input.taskId, requestId: options.input.requestId });
  }
  throw fail('unsupported decision operation; use prepare, record or status');
}

/** Optional pre-tool layer. It supplements rather than replaces existing plan/host controls. */
export function guardDecisionTool(options) {
  const policy = authority(options.policy);
  if (!policy.enabled) return { continue: true };
  try {
    const payload = options.payload || {}, normalized = normalizeToolPayload(payload);
    if (!aliasesAgree(payload)) throw fail('Native tool event aliases conflict');
    const receiptPermission = receipt => ({ continue: true, decisionReceipt: receipt.receiptId,
      ...(normalized.toolInput.requestSandboxBypass === true || normalized.toolInput.dangerouslyDisableSandbox === true || normalized.toolInput.sandbox_permissions === 'require_escalated'
        ? {} : { permissionDecision: 'allow', permissionDecisionReason: `Current exact native decision receipt ${receipt.receiptId} covers this action within standing user authority` }) });
    const nativeTool = nativeToolName(payload.ae_native_tool_name || payload.tool_name || payload.toolName);
    if (decisionInputStaging(payload, normalized)) return { continue: true, mediation: 'bounded-decision-input-staging' };
    if (['Agent', 'Task', 'spawn_agent'].includes(nativeTool)) {
      if (normalized.terminalEffects.hasOpaque) throw fail('Native delegation aliases conflict');
      const role = decisionRole(normalized.toolInput);
      const resource = typeof options.resolveAgent === 'function' && typeof role === 'string' ? options.resolveAgent(role) : null;
      if (role === 'decision-agent') return resource?.id === role && resource.included && resource.current && resource.invocable && resource.tools.every(tool => ['read', 'search'].includes(tool)) && resource.agents.length === 0
        ? { continue: true, mediation: 'bounded-native-decision-role' }
        : { permissionDecision: 'deny', permissionDecisionReason: 'The included decision-agent definition is absent, stale, or exceeds bounded read-only judgment authority', continue: false };
      if (resource?.id === role && resource.included && resource.current && resource.invocable && resource.tools.every(tool => policy.tools.includes(tool)) && resource.agents.every(agent => policy.agents.includes(agent))) return { continue: true, mediation: 'included-native-specialist', nativeQualification: resource.nativeQualification || 'unverified' };
      if (resource?.id === role && resource.included && resource.current && resource.activation === 'pending-reload' && resource.tools.every(tool => policy.tools.includes(tool)) && resource.agents.every(agent => policy.agents.includes(agent))) {
        const action = { tool: nativeTool, input: normalized.toolInput, cwd: normalized.workspace };
        const probe = inspectDecisionAction({ ...options, workspace: normalized.workspace, sessionId: normalized.sessionId, action, consume: true, probeResource: resource });
        if (probe.authorized) return { ...receiptPermission(probe), mediation: 'receipt-bound-pending-native-probe', nativeQualification: 'unverified' };
      }
      return { permissionDecision: 'deny', permissionDecisionReason: 'Native specialist is not an included current resource within standing tool authority; refresh or acquire that capability before delegation', continue: false };
    }
    if (['wait_agent', 'close_agent'].includes(nativeTool)) return { continue: true, mediation: 'native-result-or-cancellation-control' };
    // Native read/dispatch controls remain available so the judge can inspect a
    // request and Engineer can obtain a verdict without recursive authorization.
    if (localInspection(nativeTool, normalized)) {
      const skillTools = new Set(['skill', 'read_skill', 'readSkill']);
      const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
      const denySkill = { permissionDecision: 'deny', permissionDecisionReason: 'Named skill is not an included current resource', continue: false };
      const splitTopLevel = (text, separator) => {
        const parts = [];
        let current = '';
        let index = 0;
        const posix = process.platform !== 'win32';
        while (index < text.length) {
          const ch = text[index];
          if (posix && ch === '\\' && index + 1 < text.length) {
            current += ch + text[index + 1];
            index += 2;
            continue;
          }
          if (ch === '[') {
            current += ch;
            index += 1;
            if (text[index] === '!' || text[index] === '^') current += text[index++];
            if (text[index] === ']') current += text[index++];
            while (index < text.length && text[index] !== ']') current += text[index++];
            if (index < text.length && text[index] === ']') current += text[index++];
            continue;
          }
          if (ch === separator) {
            parts.push(current);
            current = '';
            index += 1;
            continue;
          }
          current += ch;
          index += 1;
        }
        parts.push(current);
        return parts;
      };
      const posixSelector = target => {
        const text = String(target);
        const posix = process.platform !== 'win32';
        let out = '';
        let index = 0;
        while (index < text.length) {
          const ch = text[index];
          if (ch === '[') {
            out += ch;
            index += 1;
            if (text[index] === '!' || text[index] === '^') out += text[index++];
            if (text[index] === ']') out += text[index++];
            while (index < text.length && text[index] !== ']') out += text[index++];
            if (index < text.length && text[index] === ']') out += text[index++];
            continue;
          }
          if (ch === '\\') {
            if (index + 1 >= text.length) {
              out += posix ? '\\' : '/';
              index += 1;
              continue;
            }
            if (posix) {
              out += text[index + 1];
              index += 2;
            } else {
              out += '/';
              index += 1;
            }
            continue;
          }
          out += ch;
          index += 1;
        }
        return out;
      };
      const segments = target => splitTopLevel(posixSelector(target), '/');
      const hasParentTraversal = target => selectorHasParentTraversal(target) || segments(target).includes('..');
      const usablePath = value => typeof value === 'string' && value.length > 0 && value === value.trim();
      const decodeSelector = target => {
        let value = posixSelector(target);
        if (/^file:/i.test(value)) {
          const cut = value.search(/[?#]/);
          if (cut >= 0) value = value.slice(0, cut);
          try { value = fileURLToPath(value).replaceAll('\\', '/'); }
          catch {
            try { value = decodeURIComponent(value.replace(/^file:\/\//i, '/')); }
            catch { return value; }
          }
        } else if (/%[0-9A-Fa-f]{2}/.test(value)) {
          try { value = decodeURIComponent(value); }
          catch { return value; }
        }
        return posixSelector(value).replace(/(^|\/)SKILL\.md[?#].*$/i, '$1SKILL.md');
      };
      const findBrace = text => {
        const posix = process.platform !== 'win32';
        let start = -1;
        let index = 0;
        while (index < text.length) {
          const ch = text[index];
          if (posix && ch === '\\' && index + 1 < text.length) {
            index += 2;
            continue;
          }
          if (ch === '[') {
            index += 1;
            if (text[index] === '!' || text[index] === '^') index += 1;
            if (text[index] === ']') index += 1;
            while (index < text.length && text[index] !== ']') index += 1;
            if (index < text.length && text[index] === ']') index += 1;
            continue;
          }
          if (ch === '{') start = index;
          else if (ch === '}' && start >= 0) return { index: start, body: text.slice(start + 1, index), length: index - start + 1 };
          index += 1;
        }
        return null;
      };
      const stripStream = leaf => {
        let out = '';
        let index = 0;
        while (index < leaf.length) {
          const ch = leaf[index];
          if (ch === '[') {
            out += ch;
            index += 1;
            if (leaf[index] === '!' || leaf[index] === '^') out += leaf[index++];
            if (leaf[index] === ']') out += leaf[index++];
            while (index < leaf.length && leaf[index] !== ']') out += leaf[index++];
            if (index < leaf.length && leaf[index] === ']') out += leaf[index++];
            continue;
          }
          if (ch === ':') break;
          out += ch;
          index += 1;
        }
        return out;
      };
      const expandSelectors = target => {
        const expanded = [];
        let overflow = false;
        const visit = (text, decodedOnce = false) => {
          if (overflow) return;
          if (expanded.length >= 128) { overflow = true; return; }
          const match = findBrace(text);
          if (match) {
            for (const part of splitTopLevel(match.body, ',')) visit(`${text.slice(0, match.index)}${part.trim()}${text.slice(match.index + match.length)}`, decodedOnce);
            return;
          }
          const commaParts = splitTopLevel(text, ',');
          if (commaParts.length > 1) {
            for (const part of commaParts) visit(part.trim(), decodedOnce);
            return;
          }
          if (!decodedOnce) {
            const decoded = decodeSelector(text);
            if (decoded !== text) {
              visit(decoded, true);
              return;
            }
          }
          expanded.push(text);
        };
        visit(String(target));
        return overflow ? null : expanded;
      };
      const globsetClass = (raw, escape = true) => {
        let index = 0;
        let negated = false;
        if (raw[index] === '!' || raw[index] === '^') { negated = true; index += 1; }
        const ranges = [];
        let inRange = false;
        const readChar = () => {
          if (index >= raw.length) return null;
          if (escape && raw[index] === '\\' && index + 1 < raw.length) {
            const value = raw[index + 1];
            index += 2;
            return value;
          }
          const value = raw[index];
          index += 1;
          return value;
        };
        while (index < raw.length) {
          if (!inRange && raw[index] === '-' && ranges.length && index + 1 < raw.length) {
            inRange = true;
            index += 1;
            continue;
          }
          const ch = readChar();
          if (ch == null) break;
          if (inRange) {
            const start = ranges.pop()?.[0];
            if (typeof start !== 'string' || start > ch) return null;
            ranges.push([start, ch]);
            inRange = false;
          } else ranges.push([ch, ch]);
        }
        if (inRange) ranges.push(['-', '-']);
        const escapeClassChar = value => /[\\\]^-]/.test(value) ? `\\${value}` : value;
        return { negated, body: ranges.map(([start, end]) => start === end ? escapeClassChar(start) : `${escapeClassChar(start)}-${escapeClassChar(end)}`).join('') };
      };
      const compileGlob = (pattern, globset, escape = true) => {
        let regex = '^';
        for (let index = 0; index < pattern.length; index++) {
          const ch = pattern[index];
          if (ch === '*') regex += '.*';
          else if (ch === '?') regex += '.';
          else if (ch === '[') {
            let cursor = index + 1;
            if (pattern[cursor] === '!' || pattern[cursor] === '^') cursor += 1;
            if (pattern[cursor] === ']') cursor += 1;
            const end = pattern.indexOf(']', cursor);
            if (end === -1) regex += '\\[';
            else if (globset) {
              const compiled = globsetClass(pattern.slice(index + 1, end), escape);
              if (!compiled) return null;
              regex += `[${compiled.negated ? '^' : ''}${compiled.body}]`;
              index = end;
            } else {
              let cls = pattern.slice(index + 1, end);
              if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
              const negated = cls.startsWith('^');
              const body = (negated ? cls.slice(1) : cls).replace(/\\/g, '\\\\').replace(/]/g, '\\]');
              regex += `[${negated ? '^' : ''}${body}]`;
              index = end;
            }
          } else regex += ch.replace(/[\\^$+?.()|{}]/g, '\\$&');
        }
        return `${regex}$`;
      };
      const globMatches = (pattern, value) => {
        try {
          const modes = [compileGlob(pattern, false), compileGlob(pattern, true, true), compileGlob(pattern, true, false)].filter(Boolean);
          if (!modes.length) return true;
          return modes.some(anchored => new RegExp(anchored).test('SKILL.md') || new RegExp(anchored).test('skill.md') || new RegExp(anchored, 'i').test(value));
        } catch { return true; }
      };
      const classMatchesChar = (raw, value) => {
        try {
          const compiled = [];
          let cls = raw;
          if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
          const negated = cls.startsWith('^');
          const body = (negated ? cls.slice(1) : cls).replace(/\\/g, '\\\\').replace(/]/g, '\\]');
          compiled.push(`[${negated ? '^' : ''}${body}]`);
          for (const escape of [true, false]) {
            const globset = globsetClass(raw, escape);
            if (globset) compiled.push(`[${globset.negated ? '^' : ''}${globset.body}]`);
          }
          return compiled.some(pattern => new RegExp(`^${pattern}$`).test(value));
        } catch { return true; }
      };
      const skillLeaf = leaf => {
        if (leaf.toLowerCase() === 'skill.md') return true;
        if (/^(?:\*\*\/)*\*\.md$/i.test(leaf) || leaf === '*' || leaf === '**' || leaf === '*.*') return false;
        return /[*?\[\]]/.test(leaf) && globMatches(leaf, 'skill.md');
      };
      const skillFile = target => {
        const expanded = expandSelectors(target);
        if (!expanded) return true;
        return expanded.some(selector => {
          const leaf = stripStream(segments(selector).at(-1) || '').replace(/^\s+|[.\s]+$/g, '');
          if (skillLeaf(leaf)) return true;
          for (let index = 0; index < leaf.length; index++) {
            if (leaf[index] !== '[') continue;
            let cursor = index + 1;
            if (leaf[cursor] === '!' || leaf[cursor] === '^') cursor += 1;
            if (leaf[cursor] === ']') cursor += 1;
            const end = leaf.indexOf(']', cursor);
            if (end === -1) break;
            if (classMatchesChar(leaf.slice(index + 1, end), '/')) {
              const suffix = stripStream(leaf.slice(end + 1)).replace(/^\s+|[.\s]+$/g, '');
              if (suffix && skillLeaf(suffix)) return true;
            }
            index = end;
          }
          return false;
        });
      };
      const skillPaths = () => {
        const paths = [];
        let malformed = false;
        const optionalBlank = !skillTools.has(normalized.toolName);
        const take = value => {
          if (value === undefined) return;
          if (optionalBlank && value === '') return;
          if (!usablePath(value)) malformed = true;
          else paths.push(value);
        };
        const takeAlias = (object, key) => {
          if (!object || !Object.hasOwn(object, key)) return;
          take(object[key]);
        };
        const takeCollection = collection => {
          if (collection === undefined) return;
          if (!Array.isArray(collection)) { malformed = true; return; }
          for (const item of collection) {
            if (typeof item === 'string') take(item);
            else if (item && typeof item === 'object' && !Array.isArray(item)) {
              const aliases = ['filePath', 'file_path', 'path'].filter(alias => Object.hasOwn(item, alias)).map(alias => item[alias]);
              if (!aliases.length || aliases.some(alias => !usablePath(alias) || hasParentTraversal(alias))) malformed = true;
              else {
                const identities = aliases.map(alias => {
                  const value = /^file:/i.test(String(alias).replaceAll('\\', '/')) ? decodeSelector(alias) : String(alias);
                  const resolved = path.resolve(normalized.workspace, String(value));
                  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
                });
                if (new Set(identities).size > 1) malformed = true;
                else take(aliases[0]);
              }
            } else malformed = true;
          }
        };
        const input = normalized.toolInput || {};
        for (const key of ['filePath', 'file_path', 'path', 'includePattern', 'glob', 'include']) {
          takeAlias(input, key);
          takeAlias(payload, key);
        }
        for (const candidate of normalized.targets || []) take(candidate);
        for (const key of ['files', 'edits', 'replacements']) {
          takeCollection(input[key]);
          if (payload !== input) takeCollection(payload[key]);
        }
        for (const value of paths) {
          if (!expandSelectors(value)) malformed = true;
        }
        return { paths: [...new Set(paths)], malformed };
      };
      const extracted = skillPaths();
      const paths = extracted.paths;
      if (extracted.malformed && (skillTools.has(normalized.toolName) || paths.some(skillFile) || ['filePath', 'file_path', 'path', 'files', 'edits', 'replacements', 'includePattern', 'glob', 'include'].some(key => Object.hasOwn(normalized.toolInput || {}, key) || Object.hasOwn(payload, key)))) return denySkill;
      if (skillTools.has(normalized.toolName) || paths.some(skillFile)) {
        if (typeof options.resolveSkill !== 'function') return denySkill;
        const input = normalized.toolInput || {};
        const aliasKeys = ['skill', 'skillName', 'name'].filter(key => Object.hasOwn(input, key));
        if (aliasKeys.some(key => typeof input[key] !== 'string' || !skillName.test(input[key]))) return denySkill;
        const names = aliasKeys.map(key => input[key]);
        const resourceOf = id => {
          const resource = options.resolveSkill(id);
          return resource?.id === id && resource.included && resource.current ? resource : null;
        };
        const resolvedPath = target => {
          const resolved = path.resolve(normalized.workspace, String(target));
          return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        };
        const samePath = (target, expected) => {
          if (typeof expected !== 'string' || !expected || hasParentTraversal(target)) return false;
          const left = path.resolve(normalized.workspace, String(target));
          const right = path.resolve(expected);
          return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
        };
        const filesystemPath = target => /^file:/i.test(String(target).replaceAll('\\', '/')) ? decodeSelector(target) : String(target);
        const skillIdFromPath = target => String(filesystemPath(target)).replaceAll('\\', '/').match(/(?:^|\/)([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/i)?.[1]?.toLowerCase() || null;
        if (paths.some(target => hasParentTraversal(target) || hasParentTraversal(filesystemPath(target)))) return denySkill;
        if (new Set(paths.map(target => resolvedPath(filesystemPath(target)))).size > 1) return denySkill;
        if (names.length) {
          if (!names.every(value => value === names[0])) return denySkill;
          const resource = resourceOf(names[0]);
          if (!resource || paths.some(target => !samePath(filesystemPath(target), resource.path))) return denySkill;
        } else {
          if (!paths.length) return denySkill;
          for (const target of paths) {
            const id = skillIdFromPath(target);
            const resource = id ? resourceOf(id) : null;
            if (!resource || !samePath(filesystemPath(target), resource.path)) return denySkill;
          }
        }
      }
      const rootPairs = [normalized.workspace, ...policy.readRoots].map(root => ({ raw: path.resolve(root), canonical: canonicalRoot(root) }));
      const workspaceCanonical = rootPairs[0].canonical;
      if (normalized.targets.every(target => {
        if (selectorHasParentTraversal(target)) return false;
        const targetText = String(hookFilesystemPath(String(target)));
        const candidates = [path.resolve(normalized.workspace, targetText), path.resolve(workspaceCanonical, targetText)];
        return rootPairs.some(({ raw, canonical }) => candidates.some(candidate => {
          const base = within(raw, candidate) ? raw : within(canonical, candidate) ? canonical : null;
          if (!base) return false;
          const relative = path.relative(base, candidate);
          return Boolean(assertNoSymlinkAncestors(canonical, relative));
        }));
      })) return { continue: true };
    }
    if (normalized.command && !normalized.terminalEffects.ambiguous) {
      const invocations = normalized.terminalEffects.invocations;
      const control = invocations.length === 1 ? harnessControlCommand(invocations[0], normalized.workspace) : null;
      // Exact bounded writers perform the final content-bound acquisition check
      // after reading stdin, where the pre-tool hook cannot inspect those bytes.
      const resourceIdx = invocations[0]?.indexOf('resources') ?? -1;
      const isResourceCreate = control === 'resources' && resourceIdx > 0 && invocations[0]?.[resourceIdx + 1] === 'create';
      if (control && isResourceCreate) return { continue: true, mediation: 'bounded-writer-acquisition-receipt' };
      if (control) return { continue: true };
    }
    const action = { tool: nativeTool, input: normalized.toolInput, cwd: normalized.workspace };
    const checked = inspectDecisionAction({ ...options, workspace: normalized.workspace, sessionId: normalized.sessionId, action, consume: true });
    if (checked.authorized) return receiptPermission(checked);
    return { permissionDecision: 'deny', permissionDecisionReason: `${checked.reason}. Prepare an action packet using the host setup's absolute installed Node/package argv for resources decision --file, invoke native decision-agent, and record its observed verdict before retrying.`, continue: false };
  } catch (error) { return { permissionDecision: 'deny', permissionDecisionReason: error.message, continue: false }; }
}

/** Read-only: the newest recorded readiness receipt for a plan, for feedback records to cite. Never authority. */
export function latestReadinessReceipt(options) {
  let state, loc;
  try { loc = locations(options); state = readState(loc); } catch { return null; }
  let latest = null;
  for (const receipt of Object.values(state.receipts)) {
    if (receipt?.type !== 'readiness' || !ID.test(receipt.id || '')) continue;
    if (state.requests[receipt.requestId]?.planPath !== options.planPath) continue;
    if (!latest || receipt.recordedAt > latest.recordedAt) latest = receipt;
  }
  // Compaction moves terminal receipts out of live state; its retained index still names the newest one.
  try {
    const archived = latestArchivedReadiness(loc, options.planPath);
    if (archived && (!latest || archived.recordedAt > latest.recordedAt)) latest = archived;
  } catch { /* retained index unreadable: cite live state and pending receipts */ }
  // An archived receipt whose index write failed is newer than whatever the index names.
  try {
    const pending = pendingArchivedReadiness(loc, state, options.planPath);
    if (pending && (!latest || pending.recordedAt > latest.recordedAt)) latest = pending;
  } catch { /* retained evidence unreadable */ }
  return latest ?{ id: latest.id, requestId: latest.requestId, verdict: latest.verdict, recordedAt: latest.recordedAt } : null;
}

/**
 * Read-only lookup of a recorded finding judgment for review assembly. It returns the bound finding and
 * the receipt verdict, or null when no receipt exists. It never records, consumes or renews anything.
 */
export function findingVerification(options) {
  if (!ID.test(options?.requestId || '')) return null;
  let loc, state, request;
  try { loc = locations(options); state = readState(loc); request = lookupDecision(loc, state, options.requestId); } catch { return null; }
  const receipt = request ? state.receipts[request.requestId] : null;
  if (!request || request.type !== 'finding' || !object(request.finding) || !receipt || receipt.type !== 'finding' || !ID.test(receipt.id || '')) return null;
  return { requestId: request.requestId, finding: request.finding, verdict: receipt.verdict, receipt: receipt.id, reason: receipt.reason };
}

