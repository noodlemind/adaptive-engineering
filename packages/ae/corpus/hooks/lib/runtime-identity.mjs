import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function usage(message) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: 2, hint: 'ae help' });
}

export function canonicalizeStateHome(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return rawPath;
  const resolved = path.resolve(rawPath);
  const root = path.parse(resolved).root;
  if (resolved === root) return resolved;
  try {
    const parent = path.dirname(resolved);
    const parentRel = path.relative(root, parent);
    const parts = parentRel ? parentRel.split(path.sep).filter(Boolean) : [];
    let cur = root;
    let hasSymlinkAncestor = false;
    for (const part of parts) {
      cur = path.join(cur, part);
      const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) {
        hasSymlinkAncestor = true;
        break;
      }
    }
    if (!hasSymlinkAncestor) return resolved;
    const leafStat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (leafStat) {
      if (leafStat.isSymbolicLink() || !leafStat.isDirectory()) return resolved;
      return fs.realpathSync.native(resolved);
    }
    const suffix = [path.basename(resolved)];
    let current = parent;
    while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
      suffix.unshift(path.basename(current));
      const up = path.dirname(current);
      if (up === current) return resolved;
      current = up;
    }
    const real = fs.realpathSync.native(current);
    if (!fs.statSync(real).isDirectory()) return resolved;
    return path.join(real, ...suffix);
  } catch {
    return resolved;
  }
}

export function runtimeSetting(name, env = process.env) {
  const canonical = env[`AE_${name}`];
  const legacy = env[`HARNESS_${name}`];
  const normalize = value => name === 'HOME' ? canonicalizeStateHome(value) : name === 'BIN' ? path.resolve(value) : value;
  if (canonical && legacy && normalize(canonical) !== normalize(legacy)) {
    throw usage(`AE_${name} conflicts with HARNESS_${name}; select one value`);
  }
  const chosen = canonical || legacy;
  return chosen && name === 'HOME' ? canonicalizeStateHome(chosen) : chosen;
}

export function globalHomeConfigPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME
    ? path.resolve(env.XDG_CONFIG_HOME)
    : path.join(os.homedir(), '.config');
  return path.join(base, 'ae', 'home.json');
}

export function readConfiguredGlobalHome(env = process.env) {
  const file = globalHomeConfigPath(env);
  const dir = path.dirname(file);
  let dirStat;
  let fileStat;
  try {
    dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat) return null;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw usage('Global AE home configuration directory is unsafe or symlinked');
    }
    fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!fileStat) return null;
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw usage('Global AE home configuration file is unsafe or symlinked');
    }
    if (fileStat.size > 8192) {
      throw usage('Global AE home configuration file exceeds size limit');
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let data;
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > 8192) {
      throw usage('Global AE home configuration file is invalid');
    }
    const raw = fs.readFileSync(fd, 'utf8');
    data = JSON.parse(raw);
  } catch (error) {
    if (error.code === 'E_USAGE') throw error;
    throw usage(`Global AE home configuration at ${file} is invalid`);
  } finally {
    fs.closeSync(fd);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.schema !== 1
    || typeof data.home !== 'string' || !data.home.length || data.home.length > 4096
    || !path.isAbsolute(data.home) || /[\u0000-\u001f\u007f]/.test(data.home)) {
    throw usage(`Global AE home configuration at ${file} is invalid`);
  }
  return canonicalizeStateHome(data.home);
}

export function runtimeHome(env = process.env) {
  const selected = runtimeSetting('HOME', env);
  if (selected) return canonicalizeStateHome(selected);
  const configured = readConfiguredGlobalHome(env);
  if (configured) return configured;
  const canonical = path.join(os.homedir(), '.ae');
  const legacy = path.join(os.homedir(), '.harness');
  const populated = dir => {
    try { return fs.readdirSync(dir).length > 0; } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const oldRecords = populated(legacy);
  if (oldRecords && populated(canonical)) {
    throw usage('Both ~/.ae and ~/.harness contain records; select --ae-home explicitly');
  }
  return canonicalizeStateHome(oldRecords ? legacy : canonical);
}

/** The copied hook's own location binds custom legacy installation roots. */
export function runtimeCopilotHome() {
  if (process.env.COPILOT_HOME) return path.resolve(process.env.COPILOT_HOME);
  const local = fileURLToPath(new URL('../..', import.meta.url));
  const packaged = path.basename(path.resolve(local)) === 'corpus' && fs.existsSync(path.resolve(local, '../bin/ae.mjs'));
  if (!packaged) return path.resolve(local);
  const xdg = process.env.XDG_CONFIG_HOME && path.join(process.env.XDG_CONFIG_HOME, 'copilot');
  return xdg && fs.existsSync(xdg) ? xdg : path.join(os.homedir(), '.copilot');
}

export function normalizeRuntimeEnvironment(env = process.env) {
  for (const key of Object.keys(env)) {
    if (!/^AE_[A-Z0-9_]+$/.test(key) || !env[key]) continue;
    const name = key.slice(3);
    const value = runtimeSetting(name, env);
    env[`HARNESS_${name}`] = value;
    if (name === 'HOME') env.AE_HOME = value;
  }
  return env;
}
