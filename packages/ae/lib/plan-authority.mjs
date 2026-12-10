import fs from 'node:fs';
import path from 'node:path';
import { harnessGlobalHome } from './paths.mjs';
import { canonicalPath } from './fs-safe.mjs';

const homes = new WeakMap();

/** Bind a single-repository plan object to its explicit or default AE home. */
export function authorizeProjectPlan(plan, home) {
  const selected = home || harnessGlobalHome();
  homes.set(plan, {
    home: fs.existsSync(selected) ? canonicalPath(selected) : path.resolve(selected),
    explicit: home !== undefined && home !== null,
  });
  return plan;
}

/** Propagate plan home authority from an existing plan handle to a derived one. */
export function withPlanAuthority(original, updated) {
  if (homes.has(original)) homes.set(updated, homes.get(original));
  return updated;
}

/** Return the canonical workspace root holding single-repo records for a plan. */
export function planRecordRoot(workspace) {
  return path.resolve(workspace);
}

/** Return the AE global state home bound to a plan, or fallback. */
export function planHome(workspace, plan, fallback) {
  planRecordRoot(workspace);
  const bound = homes.get(plan);
  if (bound?.explicit) return bound.home;
  if (fallback) return fs.existsSync(fallback) ? canonicalPath(fallback) : path.resolve(fallback);
  return bound?.home || path.resolve(harnessGlobalHome());
}

/** Return the explicit AE trust home bound to a plan when explicitly overridden. */
export function planTrustHome(workspace, plan) {
  planRecordRoot(workspace);
  const selected = homes.get(plan);
  return selected?.explicit ? selected.home : undefined;
}
