#!/usr/bin/env node
/**
 * PreCompact hook — remind agent of active plan + harness session before context compaction.
 */
import fs from 'fs';
import path from 'path';
import { planDisplayPath, planRoots } from './lib/external-plans.mjs';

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

const sessionPath = path.join(workspace, '.harness', 'session.json');
const lines = ['[harness hook] Preserve before compact:'];
if (fs.existsSync(sessionPath)) {
  try {
    const session = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    if (typeof session.activePlan === 'string' && session.activePlan.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(session.activePlan)) {
      lines.push(`- Active plan candidate: ${session.activePlan}`);
      lines.push('- Confirm the selected plan with ae orient --read --context-version 2 --plan, then check the current gate and proof.');
    }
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
