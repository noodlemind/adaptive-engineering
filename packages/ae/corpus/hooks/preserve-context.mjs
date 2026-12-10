#!/usr/bin/env node
/**
 * PreCompact hook — remind agent of active plan + harness session before context compaction.
 */
import fs from 'fs';
import path from 'path';
import { planDisplayPath, planRoots } from './lib/external-plans.mjs';
import { sessionStatePath } from './lib/session-state.mjs';

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

let workspace = process.cwd();
try {
  const payload = JSON.parse(readStdin() || '{}');
  workspace = payload.workspace || payload.cwd || workspace;
} catch {
  /* use cwd */
}

const sessionPath = sessionStatePath(workspace);
const lines = ['[harness hook] Preserve before compact:'];
if (fs.existsSync(sessionPath)) {
  try {
    const session = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    if (session.activePlan) lines.push(`- activePlan: ${session.activePlan}`);
    if (session.gateStatus) lines.push(`- gateStatus: ${session.gateStatus}`);
  } catch {
    /* ignore */
  }
}
for (const root of planRoots(workspace)) {
  const display = planDisplayPath(workspace, root);
  const shown = display.endsWith('/') ? display : `${display}/`;
  lines.push(`- plans dir: ${shown}`);
}

if (lines.length > 1) {
  console.log(JSON.stringify({ additionalContext: lines.join('\n') }));
}
