import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { nodeAuthority } from './authority-bin.mjs';
import { PROOF_AUTHORITY_TIMEOUT_MS } from './proof-authority.mjs';
import { harnessHome, projectStoreDir } from './external-plans.mjs';
import { policySourceBinding, snapshotRel, validPolicySnapshot, readPolicySource } from './policy-snapshot.mjs';

import { selectProjectAuthority } from './project-authority.mjs';

function sourceBinding(workspace, home) {
  return policySourceBinding(workspace, home, process.env.HARNESS_ENFORCEMENT, selectProjectAuthority(workspace, projectStoreDir(workspace, { home }), { home }));
}

export function loadHookPolicy(workspace, { ttlKey = 'gate_ttl_minutes', ttlDefault = 30, rule = 'plan' } = {}) {
  const safe = { enforcement: 'enforce', baseEnforcement: 'enforce', ttl: ttlDefault, source: 'safe-default', refreshFailed: true };
  const home = harnessHome();
  let binding;
  let snapshot;
  try {
    binding = sourceBinding(workspace, home);
    const full = path.join(home, snapshotRel(workspace));
    if (fs.lstatSync(path.dirname(full)).isSymbolicLink() || fs.lstatSync(full).isSymbolicLink()) return safe;
    snapshot = JSON.parse(readPolicySource(full)?.toString('utf8') || 'null');
  } catch { /* A cold or invalid cache must be refreshed by the authority. */ }
  if (!validPolicySnapshot(snapshot, binding)) {
    const node = nodeAuthority();
    if (!node) return safe;
    const result = spawnSync(node.command, [...node.args, 'status', '--effective-policy', '--json', '--no-events', '--workspace', workspace], {
      cwd: workspace, encoding: 'utf8', timeout: PROOF_AUTHORITY_TIMEOUT_MS, maxBuffer: 128 * 1024,
    });
    if (result.error || result.status !== 0) return safe;
    try {
      snapshot = JSON.parse(result.stdout);
      binding = sourceBinding(workspace, home);
    } catch { return safe; }
    if (!validPolicySnapshot(snapshot, binding)) return safe;
  }
  const policy = snapshot.policy;
  return { enforcement: policy.rules[rule], baseEnforcement: policy.enforcement, ttl: ttlKey === 'evidence_ttl_hours' ? policy.evidenceTtlHours : policy.gateTtlMinutes, source: policy.enforcementSource, refreshFailed: false };
}

export function enforcementExitCode(enforcement) {
  return enforcement === 'enforce' ? 2 : 0;
}

export function inspectProjectTrust(workspace) {
  const unavailable = (message) => ({ trusted: false, code: 'trust-status-unavailable', message });
  let node, checkout, home;
  try {
    node = nodeAuthority();
    checkout = fs.realpathSync.native(workspace);
    home = harnessHome();
  } catch {
    return unavailable('Could not resolve the checkout or selected AE home for project trust. Inspect the host binding before retrying.');
  }
  if (!node) return unavailable('Could not find the installed AE runtime for project trust. Inspect the host installation before retrying.');
  const result = spawnSync(node.command, [...node.args, 'trust', 'status', '--dry-run', '--json', '--no-events', '--workspace', workspace], {
    cwd: workspace, encoding: 'utf8', timeout: PROOF_AUTHORITY_TIMEOUT_MS, maxBuffer: 128 * 1024,
  });
  if (result.error?.code === 'ETIMEDOUT') return unavailable('The installed AE trust status command timed out. Retry the check in the same checkout and AE home.');
  if (result.error || result.status !== 0) return unavailable('The installed AE trust status command could not run. Inspect the host runtime and selected AE home before retrying.');
  let status;
  try {
    status = JSON.parse(result.stdout);
  } catch {
    return unavailable('The installed AE trust status command returned invalid JSON. Inspect the host installation before retrying.');
  }
  if (status?.schema !== 1 || !['trusted', 'untrusted', 'stale', 'revoked'].includes(status.state)
    || status.trusted !== (status.state === 'trusted') || !status.binding) {
    return unavailable('The installed AE runtime returned incompatible trust status. Inspect the installed runtime version before retrying.');
  }
  const { binding } = status;
  const projectId = createHash('sha256').update(checkout).digest('hex').slice(0, 16);
  if (status.project !== checkout || binding.workspace !== checkout || binding.home !== home
    || binding.copilotHome !== path.resolve(process.env.COPILOT_HOME) || binding.store !== status.store
    || binding.store !== path.join(home, 'trust-index', `${projectId}.yaml`)) {
    return unavailable('The trust result belongs to a different checkout or AE installation. Reconcile the host checkout, AE home, Copilot home, and trust store before retrying.');
  }
  if (status.trusted) return { trusted: true };

  const recovery = status.recovery?.owner === 'person' && status.checkReadiness?.ready === false
    ? status.checkReadiness.remediation : status.recovery;
  const personApproval = recovery?.owner === 'person' && recovery.kind === 'review-and-approve';
  if (typeof recovery?.message !== 'string' || (recovery.owner !== 'engineer' && !personApproval)) {
    return unavailable('The installed AE runtime did not provide a trust recovery. Inspect the selected checkout and runtime before retrying.');
  }
  const message = personApproval && typeof status.reason === 'string' ? `${status.reason}. ${recovery.message}` : recovery.message;
  return { trusted: false, code: 'untrusted-terminal-command', message };
}
