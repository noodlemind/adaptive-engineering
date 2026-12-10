import fs from 'fs';
import os from 'os';
import path from 'path';
import { findHarnessOnPath, globalHarnessShimPath } from './global-bin.mjs';
import { runtimeSetting } from '../corpus/hooks/lib/runtime-identity.mjs';

const HARNESS_REL = path.join('packages', 'ae', 'bin', 'ae.mjs');
const NM_RELS = [
  path.join('node_modules', '@clype', 'ae', 'bin', 'ae.mjs'),
  path.join('node_modules', 'ae-harness', 'bin', 'ae.mjs'),
];

export function resolveHarnessBin({ workspace = process.cwd(), copilotHome } = {}) {
  const tried = [];
  const home = copilotHome || path.join(os.homedir(), '.copilot');

  const override = runtimeSetting('BIN');
  if (override) {
    const envBin = path.resolve(override);
    tried.push({ source: 'HARNESS_BIN', path: envBin });
    try {
      if (fs.statSync(envBin).isFile()) return { bin: envBin, source: 'HARNESS_BIN', tried, globalShim: null, onPath: false };
    } catch {}
    return { bin: null, source: 'HARNESS_BIN', tried, globalShim: null, onPath: false, error: 'The explicitly selected AE_BIN/HARNESS_BIN runtime is unavailable' };
  }

  const shim = globalHarnessShimPath(home);
  tried.push({ source: 'global-shim', path: shim });
  if (fs.existsSync(shim)) {
    const onPath = findHarnessOnPath() === shim;
    return { bin: shim, source: 'global-shim', tried, globalShim: shim, onPath };
  }

  const globalBin = path.join(home, '.ae-bin', 'bin', 'ae.mjs');
  tried.push({ source: 'global-runtime', path: globalBin });
  if (fs.existsSync(globalBin)) {
    return { bin: globalBin, source: 'global-runtime', tried, globalShim: null, onPath: false };
  }

  const pathHarness = findHarnessOnPath();
  if (pathHarness && fs.existsSync(pathHarness)) {
    tried.push({ source: 'path', path: pathHarness });
    return {
      bin: pathHarness,
      source: 'path',
      tried,
      globalShim: pathHarness,
      onPath: true,
    };
  }

  let dir = path.resolve(workspace);
  for (let depth = 0; depth < 12; depth++) {
    const monorepo = path.join(dir, HARNESS_REL);
    tried.push({ source: 'monorepo', path: monorepo });
    if (fs.existsSync(monorepo)) {
      return { bin: monorepo, source: 'monorepo', tried, globalShim: null, onPath: false };
    }

    for (const rel of NM_RELS) {
      const nm = path.join(dir, rel);
      tried.push({ source: 'node_modules', path: nm });
      if (fs.existsSync(nm)) {
        return { bin: nm, source: 'node_modules', tried, globalShim: null, onPath: false };
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return { bin: null, source: null, tried, globalShim: null, onPath: false };
}

/** Preferred agent invocation string (global, works from any cwd). */
export function agentHarnessCommand(resolved) {
  if (!resolved.bin) return null;
  if (resolved.onPath) return 'ae';
  if (resolved.source === 'global-shim') return `node "${resolved.bin}"`;
  if (resolved.globalShim && fs.existsSync(resolved.globalShim)) {
    return `node "${resolved.globalShim}"`;
  }
  return `node "${resolved.bin}"`;
}
