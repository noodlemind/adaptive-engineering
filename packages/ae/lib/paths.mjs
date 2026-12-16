import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { assertNoSymlinkAncestors, writeFileContained } from './fs-safe.mjs';
import {
  canonicalizeStateHome,
  globalHomeConfigPath,
  normalizeRuntimeEnvironment,
  readConfiguredGlobalHome,
  runtimeHome,
} from '../corpus/hooks/lib/runtime-identity.mjs';

export { canonicalizeStateHome, globalHomeConfigPath, readConfiguredGlobalHome };

export function resolveCopilotHome(override) {
  if (override) return path.resolve(override);
  if (process.env.COPILOT_HOME) return path.resolve(process.env.COPILOT_HOME);
  if (process.env.XDG_CONFIG_HOME) {
    const xdg = path.join(process.env.XDG_CONFIG_HOME, 'copilot');
    if (fs.existsSync(xdg)) return xdg;
  }
  return path.join(os.homedir(), '.copilot');
}

export function resolveIntelliJHome() {
  if (process.env.AE_INTELLIJ_HOME) return path.resolve(process.env.AE_INTELLIJ_HOME);
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'github-copilot', 'intellij');
  }
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'github-copilot',
      'intellij'
    );
  }
  return path.join(os.homedir(), '.local', 'share', 'github-copilot', 'intellij');
}

export function resolveVSCodeSettingsPaths() {
  const paths = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    paths.push(path.join(appData, 'Code', 'User', 'settings.json'));
    paths.push(path.join(appData, 'Code - Insiders', 'User', 'settings.json'));
  } else if (process.platform === 'darwin') {
    const base = path.join(os.homedir(), 'Library', 'Application Support');
    paths.push(path.join(base, 'Code', 'User', 'settings.json'));
    paths.push(path.join(base, 'Code - Insiders', 'User', 'settings.json'));
  } else {
    const base = path.join(os.homedir(), '.config');
    paths.push(path.join(base, 'Code', 'User', 'settings.json'));
    paths.push(path.join(base, 'Code - Insiders', 'User', 'settings.json'));
  }
  return paths.filter((p) => fs.existsSync(path.dirname(p)));
}

export function pkgRootFromImportMeta(metaUrl) {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), '..');
}

/** Shared CLI and hook state authority, including legacy store discovery. */
export function harnessGlobalHome() {
  return runtimeHome();
}

export function writeConfiguredGlobalHome(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 4096 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw Object.assign(new Error('ae.home must be a valid directory path without control characters'), { code: 'E_USAGE', exit: 2, hint: 'ae config set ae.home <path>' });
  }
  const expanded = rawPath.replace(/^~(?=[/\\]|$)/, os.homedir());
  const canonical = canonicalizeStateHome(expanded);
  const root = path.parse(canonical).root;
  if (canonical === root) {
    throw Object.assign(new Error('ae.home cannot be a filesystem root'), { code: 'E_USAGE', exit: 2, hint: 'ae config set ae.home <path>' });
  }
  const leafStat = fs.lstatSync(canonical, { throwIfNoEntry: false });
  if (leafStat && (leafStat.isSymbolicLink() || !leafStat.isDirectory())) {
    throw Object.assign(new Error('ae.home must be a real directory, not a symlink or regular file'), { code: 'E_USAGE', exit: 2, hint: 'ae config set ae.home <path>' });
  }
  if (!assertNoSymlinkAncestors(root, path.relative(root, canonical))) {
    throw Object.assign(new Error('ae.home has a broken or unsafe redirected path'), { code: 'E_USAGE', exit: 2, hint: 'ae config set ae.home <path>' });
  }
  const file = globalHomeConfigPath(env);
  const configBase = path.dirname(path.dirname(file));
  const baseStat = fs.lstatSync(configBase, { throwIfNoEntry: false });
  if (!baseStat) {
    fs.mkdirSync(configBase, { recursive: true, mode: 0o700 });
  } else if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw Object.assign(new Error(`ae.home pointer directory is unsafe or symlinked: ${configBase}`), { code: 'E_TARGET', exit: 1 });
  }
  const written = writeFileContained(
    configBase,
    path.join('ae', 'home.json'),
    `${JSON.stringify({ schema: 1, home: canonical }, null, 2)}\n`,
    { mode: 0o600 }
  );
  if (!written) {
    throw Object.assign(new Error(`could not write ae.home pointer at ${file}`), { code: 'E_TARGET', exit: 1 });
  }
  return { file: written, home: canonical };
}

export function clearConfiguredGlobalHome(env = process.env) {
  const file = globalHomeConfigPath(env);
  const dir = path.dirname(file);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) return { file, removed: false };
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw Object.assign(new Error(`ae.home pointer directory is unsafe or symlinked: ${dir}`), { code: 'E_TARGET', exit: 1 });
  }
  const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!fileStat) return { file, removed: false };
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw Object.assign(new Error(`ae.home pointer file is unsafe or symlinked: ${file}`), { code: 'E_TARGET', exit: 1 });
  }
  fs.unlinkSync(file);
  return { file, removed: true };
}

export function resolveCopilotRuntime(flags = {}) {
  const copilotHome = resolveCopilotHome(flags.copilotHome);
  return {
    copilotHome,
    home: canonicalizeStateHome(flags.harnessHome || flags.home || harnessGlobalHome()),
    skillsHome: path.resolve(flags.skillsHome || process.env.AE_SKILLS_HOME || process.env.HARNESS_SKILLS_HOME || path.join(copilotHome, 'skills')),
    bin: path.join(copilotHome, '.ae-bin', 'bin', 'ae.mjs'),
  };
}

/** Apply --harness-home before any command reads the home. The flag wins over HARNESS_HOME. A repeated flag uses the last path, matching parseFlags. */
export function applyHarnessHomeFlag(argv, { valueFlags = new Set() } = {}) {
  const scan = argv.slice(0, argv.indexOf('--') === -1 ? argv.length : argv.indexOf('--'));
  for (let i = 0; i < scan.length; i++) {
    const token = scan[i];
    if (token !== '--skills-home' && !token.startsWith('--skills-home=')) {
      if (!token.includes('=') && valueFlags.has(token)) i++;
      continue;
    }
    const value = token === '--skills-home' ? scan[++i] : token.slice('--skills-home='.length);
    if (!value || value.startsWith('--') || /[\u0000-\u001f\u007f]/.test(value)) throw Object.assign(new Error('--skills-home requires a directory path'), { code: 'E_USAGE', exit: 2 });
    process.env.AE_SKILLS_HOME = process.env.HARNESS_SKILLS_HOME = path.resolve(value);
  }
  let chosen = null;
  const selections = new Map();
  for (let i = 0; i < scan.length; i++) {
    const token = scan[i];
    let value;
    let name;
    if (/^--(?:ae|harness)-home=/.test(token)) {
      name = token.slice(0, token.indexOf('='));
      value = token.slice(token.indexOf('=') + 1);
    } else if (token === '--ae-home' || token === '--harness-home') {
      name = token;
      value = scan[++i];
    } else {
      if (!token.includes('=') && valueFlags.has(token)) i++;
      continue;
    }
    if (!value || value.startsWith('--')) {
      throw Object.assign(new Error(`invalid ${name}: requires a directory path`), {
        code: 'E_USAGE',
        hint: 'ae help',
        exit: 2,
      });
    }
    chosen = value;
    selections.set(name, canonicalizeStateHome(value));
  }
  if (selections.size > 1 && new Set(selections.values()).size > 1) {
    throw Object.assign(new Error('--ae-home conflicts with --harness-home'), { code: 'E_USAGE', exit: 2 });
  }
  if (!chosen) {
    normalizeRuntimeEnvironment();
    return null;
  }
  process.env.HARNESS_HOME = canonicalizeStateHome(chosen);
  if (selections.has('--ae-home') || process.env.AE_HOME) process.env.AE_HOME = process.env.HARNESS_HOME;
  normalizeRuntimeEnvironment();
  return process.env.HARNESS_HOME;
}

function plannedCanonical(full) {
  const suffix = [];
  let current = path.resolve(full);
  try {
    while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
      suffix.unshift(path.basename(current));
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(full);
      current = parent;
    }
    return path.join(fs.realpathSync.native(current), ...suffix);
  } catch {
    return path.resolve(full);
  }
}

/** True when workspace (or its enclosing Git root) equals or encloses the AE state home. */
export function workspaceContainsStateHome(workspace, home) {
  if (!workspace || !home) return false;
  let product = plannedCanonical(workspace);
  for (let candidate = product; ; candidate = path.dirname(candidate)) {
    try {
      if (fs.lstatSync(path.join(candidate, '.git'), { throwIfNoEntry: false })) { product = candidate; break; }
    } catch { /* ignore unreadable ancestor */ }
    if (path.dirname(candidate) === candidate) break;
  }
  const target = plannedCanonical(home);
  const relative = path.relative(product, target);
  return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** True when an implicit cwd is the user home directory or encloses the AE state home. */
export function isImplicitNonWorkspaceCwd(workspace, home) {
  if (workspaceContainsStateHome(workspace, home)) return true;
  if (!workspace) return false;
  try {
    if (plannedCanonical(workspace) !== plannedCanonical(os.homedir())) return false;
    if (fs.lstatSync(path.join(workspace, '.git'), { throwIfNoEntry: false })) return false;
    if (fs.lstatSync(path.join(workspace, '.ae-project'), { throwIfNoEntry: false })) return false;
    return true;
  } catch {
    return false;
  }
}
