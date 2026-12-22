import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkoutRuntimeDir } from './external-plans.mjs';
import { runtimeHome } from './runtime-identity.mjs';
import { hostSessionIdentity } from './tool-payload.mjs';

function hasNoSymlinkAncestors(root, targetDir) {
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, targetDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cursor = resolvedRoot;
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return false;
    if (stat && !stat.isDirectory()) return false;
  }
  return true;
}

function ensureEventDir(workspace) {
  const home = path.resolve(runtimeHome());
  const dir = checkoutRuntimeDir(workspace, { home });
  if (!hasNoSymlinkAncestors(home, dir)) return null;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeHookEvent(workspace, payload, fields) {
  try {
    const dir = ensureEventDir(workspace);
    if (!dir) return null;
    const event = {
      version: 2,
      id: `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      ts: new Date().toISOString(),
      type: fields.type,
      command: 'hook',
      plan: fields.plan || null,
      phase: fields.phase || null,
      result: fields.result || (fields.success === false || fields.decision === 'block' ? 'fail' : 'pass'),
      exitCode: fields.exitCode ?? 0,
      checks: [],
      session: hostSessionIdentity(payload).id || fields.session || null,
      host: payload.host || 'github-copilot-vscode',
      agent: payload.agent || payload.agent_name || payload.agentName || null,
      skill: fields.skill || null,
      tool: fields.tool || null,
      mutation: Boolean(fields.mutation),
      targets: fields.targets || [],
      targetResolved: Boolean(fields.targetResolved),
      gate: fields.gate || null,
      decision: fields.decision || null,
      durationMs: fields.durationMs ?? 0,
    };
    if (fields.success !== undefined) event.success = Boolean(fields.success);
    if (fields.blockedReason) event.blockedReason = fields.blockedReason;
    const eventsFile = path.join(dir, 'events.jsonl');
    if (fs.lstatSync(eventsFile, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    fs.appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, 'utf8');
    return event;
  } catch {
    return null;
  }
}
