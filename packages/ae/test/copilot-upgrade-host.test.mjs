import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { acquireFileLock, releaseFileLock } from '../lib/file-lock.mjs';
import { LOCK_NAME, readLock } from '../lib/lock.mjs';
import { cmdUninstall } from '../lib/commands.mjs';

const bin = path.resolve(import.meta.dirname, '../bin/ae.mjs');
const leftovers = [
  'skills/caffeinated/references/experiment-workflow.md',
  'skills/codebase-context/references/diagrams.md',
  'skills/codebase-context/references/flow-models.md',
  'skills/create-primitive/assets/formal-verification/check.mjs',
  'skills/create-primitive/assets/state-model/check.mjs',
];

function isolated(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-upgrade-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'os-home');
  const copilotHome = path.join(root, 'copilot');
  const aeHome = path.join(root, 'ae');
  const workspace = path.join(root, 'workspace');
  for (const directory of [home, copilotHome, aeHome, workspace]) fs.mkdirSync(directory);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: fs.realpathSync(os.tmpdir()) + path.sep,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    HARNESS_NO_EVENTS: '1',
  };
  fs.mkdirSync(env.APPDATA, { recursive: true });
  fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  for (const key of ['AE_HOME', 'HARNESS_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME']) delete env[key];
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, '--copilot-home', copilotHome, '--ae-home', aeHome, '--workspace', workspace], {
    cwd: workspace, env, encoding: 'utf8', timeout: 120000,
  });
  return { root, home, copilotHome, aeHome, workspace, env, cli };
}

test('legacy host upgrade timeout outlasts the install-lock wait', () => {
  const commands = fs.readFileSync(path.resolve(import.meta.dirname, '../lib/commands.mjs'), 'utf8');
  const host = fs.readFileSync(path.resolve(import.meta.dirname, '../lib/hosts/command.mjs'), 'utf8');
  const wait = Number((commands.match(/INSTALL_LOCK_WAIT_MS = (\d+)/) || [])[1]);
  const timeoutLiteral = host.match(/timeout: (\d+)/);
  const timeoutNamed = host.match(/LEGACY_CHILD_TIMEOUT_MS = (\d+)/);
  const timeout = Number((timeoutLiteral || timeoutNamed || [])[1]);
  assert.equal(Number.isFinite(wait), true);
  assert.equal(Number.isFinite(timeout), true);
  assert.ok(timeout >= wait + 60000, `parent timeout ${timeout} must exceed lock wait ${wait} plus mutation time`);
});

test('upgrade --host copilot-vscode returns the upgrade envelope for an existing lock', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const result = f.cli('upgrade', '--host', 'copilot-vscode', '--dry-run', '--json');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.command, 'upgrade');
  assert.equal(body.integration.host, 'copilot-vscode');
  assert.equal(body.integration.status, 'ok');
  assert.equal(body.dryRun, true);
  assert.equal(body.installation.status, 'planned');
  assert.equal(typeof body.workspace, 'object');
  assert.notEqual(body.workspace, null);
  assert.equal(typeof body.checkReadiness, 'object');
  assert.notEqual(body.checkReadiness, null);
  assert.equal(body.integration.nativeQualification, 'unverified');
  assert.doesNotMatch(result.stdout + result.stderr, /unsupported selected host/);
  const lockPath = path.join(f.copilotHome, '.harness-lock.json');
  const before = fs.readFileSync(lockPath);
  const again = f.cli('upgrade', '--host', 'copilot-vscode', '--dry-run', '--json');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(fs.readFileSync(lockPath), before);
});

test('upgrade --host copilot-vscode requires an existing lock', t => {
  const f = isolated(t);
  const result = f.cli('upgrade', '--host', 'copilot-vscode', '--dry-run', '--json');
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.integration.reason, 'No existing Copilot lock. Run ae install or ae host setup.');
  assert.equal(body.integration.nativeQualification, 'unverified');
  assert.equal(fs.existsSync(path.join(f.copilotHome, '.harness-lock.json')), false);
  assert.doesNotMatch(result.stdout + result.stderr, /unsupported selected host/);
});

test('upgrade --require-existing refuses to recreate a missing Copilot lock', t => {
  const f = isolated(t);
  const result = f.cli('upgrade', '--target', 'vscode', '--require-existing', '--json');
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(fs.existsSync(path.join(f.copilotHome, '.harness-lock.json')), false);
  assert.match(result.stdout + result.stderr, /No existing Copilot lock/);
});

test('overlapping uninstall cannot leave a require-existing upgrade half-applied', async t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, '.harness-lock.json');
  const skillPath = path.join(f.copilotHome, 'skills/engineer/SKILL.md');
  const owned = JSON.parse(fs.readFileSync(lockPath, 'utf8')).files;
  fs.rmSync(skillPath);
  const upgrade = spawn(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--require-existing', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env: f.env, stdio: 'ignore', timeout: 120000,
  });
  const upgradeClosed = new Promise(resolve => upgrade.on('close', resolve));
  const started = Date.now();
  while (!fs.existsSync(skillPath) && upgrade.exitCode === null && Date.now() - started < 60000) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(skillPath), true);
  const uninstall = f.cli('uninstall', '--json');
  const upgradeStatus = await upgradeClosed;
  assert.equal(upgradeStatus, 0);
  assert.ifError(uninstall.error);
  assert.equal(uninstall.status, 0, uninstall.stderr || uninstall.stdout);
  const lockExists = fs.existsSync(lockPath);
  const leftover = owned.filter(relative => fs.existsSync(path.join(f.copilotHome, relative)));
  assert.equal(lockExists, false, `upgrade=${upgradeStatus} uninstall=${uninstall.status} ${uninstall.stdout}${uninstall.stderr}`);
  assert.equal(leftover.length, 0, leftover.slice(0, 8).join('\n'));
});

test('upgrade --host copilot-vscode refuses a CLI-only lock', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'cli', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const result = f.cli('upgrade', '--host', 'copilot-vscode', '--dry-run', '--json');
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.integration.reason, 'No existing Copilot lock. Run ae install or ae host setup.');
});

test('upgrade --host copilot-vscode refuses a lock that omits targets', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, '.harness-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  delete lock.targets;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  const result = f.cli('upgrade', '--host', 'copilot-vscode', '--dry-run', '--json');
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.integration.reason, 'No existing Copilot lock. Run ae install or ae host setup.');
});

test('upgrade --host copilot-vscode --no-events writes no checkout run journal', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const env = { ...f.env };
  delete env.HARNESS_NO_EVENTS;
  const result = spawnSync(process.execPath, [bin, 'upgrade', '--host', 'copilot-vscode', '--no-events', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const runtime = path.join(f.aeHome, 'checkouts');
  const journals = [];
  const walk = directory => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'runs.jsonl') journals.push(full);
    }
  };
  walk(f.aeHome);
  walk(f.workspace);
  assert.deepEqual(journals, []);
});

test('upgrade --host copilot-vscode journals one upgrade run', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const env = { ...f.env };
  delete env.HARNESS_NO_EVENTS;
  const result = spawnSync(process.execPath, [bin, 'upgrade', '--host', 'copilot-vscode', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const journals = [];
  const walk = directory => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'runs.jsonl') journals.push(full);
    }
  };
  walk(f.aeHome);
  walk(f.workspace);
  assert.equal(journals.length, 1, journals.join('\n'));
  const starts = fs.readFileSync(journals[0], 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(item => item.type === 'run.start' && item.command === 'upgrade');
  assert.equal(starts.length, 1, JSON.stringify(starts));
});

test('host setup --host copilot-vscode journals one upgrade run', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const env = { ...f.env };
  delete env.HARNESS_NO_EVENTS;
  const result = spawnSync(process.execPath, [bin, 'host', 'setup', '--host', 'copilot-vscode', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const journals = [];
  const walk = directory => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'runs.jsonl') journals.push(full);
    }
  };
  walk(f.aeHome);
  walk(f.workspace);
  assert.equal(journals.length, 1, journals.join('\n'));
  const starts = fs.readFileSync(journals[0], 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(item => item.type === 'run.start' && item.command === 'upgrade');
  assert.equal(starts.length, 1, JSON.stringify(starts));
});

test('isolated Copilot upgrade deletes lock-owned H17 leftovers', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, '.harness-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  for (const relative of leftovers) {
    const full = path.join(f.copilotHome, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'retired leftover\n');
    if (!lock.files.includes(relative)) lock.files.push(relative);
  }
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  const upgraded = f.cli('upgrade', '--host', 'copilot-vscode', '--json');
  assert.equal(upgraded.status, 0, upgraded.stdout + upgraded.stderr);
  for (const relative of leftovers) {
    assert.equal(fs.existsSync(path.join(f.copilotHome, relative)), false, relative);
  }
});

test('upgrade --host copilot-vscode does not configure previously unconfigured VS Code profiles', t => {
  const f = isolated(t);
  const settingsDir = process.platform === 'win32' ? path.join(f.home, 'AppData/Roaming/Code/User')
    : process.platform === 'darwin' ? path.join(f.home, 'Library/Application Support/Code/User')
      : path.join(f.home, '.config/Code/User');
  fs.mkdirSync(settingsDir, { recursive: true });
  const settingsPath = path.join(settingsDir, 'settings.json');
  fs.writeFileSync(settingsPath, '{}\n');
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{}\n');
  const upgraded = f.cli('upgrade', '--host', 'copilot-vscode', '--json');
  assert.equal(upgraded.status, 0, upgraded.stdout + upgraded.stderr);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{}\n');
  assert.equal(fs.existsSync(path.join(settingsDir, 'mcp.json')), false);
});

test('host remove cannot uninstall a Copilot home that became shared while waiting for the install mutex', async t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, LOCK_NAME);
  const handle = acquireFileLock(path.join(f.copilotHome, '.ae-install.lock'), { waitMs: 1000, staleMs: 180000 });
  const child = spawn(process.execPath, [bin, 'host', 'remove', '--host', 'copilot-vscode', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env: f.env,
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const started = Date.now();
  while (child.exitCode === null && Date.now() - started < 2000) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(child.exitCode, null, stdout + stderr);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.targets = ['cli', 'vscode'];
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  releaseFileLock(handle, { waitMs: 5000 });
  const status = await closed;
  assert.notEqual(status, 0, stdout + stderr);
  assert.equal(fs.existsSync(lockPath), true);
  assert.deepEqual(readLock(f.copilotHome, { strict: true })?.targets, ['cli', 'vscode']);
});

test('uninstall of a missing Copilot home does not create the home', t => {
  const f = isolated(t);
  fs.rmSync(f.copilotHome, { recursive: true, force: true });
  const result = f.cli('uninstall', '--json');
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(f.copilotHome), false);
});

test('uninstall that first observes a missing Copilot home does not remove a later install', async t => {
  const f = isolated(t);
  fs.rmSync(f.copilotHome, { recursive: true, force: true });
  const previous = {
    AE_HOME: process.env.AE_HOME,
    HARNESS_HOME: process.env.HARNESS_HOME,
    COPILOT_HOME: process.env.COPILOT_HOME,
    HOME: process.env.HOME,
  };
  Object.assign(process.env, { AE_HOME: f.aeHome, HARNESS_HOME: f.aeHome, COPILOT_HOME: f.copilotHome, HOME: f.home });
  const realExists = fs.existsSync.bind(fs);
  let armed = true;
  fs.existsSync = value => {
    const present = realExists(value);
    if (armed && path.resolve(String(value)) === path.resolve(f.copilotHome) && !present) {
      armed = false;
      fs.mkdirSync(f.copilotHome, { recursive: true });
      fs.writeFileSync(path.join(f.copilotHome, 'skills-marker.txt'), 'owned\n');
      fs.writeFileSync(path.join(f.copilotHome, LOCK_NAME), `${JSON.stringify({
        package: '@clype/ae', lockVersion: 2, installationRoot: f.copilotHome, targets: ['vscode'], files: ['skills-marker.txt'],
      }, null, 2)}\n`);
      return false;
    }
    return present;
  };
  try {
    await cmdUninstall(['uninstall', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace]);
  } finally {
    fs.existsSync = realExists;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(fs.existsSync(path.join(f.copilotHome, LOCK_NAME)), true);
  assert.equal(fs.readFileSync(path.join(f.copilotHome, 'skills-marker.txt'), 'utf8'), 'owned\n');
});

test('upgrade recomputes configured VS Code profiles after acquiring the install mutex', async t => {
  const f = isolated(t);
  const support = process.platform === 'darwin'
    ? path.join(f.home, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? path.join(f.home, 'AppData', 'Roaming')
      : path.join(f.home, '.config');
  const codeUser = path.join(support, 'Code', 'User');
  const insidersUser = path.join(support, 'Code - Insiders', 'User');
  fs.mkdirSync(codeUser, { recursive: true });
  fs.mkdirSync(insidersUser, { recursive: true });
  const installed = f.cli('install', '--target', 'vscode', '--configure-vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const insidersSettings = path.join(insidersUser, 'settings.json');
  const insidersMcp = path.join(insidersUser, 'mcp.json');
  const insidersReceipt = path.join(insidersUser, 'mcp.ae-lock.json');
  assert.equal(fs.existsSync(insidersSettings), true);
  const handle = acquireFileLock(path.join(f.copilotHome, '.ae-install.lock'), { waitMs: 1000, staleMs: 180000 });
  const child = spawn(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--require-existing', '--json', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace], {
    cwd: f.workspace, env: f.env,
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const started = Date.now();
  while (child.exitCode === null && Date.now() - started < 2000) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(child.exitCode, null, stdout + stderr);
  const settings = JSON.parse(fs.readFileSync(insidersSettings, 'utf8'));
  for (const key of ['chat.agentFilesLocations', 'chat.instructionsFilesLocations', 'chat.agentSkillsLocations', 'chat.hookFilesLocations']) delete settings[key];
  fs.writeFileSync(insidersSettings, `${JSON.stringify(settings, null, 2)}\n`);
  if (fs.existsSync(insidersMcp)) fs.rmSync(insidersMcp);
  if (fs.existsSync(insidersReceipt)) fs.rmSync(insidersReceipt);
  releaseFileLock(handle, { waitMs: 5000 });
  const status = await closed;
  assert.equal(status, 0, stdout + stderr);
  const after = fs.existsSync(insidersSettings) ? fs.readFileSync(insidersSettings, 'utf8') : '';
  assert.equal(/chat\.agentSkillsLocations/.test(after), false, after);
  assert.equal(fs.existsSync(insidersMcp), false);
});

test('a waiting upgrade keeps a newer VS Code home binding written while it waited', async t => {
  const f = isolated(t);
  const settingsDir = process.platform === 'win32' ? path.join(f.home, 'AppData/Roaming/Code/User')
    : process.platform === 'darwin' ? path.join(f.home, 'Library/Application Support/Code/User')
      : path.join(f.home, '.config/Code/User');
  fs.mkdirSync(settingsDir, { recursive: true });
  const installed = f.cli('install', '--target', 'vscode', '--configure-vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const mcpPath = path.join(settingsDir, 'mcp.json');
  const receiptPath = path.join(settingsDir, 'mcp.ae-lock.json');
  const homeB = path.join(f.root, 'ae-b');
  const skillsB = path.join(f.root, 'skills-b');
  fs.mkdirSync(homeB);
  fs.mkdirSync(skillsB);
  const rewrite = () => {
    const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    const args = mcp.servers.ae.args;
    args[args.indexOf('--ae-home') + 1] = homeB;
    args[args.indexOf('--skills-home') + 1] = skillsB;
    fs.writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`);
    fs.writeFileSync(receiptPath, `${JSON.stringify({ version: 1, server: 'ae', sha256: createHash('sha256').update(JSON.stringify(mcp.servers.ae)).digest('hex') }, null, 2)}\n`);
  };
  const boundHome = () => {
    const args = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).servers.ae.args;
    return { home: args[args.indexOf('--ae-home') + 1], skillsHome: args[args.indexOf('--skills-home') + 1] };
  };
  const env = { ...f.env };
  for (const key of ['AE_HOME', 'HARNESS_HOME', 'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME']) delete env[key];
  const handle = acquireFileLock(path.join(f.copilotHome, '.ae-install.lock'), { waitMs: 1000, staleMs: 180000 });
  const child = spawn(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--json', '--copilot-home', f.copilotHome, '--workspace', f.workspace], {
    cwd: f.workspace, env,
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const started = Date.now();
  while (child.exitCode === null && Date.now() - started < 2000) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(child.exitCode, null, stdout + stderr);
  rewrite();
  releaseFileLock(handle, { waitMs: 5000 });
  const status = await closed;
  assert.equal(status, 0, stdout + stderr);
  assert.deepEqual(boundHome(), { home: homeB, skillsHome: skillsB });
});

test('upgrade --host help is not native-only', t => {
  const f = isolated(t);
  const help = spawnSync(process.execPath, [bin, 'upgrade', '--help'], { cwd: f.workspace, env: f.env, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stdout + help.stderr);
  assert.match(help.stdout, /copilot-vscode/);
});

function vscodeUserDirs(home) {
  const support = process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming')
      : path.join(home, '.config');
  return {
    code: path.join(support, 'Code', 'User'),
    insiders: path.join(support, 'Code - Insiders', 'User'),
  };
}

function rewriteOwnedHome(userDir, homeB, skillsB) {
  const mcpPath = path.join(userDir, 'mcp.json');
  const receiptPath = path.join(userDir, 'mcp.ae-lock.json');
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  const args = mcp.servers.ae.args;
  args[args.indexOf('--ae-home') + 1] = homeB;
  args[args.indexOf('--skills-home') + 1] = skillsB;
  fs.writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`);
  fs.writeFileSync(receiptPath, `${JSON.stringify({ version: 1, server: 'ae', sha256: createHash('sha256').update(JSON.stringify(mcp.servers.ae)).digest('hex') }, null, 2)}\n`);
}

test('a waiting upgrade does not fail mixed VS Code homes before the install mutex', async t => {
  const f = isolated(t);
  const dirs = vscodeUserDirs(f.home);
  fs.mkdirSync(dirs.code, { recursive: true });
  fs.mkdirSync(dirs.insiders, { recursive: true });
  const installed = f.cli('install', '--target', 'vscode', '--configure-vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const homeB = path.join(f.root, 'ae-b');
  const skillsB = path.join(f.root, 'skills-b');
  fs.mkdirSync(homeB);
  fs.mkdirSync(skillsB);
  const env = { ...f.env };
  for (const key of ['AE_HOME', 'HARNESS_HOME', 'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME']) delete env[key];
  const handle = acquireFileLock(path.join(f.copilotHome, '.ae-install.lock'), { waitMs: 1000, staleMs: 180000 });
  rewriteOwnedHome(dirs.insiders, homeB, skillsB);
  const child = spawn(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--json', '--copilot-home', f.copilotHome, '--workspace', f.workspace], {
    cwd: f.workspace, env,
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const started = Date.now();
  while (child.exitCode === null && Date.now() - started < 2000) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(child.exitCode, null, stdout + stderr);
  const codeMcp = JSON.parse(fs.readFileSync(path.join(dirs.code, 'mcp.json'), 'utf8'));
  const codeArgs = codeMcp.servers.ae.args;
  rewriteOwnedHome(dirs.insiders, codeArgs[codeArgs.indexOf('--ae-home') + 1], codeArgs[codeArgs.indexOf('--skills-home') + 1]);
  releaseFileLock(handle, { waitMs: 5000 });
  const status = await closed;
  assert.equal(status, 0, stdout + stderr);
});

test('a missing lock still reports the missing-lock diagnostic when owned VS Code homes disagree', t => {
  const f = isolated(t);
  const dirs = vscodeUserDirs(f.home);
  fs.mkdirSync(dirs.code, { recursive: true });
  fs.mkdirSync(dirs.insiders, { recursive: true });
  const installed = f.cli('install', '--target', 'vscode', '--configure-vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const homeB = path.join(f.root, 'ae-b');
  const skillsB = path.join(f.root, 'skills-b');
  fs.mkdirSync(homeB);
  fs.mkdirSync(skillsB);
  rewriteOwnedHome(dirs.insiders, homeB, skillsB);
  fs.rmSync(path.join(f.copilotHome, '.harness-lock.json'));
  const env = { ...f.env };
  for (const key of ['AE_HOME', 'HARNESS_HOME', 'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME']) delete env[key];
  const result = spawnSync(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--require-existing', '--json', '--copilot-home', f.copilotHome, '--workspace', f.workspace], {
    cwd: f.workspace, env, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /No existing Copilot lock/);
  assert.doesNotMatch(result.stdout + result.stderr, /E_VSCODE_SETTINGS|different --ae-home/);
});

test('dry-run require-existing still reports a missing lock when owned VS Code homes disagree', t => {
  const f = isolated(t);
  const dirs = vscodeUserDirs(f.home);
  fs.mkdirSync(dirs.code, { recursive: true });
  fs.mkdirSync(dirs.insiders, { recursive: true });
  const installed = f.cli('install', '--target', 'vscode', '--configure-vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const homeB = path.join(f.root, 'ae-b');
  const skillsB = path.join(f.root, 'skills-b');
  fs.mkdirSync(homeB);
  fs.mkdirSync(skillsB);
  rewriteOwnedHome(dirs.insiders, homeB, skillsB);
  fs.rmSync(path.join(f.copilotHome, '.harness-lock.json'));
  const env = { ...f.env };
  for (const key of ['AE_HOME', 'HARNESS_HOME', 'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME']) delete env[key];
  const result = spawnSync(process.execPath, [bin, 'upgrade', '--target', 'vscode', '--require-existing', '--dry-run', '--json', '--copilot-home', f.copilotHome, '--workspace', f.workspace], {
    cwd: f.workspace, env, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /No existing Copilot lock/);
  assert.doesNotMatch(result.stdout + result.stderr, /E_VSCODE_SETTINGS|different --ae-home/);
});


test('host upgrade reports a missing lock lost while waiting for the install mutex', async t => {
  for (const json of [false, true]) {
    const f = isolated(t);
    const installed = f.cli('install', '--target', 'vscode', '--json');
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    const handle = acquireFileLock(path.join(f.copilotHome, '.ae-install.lock'), { waitMs: 1000, staleMs: 180000 });
    const args = [bin, 'upgrade', '--host', 'copilot-vscode', '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--workspace', f.workspace];
    if (json) args.push('--json');
    const child = spawn(process.execPath, args, { cwd: f.workspace, env: f.env });
    const closed = new Promise(resolve => child.on('close', resolve));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const started = Date.now();
    while (child.exitCode === null && Date.now() - started < 2000) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(child.exitCode, null, stdout + stderr);
    fs.rmSync(path.join(f.copilotHome, '.harness-lock.json'));
    releaseFileLock(handle, { waitMs: 5000 });
    const status = await closed;
    assert.equal(status, 2, stdout + stderr);
    assert.match(stdout + stderr, /No existing Copilot lock/);
    if (json) {
      const body = JSON.parse(stdout);
      assert.equal(body.integration.reason, 'No existing Copilot lock. Run ae install or ae host setup.');
    }
  }
});

test('hosts docs name IntelliJ removal through host remove', () => {
  const hosts = fs.readFileSync(path.resolve(import.meta.dirname, '../../../docs/hosts.md'), 'utf8');
  assert.match(hosts, /ae host remove --host copilot-intellij/);
  assert.doesNotMatch(hosts, /Remove a surface with `ae uninstall --target vscode` \(or `cli`, `intellij`\)/);
});

test('target-specific uninstall rejects a malformed ownership lock', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, LOCK_NAME);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const owned = lock.files.find(rel => fs.existsSync(path.join(f.copilotHome, rel)));
  assert.equal(typeof owned, 'string');
  lock.package = 'not-ae';
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  assert.throws(() => readLock(f.copilotHome, { strict: true }), /invalid ownership fields/);
  const result = f.cli('uninstall', '--target', 'vscode', '--json');
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(path.join(f.copilotHome, owned)), true);
});

test('target-specific uninstall and host remove reject an empty ownership list', t => {
  const f = isolated(t);
  const installed = f.cli('install', '--target', 'vscode', '--json');
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const lockPath = path.join(f.copilotHome, LOCK_NAME);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const owned = lock.files.find(rel => fs.existsSync(path.join(f.copilotHome, rel)));
  assert.equal(typeof owned, 'string');
  lock.targets = [];
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  assert.deepEqual(readLock(f.copilotHome, { strict: true })?.targets, []);
  const uninstalled = f.cli('uninstall', '--target', 'vscode', '--json');
  assert.notEqual(uninstalled.status, 0, uninstalled.stdout + uninstalled.stderr);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(path.join(f.copilotHome, owned)), true);
  const removed = f.cli('host', 'remove', '--host', 'copilot-vscode', '--json');
  assert.notEqual(removed.status, 0, removed.stdout + removed.stderr);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(path.join(f.copilotHome, owned)), true);
});

