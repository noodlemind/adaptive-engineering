import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { applyHarnessHomeFlag } from '../lib/paths.mjs';

const bin = fileURLToPath(new URL('../bin/ae.mjs', import.meta.url));

function makeIsolatedEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: fs.realpathSync(os.tmpdir()) + path.sep,
  };
  for (const key of [
    'AE_HOME', 'HARNESS_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME',
    'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME', 'AE_INTELLIJ_HOME',
    'AE_BIN', 'HARNESS_BIN', 'HARNESS_NO_EVENTS',
  ]) {
    delete env[key];
  }
  return env;
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

test('leading global options work before commands and report clear usage errors when command is missing', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-leading-flags-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = makeIsolatedEnv(root);
  const customHome = path.join(root, 'custom-ae');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });

  const dryInstall = runCli(['--ae-home', customHome, 'install', '--target', 'cli', '--dry-run'], { cwd: root, env });
  assert.equal(dryInstall.status, 0, dryInstall.stdout + dryInstall.stderr);
  assert.doesNotMatch(dryInstall.stdout + dryInstall.stderr, /unknown command/i);

  const realInstall = runCli(['--ae-home', customHome, 'install', '--target', 'cli'], { cwd: root, env });
  assert.equal(realInstall.status, 0, realInstall.stdout + realInstall.stderr);

  const initRepo = runCli(['--workspace', repo, '--ae-home', customHome, 'init-repo', '--json'], { cwd: root, env });
  assert.equal(initRepo.status, 0, initRepo.stdout + initRepo.stderr);

  const inlineStatus = runCli([`--ae-home=${customHome}`, 'status', '--json'], { cwd: root, env });
  assert.equal(inlineStatus.status, 0, inlineStatus.stdout + inlineStatus.stderr);
  assert.equal(JSON.parse(inlineStatus.stdout).copilotHome, path.join(root, '.copilot'));

  const doctorRepo = runCli(['--workspace', repo, '--ae-home', customHome, 'doctor', '--json'], { cwd: root, env });
  assert.equal(doctorRepo.status, 0, doctorRepo.stdout + doctorRepo.stderr);
  assert.equal(JSON.parse(doctorRepo.stdout).pass, true);

  const hostCfg = path.join(root, 'claude-cfg');
  const hostSkills = path.join(root, 'claude-skills');
  const hostSetup = runCli(['--ae-home', customHome, 'host', 'setup', '--host', 'claude-code', '--config-home', hostCfg, '--skills-home', hostSkills, '--json'], { cwd: root, env });
  assert.equal(hostSetup.status, 0, hostSetup.stdout + hostSetup.stderr);
  assert.equal(JSON.parse(hostSetup.stdout).status, 'ok');

  // Positional subcommand preservation for commands that read argv[0]
  const knowledgeStatus = runCli(['--ae-home', customHome, 'knowledge', 'status', '--workspace', repo, '--json'], { cwd: root, env });
  assert.equal(knowledgeStatus.status, 0, knowledgeStatus.stdout + knowledgeStatus.stderr);

  const topHelp = runCli(['--ae-home', customHome, 'help'], { cwd: root, env });
  assert.equal(topHelp.status, 0, topHelp.stdout + topHelp.stderr);
  assert.match(topHelp.stdout, /Usage: ae \[global options\] <command>/);

  const cmdHelp = runCli(['--ae-home', customHome, 'help', 'install'], { cwd: root, env });
  assert.equal(cmdHelp.status, 0, cmdHelp.stdout + cmdHelp.stderr);
  assert.match(cmdHelp.stdout, /Usage: ae install/);

  const missingCmd = runCli(['--ae-home', customHome], { cwd: root, env });
  assert.equal(missingCmd.status, 2);
  assert.match(missingCmd.stderr, /missing command after global options/);
  assert.doesNotMatch(missingCmd.stderr, /unknown command: --ae-home/);

  const missingCmdJson = runCli(['--json', '--ae-home', customHome], { cwd: root, env });
  assert.equal(missingCmdJson.status, 2);
  const parsedErr = JSON.parse(missingCmdJson.stderr);
  assert.equal(parsedErr.error.code, 'E_USAGE');
  assert.match(parsedErr.error.message, /missing command/);

  const missingValue = runCli(['--ae-home'], { cwd: root, env });
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /--ae-home requires a value/);
  assert.doesNotMatch(missingValue.stderr, /unknown command: --ae-home/);
});

test('machine-wide commands run cleanly from user home (~) without external-state-home false positives', t => {
  const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-user-home-')));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = makeIsolatedEnv(fakeHome);

  const assertClean = (res, label) => {
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.equal(res.status, 0, `${label} failed:\n${combined}`);
    assert.doesNotMatch(combined, /workspace blocked|checks invalid|AE state home must be outside|AE home must be outside/i, `${label} emitted home collision error:\n${combined}`);
  };

  const installRes = runCli(['install', '--target', 'cli'], { cwd: fakeHome, env });
  assertClean(installRes, 'ae install --target cli');
  assert.match(installRes.stdout, /workspace none:/);

  const upgradeRes = runCli(['upgrade', '--target', 'cli'], { cwd: fakeHome, env });
  assertClean(upgradeRes, 'ae upgrade --target cli');
  assert.match(upgradeRes.stdout, /workspace none:/);

  assertClean(runCli(['status'], { cwd: fakeHome, env }), 'ae status');
  assertClean(runCli(['doctor'], { cwd: fakeHome, env }), 'ae doctor');
  const outsideAeHome = path.join(path.dirname(fakeHome), `outside-ae-${path.basename(fakeHome)}`);
  t.after(() => fs.rmSync(outsideAeHome, { recursive: true, force: true }));
  assertClean(runCli(['--ae-home', outsideAeHome, 'doctor'], { cwd: fakeHome, env }), 'ae --ae-home <outside> doctor');

  const discoverRes = runCli(['resources', 'discover', '--json'], { cwd: fakeHome, env });
  assertClean(discoverRes, 'ae resources discover --json');
  assert.equal(JSON.parse(discoverRes.stdout).verb, 'discover');

  assertClean(runCli(['config', 'show'], { cwd: fakeHome, env }), 'ae config show');
  assertClean(runCli(['config', 'set', 'blink.mode', 'fs'], { cwd: fakeHome, env }), 'ae config set');

  for (const host of ['claude-code', 'codex', 'cursor', 'terminal', 'copilot-cli']) {
    assertClean(runCli(['host', 'setup', '--host', host], { cwd: fakeHome, env }), `ae host setup --host ${host}`);
  }
  assertClean(runCli(['upgrade', '--host', 'claude-code'], { cwd: fakeHome, env }), 'ae upgrade --host claude-code');
  assertClean(runCli(['host', 'status', '--host', 'claude-code'], { cwd: fakeHome, env }), 'ae host status --host claude-code');
  assertClean(runCli(['host', 'remove', '--host', 'claude-code'], { cwd: fakeHome, env }), 'ae host remove --host claude-code');
  assertClean(runCli(['uninstall'], { cwd: fakeHome, env }), 'ae uninstall');

  // Running machine-wide commands from ~ must not create bogus checkout journals under ~/.ae/checkouts
  assert.equal(fs.existsSync(path.join(fakeHome, '.ae', 'checkouts')), false);
});

test('explicit --workspace still enforces external AE state home boundary even when workspace encloses ~/.ae', t => {
  const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-explicit-ws-')));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = makeIsolatedEnv(fakeHome);
  const nestedAeHome = path.join(fakeHome, '.ae');

  const initRes = runCli(['init-repo', '--workspace', fakeHome, '--ae-home', nestedAeHome, '--json'], { cwd: fakeHome, env });
  assert.notEqual(initRes.status, 0);
  assert.match(initRes.stdout + initRes.stderr, /AE state home must be outside the product checkout/);

  const checksRes = runCli(['checks', 'list', '--workspace', fakeHome, '--ae-home', nestedAeHome, '--json'], { cwd: fakeHome, env });
  assert.notEqual(checksRes.status, 0);
  assert.match(checksRes.stdout + checksRes.stderr, /AE state home must be outside the product checkout/);

  const discoveryFile = path.join(fakeHome, 'discovery.json');
  fs.writeFileSync(discoveryFile, JSON.stringify({
    schema: 1,
    operation: 'configure',
    roots: [{ path: path.join(fakeHome, '.copilot'), included: true, host: 'copilot' }],
    ongoing: false,
    autoIncludeNew: false,
  }));
  const discoverRes = runCli(['resources', 'discover', '--file', discoveryFile, '--workspace', fakeHome, '--ae-home', nestedAeHome, '--json'], { cwd: fakeHome, env });
  assert.notEqual(discoverRes.status, 0);
  assert.match(discoverRes.stdout + discoverRes.stderr, /AE home must be outside the product workspace/);
});

test('applyHarnessHomeFlag skips valued-flag arguments and missing-value errors name --ae-home', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-flag-skip-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = makeIsolatedEnv(root);

  const prevAeHome = process.env.AE_HOME;
  const prevHarnessHome = process.env.HARNESS_HOME;
  try {
    delete process.env.AE_HOME;
    delete process.env.HARNESS_HOME;
    // Value of --claim happens to be '--ae-home'; must not be misread as an --ae-home flag
    const selected = applyHarnessHomeFlag(['--claim', '--ae-home'], { valueFlags: new Set(['--claim']) });
    assert.equal(selected, null);
    assert.throws(
      () => applyHarnessHomeFlag(['--ae-home'], { valueFlags: new Set() }),
      /invalid --ae-home: requires a directory path/,
    );
  } finally {
    if (prevAeHome === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prevAeHome;
    if (prevHarnessHome === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prevHarnessHome;
  }

  const badFlag = runCli(['install', '--ae-home'], { cwd: root, env });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /invalid --ae-home/);
  assert.doesNotMatch(badFlag.stderr, /invalid --harness-home/);
});

test('symlinked ancestor directories (e.g. macOS OneDrive) work for --ae-home and AE_HOME while symlinked leaf is still refused', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-symlink-ancestor-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = makeIsolatedEnv(root);
  const cloudTarget = path.join(root, 'Library', 'CloudStorage', 'OneDrive-EnterpriseName');
  fs.mkdirSync(cloudTarget, { recursive: true });
  const symlinkedParent = path.join(root, 'OneDrive - Enterprise Name');
  try {
    fs.symlinkSync(cloudTarget, symlinkedParent, 'dir');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      return t.skip('Windows symlink privileges unavailable');
    }
    throw error;
  }

  const symlinkedAeHome = path.join(symlinkedParent, 'adaptive-engineering-home');
  const realAeHome = path.join(cloudTarget, 'adaptive-engineering-home');

  const installRes = runCli(['--ae-home', symlinkedAeHome, 'install', '--target', 'cli'], { cwd: root, env });
  assert.equal(installRes.status, 0, installRes.stdout + installRes.stderr);

  const doctorRes = runCli(['--ae-home', symlinkedAeHome, 'doctor', '--json'], { cwd: root, env });
  assert.equal(doctorRes.status, 0, doctorRes.stdout + doctorRes.stderr);
  assert.equal(JSON.parse(doctorRes.stdout).pass, true);

  const hostCfg = path.join(root, 'claude-cfg');
  const hostSkills = path.join(root, 'claude-skills');
  const hostSetup = runCli(['--ae-home', symlinkedAeHome, 'host', 'setup', '--host', 'claude-code', '--config-home', hostCfg, '--skills-home', hostSkills, '--json'], { cwd: root, env });
  assert.equal(hostSetup.status, 0, hostSetup.stdout + hostSetup.stderr);
  const hostOut = JSON.parse(hostSetup.stdout);
  assert.equal(hostOut.status, 'ok');
  assert.equal(hostOut.roots.home, realAeHome);

  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });

  const initRes = runCli(['--ae-home', symlinkedAeHome, 'init-repo', '--workspace', repo, '--json'], { cwd: root, env });
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

  const doctorRepo = runCli(['--ae-home', symlinkedAeHome, 'doctor', '--workspace', repo, '--json'], { cwd: root, env });
  assert.equal(doctorRepo.status, 0, doctorRepo.stdout + doctorRepo.stderr);
  assert.equal(JSON.parse(doctorRepo.stdout).pass, true);

  const envDoctor = runCli(['doctor', '--workspace', repo, '--json'], {
    cwd: root,
    env: { ...env, AE_HOME: symlinkedAeHome },
  });
  assert.equal(envDoctor.status, 0, envDoctor.stdout + envDoctor.stderr);
  assert.equal(JSON.parse(envDoctor.stdout).pass, true);

  // Fail-closed: if the --ae-home leaf directory itself is a symlink, it must still be refused.
  const leafTarget = path.join(root, 'leaf-target');
  fs.mkdirSync(leafTarget, { recursive: true });
  const symlinkedLeaf = path.join(root, 'symlinked-leaf-ae');
  fs.symlinkSync(leafTarget, symlinkedLeaf, 'dir');

  const leafInstall = runCli(['--ae-home', symlinkedLeaf, 'install', '--target', 'cli'], { cwd: root, env });
  assert.notEqual(leafInstall.status, 0, 'symlinked --ae-home leaf must still be refused');

  const leafDoctor = runCli(['--ae-home', symlinkedLeaf, 'doctor'], { cwd: root, env });
  assert.notEqual(leafDoctor.status, 0, 'symlinked --ae-home leaf must still be refused');

  const leafHost = runCli(['--ae-home', symlinkedLeaf, 'host', 'setup', '--host', 'claude-code', '--config-home', path.join(root, 'cfg2'), '--skills-home', path.join(root, 'skills2')], { cwd: root, env });
  assert.notEqual(leafHost.status, 0, 'symlinked --ae-home leaf must still be refused');
});

test('ae help supports global options such as --ae-home without failing value validation', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-help-global-opt-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = makeIsolatedEnv(root);

  const aeHomeHelp = runCli(['help', '--ae-home'], { cwd: root, env });
  assert.equal(aeHomeHelp.status, 0, aeHomeHelp.stdout + aeHomeHelp.stderr);
  assert.match(aeHomeHelp.stdout, /ae --ae-home <path> <command>/);
  assert.match(aeHomeHelp.stdout, /AE_HOME/);
  assert.doesNotMatch(aeHomeHelp.stderr, /invalid --ae-home/);

  const harnessHomeHelp = runCli(['help', '--harness-home'], { cwd: root, env });
  assert.equal(harnessHomeHelp.status, 0, harnessHomeHelp.stdout + harnessHomeHelp.stderr);
  assert.match(harnessHomeHelp.stdout, /--ae-home/);

  const noColorAeHomeHelp = runCli(['help', '--ae-home', '--no-color'], { cwd: root, env });
  assert.equal(noColorAeHomeHelp.status, 0, noColorAeHomeHelp.stdout + noColorAeHomeHelp.stderr);
  assert.match(noColorAeHomeHelp.stdout, /ae --ae-home <path> <command>/);

  const optionsHelp = runCli(['help', 'options'], { cwd: root, env });
  assert.equal(optionsHelp.status, 0, optionsHelp.stdout + optionsHelp.stderr);
  assert.match(optionsHelp.stdout, /--ae-home <path>/);

  const noColorTopHelp = runCli(['help', '--no-color'], { cwd: root, env });
  assert.equal(noColorTopHelp.status, 0, noColorTopHelp.stdout + noColorTopHelp.stderr);
  assert.match(noColorTopHelp.stdout, /Usage: ae \[global options\] <command>/);

  const installHelpWithDanglingFlag = runCli(['install', '--ae-home', '--help'], { cwd: root, env });
  assert.equal(installHelpWithDanglingFlag.status, 0, installHelpWithDanglingFlag.stdout + installHelpWithDanglingFlag.stderr);
  assert.match(installHelpWithDanglingFlag.stdout, /Usage: ae install/);
});
