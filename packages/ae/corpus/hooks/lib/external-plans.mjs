import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authorityBin } from './authority-bin.mjs';
import { runtimeHome } from './runtime-identity.mjs';

let layout = null;
let planLoader = null;
let candidates = [];
try { candidates = [authorityBin(), authorityBin({ includeOverride: false })].filter(Boolean); }
catch { /* Gate entry points return the configuration failure in their host protocol. */ }
for (const bin of new Set(candidates)) {
  try {
    layout = await import(pathToFileURL(path.resolve(path.dirname(bin), '../lib/project-layout.mjs')).href);
    planLoader = await import(pathToFileURL(path.resolve(path.dirname(bin), '../lib/plan-parse.mjs')).href);
    break;
  } catch { /* a diagnostic CLI override may have no runtime modules */ }
}

/** Same root the CLI uses. */
export function harnessHome() {
  return runtimeHome();
}

export function externalPlansDir(workspace) {
  if (!layout) throw new Error('Harness project-layout authority is unavailable; upgrade Harness');
  return layout.externalPlansDir(workspace);
}

export function projectStoreDir(workspace, options) {
  if (!layout) throw new Error('AE project-layout authority is unavailable; upgrade AE');
  return layout.projectStoreDir(workspace, options);
}

export function checkoutRuntimeDir(workspace, options) {
  if (!layout) throw new Error('AE project-layout authority is unavailable; upgrade AE');
  return layout.checkoutRuntimeDir(workspace, options);
}

function isDirectory(full) {
  try {
    return fs.statSync(full).isDirectory();
  } catch {
    return false;
  }
}

export function planRoots(workspace) {
  const roots = [];
  for (const rel of ['docs/plans', '.harness/plans']) {
    const full = path.join(workspace, rel);
    if (isDirectory(full)) roots.push(full);
  }
  const external = externalPlansDir(workspace);
  if (isDirectory(external)) roots.push(external);
  return roots;
}

/** Workspace-relative posix path, or the absolute path when target is outside the workspace. */
export function planDisplayPath(workspace, target) {
  const relative = path.relative(workspace, target);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join('/');
  }
  return target;
}

/** Real path of a plan that lives in a legacy dir or the external project store. */
export function resolveAcceptedPlan(workspace, planPath) {
  return planLoader?.loadPlan(workspace, planPath)?.fullPath || null;
}
