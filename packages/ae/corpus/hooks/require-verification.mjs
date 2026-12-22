#!/usr/bin/env node
import { readPolicySource } from './lib/policy-snapshot.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { validateEvidenceBinding, callProofAuthority } from './lib/proof-authority.mjs';
import { writeHookEvent } from './lib/events.mjs';
import { stopBlockOutput } from './lib/hook-output.mjs';
import { loadHookPolicy } from './lib/policy.mjs';
import { sessionStatePath, writeSessionState } from './lib/session-state.mjs';
import { hostSessionIdentity, resolveHookWorkspace } from './lib/tool-payload.mjs';
import { nodeAuthority } from './lib/authority-bin.mjs';
import { runtimeCopilotHome, runtimeHome } from './lib/runtime-identity.mjs';
import { checkoutRuntimeDir } from './lib/external-plans.mjs';

const startedAt = Date.now();
// Leave five seconds for hook startup/output within the configured 90-second deadline.
const stopBudgetMs = 85000;
const proofCallBudgetMs = 10000;
const remainingBudget = () => Math.max(1, stopBudgetMs - (Date.now() - startedAt));
const proofTimeout = () => Math.min(proofCallBudgetMs, remainingBudget());

function readPayload() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

const input = readPayload();
const workspace = resolveHookWorkspace(input);
const identity = hostSessionIdentity(input);
if (!identity.valid && input.stop_hook_active === true) {
  const reason = 'host session identity is invalid; verification is still pending';
  console.error(`[harness hook] ${reason}`);
  writeHookEvent(workspace, input, {
    type: 'session_end',
    mutation: false,
    targets: [],
    targetResolved: true,
    plan: null,
    gate: null,
    durationMs: Date.now() - startedAt,
    decision: 'allow',
    result: 'pass',
    blockedReason: reason,
  });
  console.log(JSON.stringify({ continue: true, systemMessage: `[harness hook] ${reason}` }));
  process.exit(0);
}
let policy;
try { policy = loadHookPolicy(workspace, { ttlKey: 'evidence_ttl_hours', ttlDefault: 24, rule: 'completion' }); }
catch (error) {
  console.log(JSON.stringify(stopBlockOutput(`Invalid runtime configuration: ${error.message}`)));
  process.exit(0);
}
const sessionPath = sessionStatePath(workspace);
let session = null;

function output(value) {
  console.log(JSON.stringify(value));
}

function event(fields) {
  writeHookEvent(workspace, input, {
    type: 'session_end',
    mutation: Boolean(session?.lastEditAt),
    targets: session?.lastEditTargets || [],
    targetResolved: true,
    plan: session?.activePlan || null,
    gate: session?.gateStatus || null,
    durationMs: Date.now() - startedAt,
    ...fields,
  });
}

function deny(message, { recipe = true } = {}) {
  if (!identity.valid && input.stop_hook_active === true) {
    const reason = 'host session identity is invalid; verification is still pending';
    console.error(`[harness hook] ${reason}`);
    event({ decision: 'allow', result: 'pass', blockedReason: reason });
    output({ continue: true, systemMessage: `[harness hook] ${reason}` });
    process.exit(0);
  }
  const planFlag = session?.activePlan ? ` --plan ${session.activePlan}` : '';
  const next = recipe ? `; next: run \`ae verify${planFlag} --workspace . --json\` after the edit is complete, record a publish or no-learning decision with \`ae compound${planFlag} --learning-decision -\`, and complete the plan by piping JSON to \`ae plan-update${planFlag} --file -\` before stopping` : '';
  const base = recipe && input.stop_hook_active === true
    ? `${message}; verification is still pending after the prior Stop block`
    : message;
  const reason = `${base}${next}`;
  console.error(`[harness hook] Completion blocked: ${reason}`);
  if (!identity.valid) {
    event({ decision: 'block', result: 'fail', blockedReason: reason });
    output(stopBlockOutput(reason));
    process.exit(0);
  }
  if (policy.enforcement !== 'enforce') {
    event({ decision: 'warn', result: 'warn', blockedReason: reason });
    output({ continue: true, systemMessage: `[harness hook] Completion evidence unavailable: ${reason}` });
    process.exit(0);
  }
  event({ decision: 'block', result: 'fail', blockedReason: reason });
  output(stopBlockOutput(reason));
  process.exit(0);
}

function allow(reason) {
  event({ decision: 'allow', result: 'pass' });
  const named = 'host session identity is invalid';
  const systemMessage = identity.valid || String(reason).includes(named) ? reason : `${reason}; ${named}`;
  output({ continue: true, systemMessage });
  process.exit(0);
}

function refreshVerification(current) {
  const node = nodeAuthority();
  if (!node) return current;
  const args = [...node.args, 'verify', '--json', '--no-events', '--workspace', workspace];
  if (current?.activePlan) args.push('--plan', current.activePlan);
  const result = spawnSync(node.command, args, {
    cwd: workspace,
    encoding: 'utf8',
    // Reserve time for both authority reads after refreshing missing evidence.
    timeout: Math.max(1, remainingBudget() - 2 * proofCallBudgetMs),
    env: process.env,
  });
  if (result.error || result.status == null) return current;
  try {
    return JSON.parse(readPolicySource(sessionPath)?.toString('utf8') || 'null');
  } catch {
    return current;
  }
}

if (!identity.valid && input.stop_hook_active !== true) deny('host session identity is invalid', { recipe: false });
if (fs.existsSync(sessionPath)) {
  try { session = JSON.parse(readPolicySource(sessionPath)?.toString('utf8') || 'null'); }
  catch { deny('session is unreadable'); }
  if (!session || typeof session !== 'object' || Array.isArray(session)) deny('session is unreadable');
}
const sessionId = identity.id;
const stopReason = input.stop_reason || input.stopReason;
if (policy.enforcement === 'enforce' && sessionId && (!stopReason || stopReason === 'end_turn')) {
  let continuation;
  try {
    const node = nodeAuthority();
    if (node) {
      const { preEditDeliveryContinuation } = await import(pathToFileURL(path.resolve(path.dirname(node.args[0]), '../lib/host-delivery.mjs')).href);
      continuation = preEditDeliveryContinuation({ workspace, sessionId, session: session || {}, home: runtimeHome(), copilotHome: runtimeCopilotHome() });
    }
  } catch (error) {
    console.error(`[harness hook] Deliver continuation unavailable: ${error.message}`);
  }
  if (continuation?.reason) {
    event({ decision: 'block', result: 'fail', blockedReason: continuation.reason });
    output(stopBlockOutput(continuation.reason));
    process.exit(0);
  }
  if (continuation && session?.lastEditAt && session.lastCompletedEditAt === session.lastEditAt) {
    allow('Earlier governed work was completed. No new mutation requires verification for this request.');
  }
}
if (!session) {
  output(identity.valid ? { continue: true } : { continue: true, systemMessage: '[harness hook] host session identity is invalid' });
  process.exit(0);
}
if (!session.lastEditAt) allow('No successful governed mutation requires verification.');
const lastEditAt = Date.parse(session.lastEditAt);
if (!Number.isFinite(lastEditAt)) deny('last edit timestamp is missing or invalid');
if (!session.lastEvidencePath || !session.lastVerifyAt) session = refreshVerification(session);
if (!session.lastEvidencePath || !session.lastVerifyAt) deny('ae verify has not run');
const runtimeDir = checkoutRuntimeDir(workspace, { home: runtimeHome() });
const relEvidence = String(session.lastEvidencePath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\.harness\//, '');
const evidencePath = path.resolve(runtimeDir, relEvidence);
if (!evidencePath.startsWith(path.join(runtimeDir, 'evidence') + path.sep) || !fs.existsSync(evidencePath)) {
  deny('verification evidence is missing');
}

let evidence;
try {
  evidence = JSON.parse(readPolicySource(evidencePath)?.toString('utf8') || 'null');
} catch {
  deny('verification evidence is unreadable');
}
if (!evidence || typeof evidence !== 'object') deny('verification evidence is unreadable');
if (evidence.outcome === 'repeated-mistake') deny('verification outcome is repeated-mistake; run ae correct');
if (evidence.outcome !== 'passed') deny(`verification outcome is ${evidence.outcome || 'unknown'}`);
const normalizedPlan = (value) => String(value || '').replace(/\\/g, '/');
if (session.activePlan && normalizedPlan(evidence.plan) !== normalizedPlan(session.activePlan)) {
  deny('verification evidence belongs to a different plan');
}
const bindingError = validateEvidenceBinding({
  workspace,
  planPath: evidence.plan,
  evidence,
  maxAgeHours: policy.ttl,
  timeout: proofTimeout(),
});
if (bindingError) deny(bindingError);
const lastVerifyAt = Date.parse(session.lastVerifyAt);
if (!Number.isFinite(lastVerifyAt)) deny('verification timestamp is missing or invalid');
const evidenceVerifiedAt = Date.parse(evidence.verifiedAt);
if (lastVerifyAt < lastEditAt || evidenceVerifiedAt < lastEditAt) {
  deny('files changed after the latest passed verification');
}
const completion = callProofAuthority(workspace, ['--validate-completion', '--plan', evidence.plan], { timeout: proofTimeout() });
if (!completion?.pass) deny(completion?.message || 'Current completion record cannot be validated; upgrade and retry completion');
if (!identity.valid) allow('host session identity is invalid');
session.lastCompletedEditAt = session.lastEditAt;
session.lastCompletionAt = new Date().toISOString();
try {
  writeSessionState(workspace, session);
} catch (error) {
  deny(`verification passed, but completion bookkeeping failed: ${error.message}`);
}
allow('Fresh passed Harness verification permits completion.');
