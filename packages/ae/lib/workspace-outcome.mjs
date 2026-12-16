import fs from 'node:fs';
import path from 'node:path';
import { inspectCheckReadiness } from './check-readiness.mjs';
import { trustStatus, formatTrustRecovery } from './trust.mjs';
import { workspaceContainsStateHome } from './paths.mjs';

export function readWorkspaceOutcome({ workspace, home, copilotHome, skillsHome }) {
  const result = { path: path.resolve(workspace), status: 'unavailable', runner: null, authority: null, checkReadiness: null, trust: null, nextActions: [] };
  try {
    if (!fs.statSync(result.path).isDirectory()) throw new Error('Workspace is not a directory');
    result.checkReadiness = inspectCheckReadiness({ workspace: result.path, home, copilotHome, skillsHome });
    result.trust = trustStatus({ workspace: result.path, home, copilotHome, skillsHome, readOnly: true });
    result.authority = result.trust.authority;
    if (result.checkReadiness.remediation) result.nextActions.push(result.checkReadiness.remediation);
    if (result.trust.recovery && result.checkReadiness.ready) result.nextActions.push(result.trust.recovery);
    else if (result.trust.recovery?.owner === 'engineer') result.nextActions.push({ ...result.trust.recovery, afterInspection: null });
    result.status = result.checkReadiness.ready && result.trust.trusted ? 'prerequisites-ready' : 'blocked';
  } catch (error) {
    result.reason = error.message;
  }
  return result;
}

export function unselectedWorkspaceOutcome({ workspace, home }) {
  const resolvedWorkspace = path.resolve(workspace);
  const resolvedHome = path.resolve(home);
  const containsHome = workspaceContainsStateHome(resolvedWorkspace, resolvedHome);
  return {
    path: null,
    status: 'not-selected',
    reason: containsHome
      ? `Current directory (${resolvedWorkspace}) contains AE state home (${resolvedHome}); run inside a product repository or pass --workspace <repo> to check project readiness.`
      : `Current directory (${resolvedWorkspace}) is the user home directory, not a product repository; run inside a product repository or pass --workspace <repo> to check project readiness.`,
    runner: null,
    authority: null,
    checkReadiness: null,
    trust: null,
    nextActions: [],
  };
}

export function formatWorkspaceOutcome(workspace) {
  if (workspace.status === 'not-selected') return `workspace none: ${workspace.reason}`;
  const lines = [`workspace ${workspace.status}: ${workspace.path}`];
  if (workspace.reason) lines.push(workspace.reason);
  if (workspace.checkReadiness) lines.push(`checks ${workspace.checkReadiness.status}: ${workspace.checkReadiness.source || workspace.checkReadiness.message}`);
  if (workspace.trust) lines.push(`trust ${workspace.trust.state}: ${workspace.trust.reason}`);
  for (const action of workspace.nextActions) {
    lines.push(`${action.owner}: ${formatTrustRecovery(action)}`);
  }
  return lines.join('\n');
}
