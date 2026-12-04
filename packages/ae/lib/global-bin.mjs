import fs from 'fs';
import os from 'os';
import path from 'path';
import { readLock } from './lock.mjs';
import { resolveContainedPath } from './sync.mjs';
import { resolveCopilotRuntime } from './paths.mjs';
import { STATE_DIRECTORY_FILE } from '../corpus/hooks/lib/runtime-identity.mjs';

const PATH_MARKER = '# harness global bin';
const PATH_EXPORT = 'export PATH="$HOME/.copilot/bin:$PATH"';

export const INSTALL_FIX_HINT =
  'ae install  (from a repository checkout: npm install -g ./packages/ae && ae install; local: node packages/ae/bin/ae.mjs install)';

export function globalBinDir(copilotHome) {
  return path.join(copilotHome, 'bin');
}

export function globalHarnessShimPath(copilotHome) {
  return path.join(globalBinDir(copilotHome), 'ae');
}

function harnessShimSource({ home, skillsHome }) {
  return `#!/usr/bin/env node
/**
 * Global harness shim — installed by ae install.
 * Delegates to ~/.copilot/.ae-bin/bin/ae.mjs
 * Invoke: ae …  or  node ~/.copilot/bin/ae …
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installedHome = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const copilotHome = path.resolve(process.env.COPILOT_HOME || installedHome);
const bin = path.join(copilotHome, '.ae-bin', 'bin', 'ae.mjs');

if (!fs.existsSync(bin)) {
  console.error('[x] E_NO_RUNTIME');
  console.error('  global harness runtime missing at ' + bin);
  console.error('  -> fix   ' + ${JSON.stringify(INSTALL_FIX_HINT)});
  console.error('  exit 1');
  process.exit(1);
}

const args = process.argv.slice(2);
const env = { ...process.env, COPILOT_HOME: copilotHome };
if (path.relative(installedHome, copilotHome) === '') {
  const boundary = args.indexOf('--');
  const setupArgs = args.slice(1, boundary === -1 ? args.length : boundary);
  const selectsState = ['host', 'install', 'upgrade'].includes(args[0])
    && setupArgs.some(arg => arg === '--state-directory' || arg.startsWith('--state-directory='));
  const savedState = path.join(os.homedir(), ${JSON.stringify(STATE_DIRECTORY_FILE)});
  // The CLI validates the selector. Avoid hiding a saved or invalid selector behind the launcher's fallback.
  if (!env.AE_HOME && !env.HARNESS_HOME && !selectsState && !fs.lstatSync(savedState, { throwIfNoEntry: false })) {
    env.AE_HOME = ${JSON.stringify(home)};
  }
  if (!env.AE_SKILLS_HOME && !env.HARNESS_SKILLS_HOME) env.AE_SKILLS_HOME = ${JSON.stringify(skillsHome)};
}
const result = spawnSync(process.execPath, [bin, ...args], {
  stdio: 'inherit',
  cwd: process.cwd(),
  env,
});
process.exit(result.status ?? 1);
`;
}

export function installGlobalHarnessShim(copilotHome, flags, log) {
  const shimPath = resolveContainedPath(copilotHome, 'bin/ae');
  if (!shimPath) throw Object.assign(new Error('refusing an unsafe global shim target'), { code: 'E_TARGET', exit: 1 });
  const stats = { path: shimPath, created: false, updated: false };
  let existed = false;
  try {
    const stat = fs.lstatSync(shimPath);
    existed = true;
    if (!stat.isFile() || stat.isSymbolicLink()
        || !/Global harness shim[\s\S]*installed by ae install/.test(fs.readFileSync(shimPath, 'utf8'))) {
      throw Object.assign(new Error(`refusing to replace an unrelated command at ${shimPath}`), { code: 'E_TARGET', exit: 1 });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (flags.dryRun) {
    log(`would write global harness shim: ${shimPath}`);
    stats.updated = true;
    return stats;
  }

  fs.mkdirSync(path.dirname(shimPath), { recursive: true });
  const source = harnessShimSource(resolveCopilotRuntime({ ...flags, copilotHome }));
  fs.writeFileSync(shimPath, source, 'utf8');
  try {
    fs.chmodSync(shimPath, 0o755);
  } catch {
    /* windows */
  }
  stats[existed ? 'updated' : 'created'] = true;
  const legacy = resolveContainedPath(copilotHome, 'bin/harness');
  const lock = readLock(copilotHome);
  if (legacy && ['harness', 'ae-harness'].includes(lock?.package) && Array.isArray(lock.files) && lock.files.includes('bin/harness')) {
    try {
      const stat = fs.lstatSync(legacy);
      if (stat.isFile() && !stat.isSymbolicLink()
          && /Global harness shim[\s\S]*installed by (?:harness|ae) install/.test(fs.readFileSync(legacy, 'utf8'))) {
        fs.writeFileSync(legacy, source, 'utf8');
        stats.legacyPath = legacy;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  log(`${existed ? 'updated' : 'created'} global harness shim: ${shimPath}`);
  return stats;
}

export function findHarnessOnPath() {
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH');
  const entries = String(process.env[pathKey] || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['ae.cmd', 'ae.exe', 'ae.mjs', 'ae'] : ['ae'];
  for (const dir of entries) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // This PATH entry does not contain the shim.
      }
    }
  }
  return null;
}

export function configureShellPath(copilotHome, flags, log) {
  const binDir = path.resolve(globalBinDir(copilotHome));
  const home = os.homedir();
  const defaultBin = path.join(home, '.copilot', 'bin');
  const useDefault = binDir === defaultBin;
  const pathExport = useDefault ? PATH_EXPORT : `export PATH='${binDir.replaceAll("'", "'\\''")}':"$PATH"`;
  const candidates = ['.zshrc', '.bashrc', '.bash_profile', '.profile'];
  let updated = 0;

  for (const rc of candidates) {
    const rcPath = path.join(home, rc);
    if (!fs.existsSync(rcPath)) continue;
    const content = fs.readFileSync(rcPath, 'utf8');
    if (content.includes(pathExport) || useDefault && content.includes('.copilot/bin')) {
      if (flags.verbose) log(`skip PATH (already configured): ${rcPath}`);
      continue;
    }
    const block = `\n${PATH_MARKER}\n${pathExport}\n`;
    if (flags.dryRun) {
      log(`would append PATH to ${rcPath}`);
      updated++;
      continue;
    }
    fs.appendFileSync(rcPath, block, 'utf8');
    log(`appended ${binDir} to PATH via ${rc}`);
    updated++;
  }

  if (updated === 0 && !flags.dryRun) {
    log(`ensure ${binDir} is on PATH (run with --configure-path or add manually)`);
  }
  return { updated, binDir };
}
