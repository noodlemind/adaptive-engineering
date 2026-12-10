import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { assertNoSymlinkAncestors, readFileNoFollow } from './fs-safe.mjs';
import { harnessGlobalHome } from './paths.mjs';
import { checkoutRuntimeDir, ensureCheckoutRuntimeDir } from './project-layout.mjs';

export const SESSION_DIR = '.harness';
export const SESSION_FILE = 'session.json';

function parseWriteArgs(dryRunOrOpts, opts) {
  if (typeof dryRunOrOpts === 'object' && dryRunOrOpts !== null) {
    return { dryRun: Boolean(dryRunOrOpts.dryRun), home: dryRunOrOpts.home };
  }
  return { dryRun: Boolean(dryRunOrOpts), home: opts?.home };
}

export function harnessDir(workspace, { home } = {}) {
  return checkoutRuntimeDir(workspace, { home });
}

export function sessionPath(workspace, { home } = {}) {
  return path.join(checkoutRuntimeDir(workspace, { home }), SESSION_FILE);
}

export function harnessDirEscapes(workspace, { home } = {}) {
  const stateHome = path.resolve(home || harnessGlobalHome());
  const rel = path.relative(stateHome, sessionPath(workspace, { home: stateHome }));
  return !assertNoSymlinkAncestors(stateHome, rel);
}

export function readSession(workspace, { home } = {}) {
  const stateHome = path.resolve(home || harnessGlobalHome());
  const p = sessionPath(workspace, { home: stateHome });
  if (!assertNoSymlinkAncestors(stateHome, path.relative(stateHome, p))) return null;
  if (!fs.existsSync(p)) return null;
  const raw = readFileNoFollow(p, { root: stateHome, maxBytes: 1024 * 1024 });
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSession(workspace, session, dryRunOrOpts = false, opts = {}) {
  const { dryRun, home } = parseWriteArgs(dryRunOrOpts, opts);
  const stateHome = path.resolve(home || harnessGlobalHome());
  const dir = ensureCheckoutRuntimeDir(workspace, { home: stateHome, dryRun });
  if (!dir) return null;
  const p = path.join(dir, SESSION_FILE);
  if (!assertNoSymlinkAncestors(stateHome, path.relative(stateHome, p))) return null;
  const payload = {
    version: 1,
    ...session,
    sessionId: session.sessionId || crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
  };
  if (!dryRun) {
    const temporary = `${p}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, p);
  }
  return payload;
}

export function ensureHarnessDir(workspace, dryRunOrOpts = false, opts = {}) {
  const { dryRun, home } = parseWriteArgs(dryRunOrOpts, opts);
  return ensureCheckoutRuntimeDir(workspace, { home, dryRun });
}
