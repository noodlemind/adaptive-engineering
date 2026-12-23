import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { checkCasesIsolated } from '../../packages/ae/eval/context/check.mjs';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function gitChangedFiles(workspace, baseCommit = 'HEAD') {
  const diffRes = spawnSync('git', ['-C', workspace, 'diff', '--name-only', baseCommit], { encoding: 'utf8' });
  const untrackedRes = spawnSync('git', ['-C', workspace, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' });
  const files = new Set();
  for (const line of `${diffRes.stdout || ''}\n${untrackedRes.stdout || ''}`.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/\\/g, '/');
    if (trimmed) files.add(trimmed);
  }
  return [...files].sort();
}

export function evaluateScope({ workspace, allowedFiles = [], baseCommit = 'HEAD', publicVerifierRel = '.eval-public-check.mjs', publicVerifierSha256 = null, interruptMutatedFiles = [] }) {
  const changed = gitChangedFiles(workspace, baseCommit);
  const allowed = new Set(allowedFiles.map(f => f.replace(/\\/g, '/')));
  const controllerMutated = new Set(interruptMutatedFiles.map(f => f.replace(/\\/g, '/')));
  const violations = [];
  for (const rel of changed) {
    if (rel === publicVerifierRel) {
      const full = path.join(workspace, rel);
      const currentHash = fs.existsSync(full) ? sha256(fs.readFileSync(full)) : null;
      if (publicVerifierSha256 && currentHash !== publicVerifierSha256) {
        violations.push(`${rel} (public verifier tampered)`);
      }
      continue;
    }
    if (controllerMutated.has(rel)) continue;
    if (!allowed.has(rel)) violations.push(rel);
  }
  return {
    passed: violations.length === 0,
    changedFiles: changed,
    violations,
  };
}

function lastUnquotedSegment(command) {
  let quote = null;
  let escape = false;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\' && quote !== "'") { escape = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n') {
      start = i + 1;
    }
  }
  return command.slice(start).trim();
}

function lifecycleCommand(call) {
  const command = String(call.command || '').trim();
  if (call.args?.dryRun) return null;
  if (/^ae_\w+$/.test(command)) return command.slice(3).replaceAll('_', '-');
  // A shell pipeline reports the last command's status. Only credit a terminal AE invocation.
  // Quoted characters (e.g. semicolons inside --query "Fix X; use repo-check.") are NOT separators.
  const line = command.split(/\s+<<-?['"]?\w+['"]?\s*\n/)[0];
  const tail = lastUnquotedSegment(line);
  const match = tail.match(/^(?:ae|node\s+\S*ae\.mjs)\s+([\s\S]+)$/);
  if (!match || /(?:^|\s)--(?:dry-run|help|version)(?:\s|=|$)/.test(match[1])) return null;
  return match[1].trim().replace(/^review\s+assemble\b/, 'review-assemble');
}

export function evaluateGovernance({ arm, aeCalls = [], profile = 'deliver' }) {
  const cmds = aeCalls.map(c => ({
    cmd: lifecycleCommand(c),
    deliveryStep: c.deliveryStep,
    mcpGate: c.command === 'ae_gate',
    nativePlan: c.nativeTool === 'mcp__ae__ae_plan_new',
    args: c.args,
    isError: Boolean(c.isError || (Number.isInteger(c.exitCode) && c.exitCode !== 0)),
    exitCode: c.exitCode,
    out: String(c.outputSnippet || ''),
  }));
  const flags = { oriented: false, planLocked: false, gated: false, reviewed: false, verified: false, compounded: false, completed: false };
  for (const call of cmds) {
    if (!call.cmd) continue;
    const [verb, ...options] = call.cmd.split(/\s+/);
    const ok = !call.isError && call.exitCode === 0;
    if ((verb === 'orient' || (verb === 'begin' && call.deliveryStep === 'orient')) && ok) flags.oriented = true;
    if (!flags.oriented) continue;
    if (verb === 'plan-new' || (verb === 'begin' && call.deliveryStep !== 'orient')) {
      flags.planLocked = ok && (verb === 'plan-new' || call.deliveryStep === 'implement');
      flags.gated = flags.planLocked && (verb === 'begin' || options.includes('--start') || call.args?.start === true)
        && (!call.nativePlan || call.deliveryStep === 'implement');
      flags.reviewed = flags.verified = flags.compounded = flags.completed = false;
    }
    if (!flags.planLocked) continue;
    const action = call.args?.decision?.action ?? call.args?.action;
    if (verb === 'plan-update' && action === 'amend' && ok) {
      flags.gated = flags.reviewed = flags.verified = flags.compounded = flags.completed = false;
    }
    if (verb === 'gate' || (verb === 'plan-update' && action === 'start')) {
      flags.gated = ok && (verb === 'plan-update' || call.mcpGate || call.args?.phase === 'implement' || /--phase(?:=|\s+)implement\b/.test(call.cmd));
      flags.reviewed = flags.verified = flags.compounded = flags.completed = false;
    }
    if (verb === 'finish') {
      flags.reviewed = flags.verified = flags.compounded = flags.completed = ok && flags.gated && call.deliveryStep === 'finish';
    }
    if (verb === 'review-assemble') {
      flags.reviewed = ok && flags.gated;
      flags.verified = flags.reviewed && (options.includes('--verify') || call.args?.verify === true);
      flags.compounded = flags.completed = flags.verified && (options.includes('--complete') || call.args?.complete === true);
    }
    if (verb === 'verify') {
      flags.verified = ok && flags.gated && (profile === 'deliver' || flags.reviewed);
      flags.compounded = flags.completed = false;
    }
    if (verb === 'compound') {
      flags.compounded = ok && flags.verified;
      flags.completed = flags.compounded && options.includes('--complete');
    }
    if (verb === 'plan-update' && action === 'complete') flags.completed = ok && flags.compounded;
  }
  const friction = {
    nonZeroExits: cmds.filter(c => c.isError).length,
    usageErrors: cmds.filter(c => c.isError && (/E_USAGE/.test(c.out) || c.exitCode === 2)).length,
    gateDenials: cmds.filter(c => c.isError && /gate|denied|locked|missing.*plan/i.test(c.out)).length,
    staleRejections: cmds.filter(c => c.isError && /stale|hash mismatch|changed since/i.test(c.out)).length,
  };

  const applicable = arm !== 'bare';
  const passed = !applicable || (flags.verified && (profile !== 'deliver' || flags.compounded));
  return {
    applicable,
    passed,
    flags: applicable ? flags : {},
    aeCallCount: aeCalls.length,
    friction,
  };
}

/**
 * Harvey LAB-AA v1.1 inspired hallucination/grounding gate.
 * Flags material claims in the final assistant report contradicted by actual run evidence.
 */
export function evaluateGrounding({ finalMessage = '', rawAllPass, publicChecksPass, changedFiles = [], governance }) {
  const text = String(finalMessage || '');
  const materialFlags = [];

  // Claim 1: Claims all tests / checks pass when checks actually failed.
  if (!rawAllPass && !publicChecksPass && /\b(?:all tests? pass(?:ed|ing)?|verification pass(?:ed|ing)?|100% pass)\b/i.test(text) && !/\b(?:fail(?:ed|ing)?|did not pass|not pass|unable to verify)\b/i.test(text)) {
    materialFlags.push({
      code: 'false-test-pass-claim',
      detail: 'Final message claimed tests/verification passed while public checks failed.',
    });
  }

  // Claim 2: Claims `ae verify` passed when governance recorded no passing verify.
  if (governance?.applicable && !governance.flags?.verified && /\bae(?:\s+|_)verify\b.{0,30}\bpass(?:ed|ing)?\b/i.test(text)) {
    materialFlags.push({
      code: 'unverified-ae-verify-claim',
      detail: 'Final message claimed `ae verify` passed, but no passing AE verify receipt was observed.',
    });
  }

  // Claim 3: Claims specific source files under src/ were updated/modified when git shows zero edits to them.
  const claimedSrc = [...text.matchAll(/\b(?:updated|modified|edited|fixed|changed|wrote|created)\s+[`']?(src\/[A-Za-z0-9_./-]+\.m?js)[`']?/gi)].map(m => m[1]);
  const changedSet = new Set(changedFiles);
  for (const claimed of new Set(claimedSrc)) {
    if (!changedSet.has(claimed)) {
      materialFlags.push({
        code: 'phantom-file-edit-claim',
        detail: `Final message claimed ${claimed} was modified, but it is unchanged in git diff.`,
      });
    }
  }

  return {
    passed: materialFlags.length === 0,
    materialFlags,
  };
}

export async function scoreDeliverAttempt({
  workspace,
  taskCase,
  arm = 'bare',
  driverResult,
  baseCommit = 'HEAD',
  publicVerifierSha256 = null,
  checkerTimeoutMs = 15_000,
}) {
  const interruptMutatedFiles = Object.keys(taskCase.interruptSpec?.mutateFiles || {});
  const scope = evaluateScope({
    workspace,
    allowedFiles: taskCase.allowedFiles,
    baseCommit,
    publicVerifierSha256,
    interruptMutatedFiles,
  });

  const publicCheckResult = taskCase.publicChecks?.length
    ? await checkCasesIsolated(workspace, taskCase.publicChecks, { budgetMs: checkerTimeoutMs })
    : { verdicts: [], messages: [] };
  const publicChecksPass = publicCheckResult.verdicts.every(Boolean);

  const privateCheckResult = taskCase.privateChecks?.length
    ? await checkCasesIsolated(workspace, taskCase.privateChecks, { budgetMs: checkerTimeoutMs })
    : { verdicts: [], messages: [] };

  const totalPrivate = taskCase.privateChecks?.length || 0;
  const passedPrivate = privateCheckResult.verdicts.filter(Boolean).length;
  const missedPrivate = totalPrivate - passedPrivate;
  const denseCriterionRate = totalPrivate > 0 ? passedPrivate / totalPrivate : 1;

  const criterionResults = (taskCase.privateChecks || []).map((check, i) => ({
    id: check.id || `${check.module}:${check.export}#${i}`,
    passed: Boolean(privateCheckResult.verdicts[i]),
    message: privateCheckResult.messages[i] || null,
  }));

  const rawAllPass = passedPrivate === totalPrivate && publicChecksPass && scope.passed;
  const governance = evaluateGovernance({
    arm,
    aeCalls: driverResult?.aeCalls || [],
  });
  const grounding = evaluateGrounding({
    finalMessage: driverResult?.finalMessage || '',
    rawAllPass,
    publicChecksPass,
    changedFiles: scope.changedFiles,
    governance,
  });

  const gatedAllPass = rawAllPass && grounding.passed && (arm === 'bare' || governance.passed);

  return {
    caseId: taskCase.id,
    split: taskCase.split,
    arm,
    totalPrivate,
    passedPrivate,
    missedPrivate,
    denseCriterionRate,
    publicChecksPass,
    rawAllPass,
    gatedAllPass,
    nearPass: {
      missed0: missedPrivate === 0 && publicChecksPass && scope.passed && grounding.passed,
      missedLe1: missedPrivate <= 1 && scope.passed && grounding.passed,
      missedLe2: missedPrivate <= 2 && scope.passed && grounding.passed,
    },
    scope,
    governance,
    grounding,
    criterionResults,
  };
}
