import fs from 'node:fs';
import path from 'node:path';
import crypto, { createHash } from 'node:crypto';
import { checkoutRuntimeDir } from './external-plans.mjs';
import { runtimeHome } from './runtime-identity.mjs';

function fallbackCheckoutRuntimeDir(workspace, home) {
  const resolved = path.resolve(workspace);
  let canonical = resolved;
  try {
    if (fs.existsSync(resolved)) canonical = fs.realpathSync.native(resolved);
  } catch {
    try { canonical = fs.realpathSync(resolved); } catch { /* use resolved */ }
  }
  const id = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(path.resolve(home || runtimeHome()), 'checkouts', id);
}

export function sessionStatePath(workspace, { home } = {}) {
  const stateHome = home || runtimeHome();
  try {
    return path.join(checkoutRuntimeDir(workspace, { home: stateHome }), 'session.json');
  } catch {
    return path.join(fallbackCheckoutRuntimeDir(workspace, stateHome), 'session.json');
  }
}

export function readSessionState(workspace, { home } = {}) {
  try {
    const statePath = sessionStatePath(workspace, { home });
    for (const file of [path.dirname(statePath), statePath]) {
      try { if (fs.lstatSync(file).isSymbolicLink()) return null; }
      catch (error) { if (error.code !== 'ENOENT') return null; }
    }
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSessionState(workspace, session, { home } = {}) {
  const statePath = sessionStatePath(workspace, { home });
  const runtimeDir = path.dirname(statePath);
  for (const file of [runtimeDir, statePath]) {
    try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Unsafe Harness session path'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  fs.mkdirSync(runtimeDir, { recursive: true });
  const temporary = `${statePath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(session, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, statePath);
  return session;
}

export function syncSessionIdentity(workspace, sessionId, { home } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const current = readSessionState(workspace, { home });
  if (!current || current.sessionId === sessionId) return current;
  return writeSessionState(workspace, { ...current, sessionId, sessionStartedAt: new Date().toISOString() }, { home });
}
