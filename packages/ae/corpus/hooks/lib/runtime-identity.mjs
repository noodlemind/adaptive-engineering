import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATE_DIRECTORY_FILE = '.ae-state.json';

function usage(message) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: 2, hint: 'ae help' });
}

export function runtimeSetting(name, env = process.env) {
  const canonical = env[`AE_${name}`];
  const legacy = env[`HARNESS_${name}`];
  const normalize = value => ['HOME', 'BIN'].includes(name) ? path.resolve(value) : value;
  if (canonical && legacy && normalize(canonical) !== normalize(legacy)) {
    throw usage(`AE_${name} conflicts with HARNESS_${name}; select one value`);
  }
  return canonical || legacy;
}

export function validateStateDirectory(directory, { mustExist = false } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\u0000-\u001f\u007f]/.test(directory)) {
    throw usage('AE state directory must be an absolute directory path');
  }
  const root = path.parse(directory).root;
  if (directory === root) throw usage('AE state directory cannot be a filesystem root');
  for (let current = directory; current !== root; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw usage(`AE state directory has a redirected or non-directory path: ${current}`);
    if (!stat && mustExist) throw usage(`Configured AE state directory is unavailable: ${directory}`);
  }
  return directory;
}

export function readStateDirectorySetting(user = os.homedir()) {
  const file = path.join(user, STATE_DIRECTORY_FILE);
  const invalid = () => usage(`Invalid AE state directory setting: ${file}`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw invalid();
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 8192) throw invalid();
    const bytes = Buffer.alloc(opened.size + 1);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== opened.size) throw invalid();
    const setting = JSON.parse(bytes.subarray(0, size).toString('utf8'));
    if (setting?.schema !== 1 || typeof setting.directory !== 'string' || !path.isAbsolute(setting.directory) || path.resolve(setting.directory) !== setting.directory) throw invalid();
    return setting.directory;
  } catch { throw invalid(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function configuredStateDirectory() {
  const directory = readStateDirectorySetting();
  return directory && validateStateDirectory(directory, { mustExist: true });
}

export function selectedRuntimeHome() {
  const selected = runtimeSetting('HOME');
  return selected ? path.resolve(selected) : configuredStateDirectory();
}

export function runtimeHome() {
  const selected = selectedRuntimeHome();
  if (selected) return selected;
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
  return oldRecords ? legacy : canonical;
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

export function normalizeRuntimeEnvironment(env = process.env, { useConfiguredHome = true } = {}) {
  for (const key of Object.keys(env)) {
    if (!/^AE_[A-Z0-9_]+$/.test(key) || !env[key]) continue;
    const name = key.slice(3);
    env[`HARNESS_${name}`] = runtimeSetting(name, env);
  }
  if (useConfiguredHome && !runtimeSetting('HOME', env)) {
    const configured = configuredStateDirectory();
    if (configured) env.HARNESS_HOME = configured;
  }
  return env;
}
