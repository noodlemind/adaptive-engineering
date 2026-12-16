import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CONFIG_KEYS, CONFIG_SCHEMA, coerceValue, resolveConfig, setConfigValue } from '../lib/config.mjs';
import { configResultOf } from '../lib/config-cmd.mjs';
import { inspectResultOf } from '../lib/inspect-cmd.mjs';
import { EXIT } from '../lib/style.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A workspace + user home pair, the two scopes every test needs. */
function scopes() {
  return { workspace: tempDir('cfg-ws-'), copilotHome: tempDir('cfg-home-') };
}

function writeProjectConfig({ workspace }, body) {
  fs.mkdirSync(path.join(workspace, '.ae-project'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.ae-project', 'config.yaml'), body);
}

function run(argv, { workspace, copilotHome }) {
  const harnessFlags = ['--workspace', workspace, '--copilot-home', copilotHome, '--no-events'];
  const boundary = argv.indexOf('--');
  const full = boundary === -1
    ? [...argv, ...harnessFlags]
    : [...argv.slice(0, boundary), ...harnessFlags, ...argv.slice(boundary)];
  return spawnSync(process.execPath, [binPath, ...full], { cwd: packageRoot, encoding: 'utf8' });
}

test('every declared key is consumed by code that exists', () => {
    const libDir = path.join(packageRoot, 'lib');
  const sources = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mjs') && entry.name !== 'config.mjs' && entry.name !== 'config-cmd.mjs') {
        sources.push(fs.readFileSync(full, 'utf8'));
      }
    }
  };
  walk(libDir);
  const body = sources.join('\n');
  for (const key of CONFIG_KEYS) {
    assert.match(body, new RegExp(key.replace('.', '\\.')), `${key} is declared but nothing reads it`);
  }
});

test('an unset key resolves to its declared default, attributed to default', () => {
  const s = scopes();
  const { values, provenance } = resolveConfig(s);
  for (const key of CONFIG_KEYS) {
    assert.deepEqual(values[key], CONFIG_SCHEMA[key].default);
    assert.equal(provenance[key].source, 'default');
  }
});

test('the user scope overrides the default and says so', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '90', ...s });
  const { values, provenance } = resolveConfig(s);
  assert.equal(values['exec.timeout_seconds'], 90);
  assert.equal(provenance['exec.timeout_seconds'].source, 'user');
});

// The core of the merge rule, from the attacker's side.
test('a project cannot loosen a restrictive key the user tightened', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '60', ...s });
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: 900\n');

  const { values, provenance } = resolveConfig(s);
  assert.equal(values['exec.timeout_seconds'], 60, 'the safer scope must win');
  assert.equal(provenance['exec.timeout_seconds'].source, 'user');
  assert.match(provenance['exec.timeout_seconds'].note, /less restrictive/,
    'a value that silently ignores what the project asked for has to say it did');
});

test('a project CAN tighten a restrictive key — restriction is always allowed', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '600', ...s });
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: 5\n');
  const { values, provenance } = resolveConfig(s);
  assert.equal(values['exec.timeout_seconds'], 5);
  assert.equal(provenance['exec.timeout_seconds'].source, 'project');
});

test('a project cannot re-enable a shell the user disabled', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.bash_enabled', value: 'false', ...s });
  writeProjectConfig(s, 'version: 1\nexec.bash_enabled: true\n');
  assert.equal(resolveConfig(s).values['exec.bash_enabled'], false);
});

test('an untrusted project contributes no effective value at all', () => {
  const s = scopes();
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: 5\n');

  const trusted = resolveConfig({ ...s, projectTrusted: true });
  assert.equal(trusted.values['exec.timeout_seconds'], 5);

  const untrusted = resolveConfig({ ...s, projectTrusted: false });
  assert.equal(untrusted.values['exec.timeout_seconds'], 600, 'an unapproved project must not change execution');
  assert.match(untrusted.provenance['exec.timeout_seconds'].note, /not trusted/);
});

test('a list key unions across scopes', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.allow_env', value: 'FROM_USER', ...s });
  writeProjectConfig(s, 'version: 1\nexec.allow_env: [FROM_PROJECT]\n');
  assert.deepEqual(resolveConfig(s).values['exec.allow_env'], ['FROM_PROJECT', 'FROM_USER']);
});

test('schema validation rejects out-of-range, wrong-typed, and malformed values', () => {
  assert.throws(() => coerceValue('exec.timeout_seconds', '0'), (e) => e.code === 'E_USAGE');
  assert.throws(() => coerceValue('exec.timeout_seconds', '3601'), (e) => e.code === 'E_USAGE');
  assert.throws(() => coerceValue('exec.timeout_seconds', 'soon'), (e) => e.code === 'E_USAGE');
  assert.throws(() => coerceValue('exec.bash_enabled', 'yes'), (e) => e.code === 'E_USAGE');
  assert.throws(() => coerceValue('exec.allow_env', '9NOT-A-NAME'), (e) => e.code === 'E_USAGE');
  assert.throws(() => coerceValue('exec.nope', '1'), (e) => e.code === 'E_USAGE');
  assert.equal(coerceValue('exec.timeout_seconds', '30'), 30);
  assert.equal(coerceValue('exec.bash_enabled', 'false'), false);
  assert.deepEqual(coerceValue('exec.allow_env', 'A, B'), ['A', 'B']);
});

test('a malformed file is reported, never silently skipped', () => {
  const s = scopes();
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: not-a-number\n');
  const { errors, values } = resolveConfig(s);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /exec\.timeout_seconds/);
  assert.equal(values['exec.timeout_seconds'], 600, 'the unparseable value must not become the effective one');

  const res = run(['config', 'validate'], s);
  assert.equal(res.status, 1, 'validate must exit non-zero so CI can gate on it');
});

test('an unknown key in a file is an error rather than a silent no-op', () => {
  const s = scopes();
  writeProjectConfig(s, 'version: 1\nexec.turbo: true\n');
  assert.match(resolveConfig(s).errors[0], /unknown key exec\.turbo/);
});

test('set refuses to overwrite a file it could not fully parse', () => {
  const s = scopes();
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: not-a-number\n');
  assert.throws(
    () => setConfigValue({ scope: 'project', key: 'exec.bash_enabled', value: 'false', ...s }),
    (e) => e.code === 'E_TARGET' && /refusing to write/.test(e.message),
  );
});

test('set preserves the keys it is not changing', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '120', ...s });
  setConfigValue({ scope: 'user', key: 'exec.bash_enabled', value: 'false', ...s });
  const { values } = resolveConfig(s);
  assert.equal(values['exec.timeout_seconds'], 120);
  assert.equal(values['exec.bash_enabled'], false);
});

test('set defaults to user scope when --scope is omitted (TUI/TUX sugar)', () => {
  const s = scopes();
  const res = run(['config', 'set', 'exec.timeout_seconds', '30'], s);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /exec\.timeout_seconds/);
  assert.match(res.stdout, /user/);
  const body = fs.readFileSync(path.join(s.copilotHome, 'harness', 'config.yaml'), 'utf8');
  assert.match(body, /timeout_seconds:\s*30/);
});

test('set reports the effective value after the write, not just what it wrote', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '60', ...s });
  const res = run(['config', 'set', 'exec.timeout_seconds', '900', '--scope', 'project', '--json'], s);
  const result = JSON.parse(res.stdout);
  assert.equal(result.written, 900, 'the file got what was asked for');
  assert.equal(result.value, 60, 'but the effective value is still the user ceiling');
  assert.equal(result.effectiveChanged, false,
    'an operator who walks away believing the limit changed is the failure this field prevents');
});

test('an unknown key is a not-found, and an unknown verb is a usage error', () => {
  const s = scopes();
  const badKey = run(['config', 'get', 'exec.nope'], s);
  assert.equal(badKey.status, EXIT.notFound);
  const badVerb = run(['config', 'frobnicate'], s);
  assert.equal(badVerb.status, EXIT.usage);
});

// --- the policy actually reaching the execution surface ---

test('exec takes its default timeout from configuration', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '1', ...s });
  const res = run(['exec', '--', process.execPath, '-e', 'setTimeout(() => {}, 60000)'], s);
  assert.equal(res.status, EXIT.timedOut, 'the configured ceiling must apply without an explicit --timeout');
});

test('exec unions the configured allowlist with the flag', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.allow_env', value: 'FROM_CONFIG', ...s });
  const res = spawnSync(
    process.execPath,
    [binPath, 'exec', '--allow-env', 'FROM_FLAG', '--workspace', s.workspace, '--copilot-home', s.copilotHome, '--no-events',
      '--', process.execPath, '-e', 'console.log(JSON.stringify([process.env.FROM_CONFIG, process.env.FROM_FLAG]))'],
    { cwd: packageRoot, encoding: 'utf8', env: { ...process.env, FROM_CONFIG: 'a', FROM_FLAG: 'b' } },
  );
  assert.match(res.stdout, /\["a","b"\]/, 'both sources of allowlist entries must reach the child');
});

// P3AC2: "bash is separately allowed or denied by policy".
test('bash is denied by policy while exec keeps working', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.bash_enabled', value: 'false', ...s });

  const denied = run(['bash', '--', 'echo ran'], s);
  assert.equal(denied.status, EXIT.needsApproval, 'a denied shell is an approval problem, not a usage or internal error');
  assert.match(denied.stdout + denied.stderr, /E_DENIED/);
  assert.equal((denied.stdout + denied.stderr).includes('ran'), false, 'the script must never have run');

  const allowed = run(['exec', '--', process.execPath, '-e', 'console.log("exec-ok")'], s);
  assert.equal(allowed.status, EXIT.ok, 'denying bash must not deny exec — they are separately gated');
  assert.match(allowed.stdout, /exec-ok/);
});

test('a denied bash reports the denial rather than a syntax complaint about the script', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.bash_enabled', value: 'false', ...s });
    const res = run(['bash'], s);
  assert.equal(res.status, EXIT.needsApproval);
  assert.match(res.stdout + res.stderr, /disabled by configuration/);
});

// --- folded from review souvenirs -----------------------------------------

test('a project cannot loosen a restrictive key past the default when no user value exists', async () => {
  const { approveProject } = await import('../lib/trust.mjs');
  const s = scopes();
  writeProjectConfig(s, 'version: 1\nexec.timeout_seconds: 3600\n');
  approveProject(s);
  const { values, provenance } = resolveConfig({ ...s, projectTrusted: true });
  assert.equal(values['exec.timeout_seconds'], 600, 'restrictive arithmetic must not depend on a second scope existing');
  assert.match(provenance['exec.timeout_seconds'].note, /less restrictive/);
});

test('the user scope is still free to raise a limit above the default', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.timeout_seconds', value: '900', ...s });
  assert.equal(resolveConfig(s).values['exec.timeout_seconds'], 900);
});

test('inherited Object.prototype keys are rejected by the config schema, not silently accepted', () => {
  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.equal(Object.hasOwn(CONFIG_SCHEMA, key), false, `${key} must not be an own key`);
    assert.throws(() => coerceValue(key, 'anything'), (e) => e.code === 'E_USAGE',
      `${key} must not resolve via inheritance and skip validation`);
  }
});

test('a config file naming a prototype key reports it as unknown instead of storing it', () => {
  const s = scopes();
  fs.mkdirSync(path.join(s.copilotHome, 'harness'), { recursive: true });
  fs.writeFileSync(path.join(s.copilotHome, 'harness', 'config.yaml'), 'toString: 1\nconstructor: 2\n');
  const cfg = resolveConfig(s);
  assert.equal(cfg.errors.length, 2, 'an unknown key is reported, never silently accepted');
  for (const e of cfg.errors) assert.match(e, /unknown key/);
});

test('a list is normalized whether one scope or two contributed it', () => {
  const s = scopes();
  setConfigValue({ scope: 'user', key: 'exec.allow_env', value: 'A,A', ...s });
  assert.deepEqual(resolveConfig(s).values['exec.allow_env'], ['A']);
});

test('config and inspect positionals are not swallowed by boolean or value flags', async () => {
  const s = scopes();
  const shown = await configResultOf(['--json', 'show', '--workspace', s.workspace, '--copilot-home', s.copilotHome], {});
  assert.equal(shown.verb, 'show');

  const got = await configResultOf(['--json', 'get', 'exec.network', '--workspace', s.workspace, '--copilot-home', s.copilotHome], {});
  assert.equal(got.verb, 'get');
  assert.equal(got.key, 'exec.network');

  const updated = await configResultOf(['--json', 'set', 'exec.timeout_seconds', '30', '--workspace', s.workspace, '--copilot-home', s.copilotHome], {});
  assert.equal(updated.verb, 'set');
  assert.equal(updated.key, 'exec.timeout_seconds');
  assert.equal(updated.value, 30);

  const inspected = await inspectResultOf(['--workspace', s.workspace, '--copilot-home', s.copilotHome, 'permissions'], {});
  assert.equal(inspected.verb, 'permissions');
  assert.equal(inspected.workspace, s.workspace);
});

test('ae config set ae.home persists global default home, refreshes installed hosts, and unset reverts it', t => {
  const fakeHome = tempDir('ae-global-home-');
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    TMPDIR: fs.realpathSync(os.tmpdir()) + path.sep,
  };
  for (const key of [
    'AE_HOME', 'HARNESS_HOME', 'COPILOT_HOME',
    'AE_SKILLS_HOME', 'HARNESS_SKILLS_HOME', 'AE_INTELLIJ_HOME',
    'AE_BIN', 'HARNESS_BIN', 'HARNESS_NO_EVENTS',
  ]) {
    delete env[key];
  }
  const runCli = (args, cwd = fakeHome, extraEnv = {}) => spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
  });

  const cloudTarget = path.join(fakeHome, 'Library', 'CloudStorage', 'OneDrive-EnterpriseName');
  fs.mkdirSync(cloudTarget, { recursive: true });
  const symlinkedParent = path.join(fakeHome, 'OneDrive - Enterprise Name');
  let homeAParam = path.join(cloudTarget, 'adaptive-engineering-home');
  let homeAReal = homeAParam;
  if (process.platform !== 'win32') {
    fs.symlinkSync(cloudTarget, symlinkedParent, 'dir');
    homeAParam = path.join(symlinkedParent, 'adaptive-engineering-home');
  }

  // Rejects project scope and symlinked leaf
  const projErr = runCli(['config', 'set', 'ae.home', homeAParam, '--scope', 'project', '--json']);
  assert.notEqual(projErr.status, 0);
  assert.match(projErr.stdout + projErr.stderr, /user-scoped/);

  if (process.platform !== 'win32') {
    const leafTarget = path.join(fakeHome, 'leaf-target');
    fs.mkdirSync(leafTarget, { recursive: true });
    const symlinkLeaf = path.join(fakeHome, 'symlink-leaf');
    fs.symlinkSync(leafTarget, symlinkLeaf, 'dir');
    const leafErr = runCli(['config', 'set', 'ae.home', symlinkLeaf, '--json']);
    assert.notEqual(leafErr.status, 0);
    assert.match(leafErr.stdout + leafErr.stderr, /symlink|real directory/i);
  }

  // Set global ae.home once
  const setA = runCli(['config', 'set', 'ae.home', homeAParam, '--json']);
  assert.equal(setA.status, 0, setA.stdout + setA.stderr);
  const setAOut = JSON.parse(setA.stdout);
  assert.equal(setAOut.written, homeAReal);
  assert.equal(setAOut.value, homeAReal);

  const pointerPath = path.join(fakeHome, '.config', 'ae', 'home.json');
  assert.equal(fs.existsSync(pointerPath), true);
  assert.equal(JSON.parse(fs.readFileSync(pointerPath, 'utf8')).home, homeAReal);

  const gotA = runCli(['config', 'get', 'ae.home', '--json']);
  assert.equal(gotA.status, 0, gotA.stdout + gotA.stderr);
  assert.equal(JSON.parse(gotA.stdout).value, homeAReal);
  assert.equal(JSON.parse(gotA.stdout).source, 'user');

  const showA = runCli(['config', 'show', '--json']);
  assert.equal(showA.status, 0, showA.stdout + showA.stderr);
  assert.equal(JSON.parse(showA.stdout).settings.find((item) => item.key === 'ae.home')?.value, homeAReal);

  // Subsequent CLI commands & host setup use homeAReal automatically without --ae-home or AE_HOME
  const installA = runCli(['install', '--target', 'cli', '--json']);
  assert.equal(installA.status, 0, installA.stdout + installA.stderr);

  const doctorA = runCli(['doctor', '--json']);
  assert.equal(doctorA.status, 0, doctorA.stdout + doctorA.stderr);
  assert.equal(JSON.parse(doctorA.stdout).pass, true);

  const hookJsonA = JSON.parse(fs.readFileSync(path.join(fakeHome, '.copilot', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hookJsonA.hooks.UserPromptSubmit[0].env.AE_HOME, homeAReal);

  const hostSetupA = runCli(['host', 'setup', '--host', 'claude-code', '--json']);
  assert.equal(hostSetupA.status, 0, hostSetupA.stdout + hostSetupA.stderr);
  assert.equal(JSON.parse(hostSetupA.stdout).roots.home, homeAReal);

  const claudeSettingsA = fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8');
  assert.match(claudeSettingsA, new RegExp(homeAReal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const repo = path.join(fakeHome, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });

  const initRes = runCli(['init-repo', '--workspace', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(fs.existsSync(path.join(homeAReal, 'projects')), true);

  const orientRes = runCli(['orient', '--workspace', repo, '--json'], repo);
  assert.equal(orientRes.status, 0, orientRes.stdout + orientRes.stderr);

  // Explicit --ae-home still overrides the global default for a single command
  const overrideHome = path.join(fakeHome, 'override-ae');
  const overrideTrust = runCli(['--ae-home', overrideHome, 'trust', 'status', '--workspace', repo, '--json'], repo);
  assert.equal(overrideTrust.status, 0, overrideTrust.stdout + overrideTrust.stderr);
  assert.equal(JSON.parse(overrideTrust.stdout).binding.home, overrideHome);

  // Changing global ae.home automatically refreshes already-installed hosts (Claude Code + Copilot)
  const homeB = path.join(fakeHome, 'ae-home-b');
  const setB = runCli(['config', 'set', 'ae.home', homeB, '--json']);
  assert.equal(setB.status, 0, setB.stdout + setB.stderr);
  const setBOut = JSON.parse(setB.stdout);
  assert.equal(setBOut.value, homeB);
  assert.ok(setBOut.refreshedHosts.some((item) => item.host === 'claude-code' && item.status === 'ok'), setB.stdout);
  assert.ok(setBOut.refreshedHosts.some((item) => item.host === 'copilot' && item.status === 'ok'), setB.stdout);

  const hookJsonB = JSON.parse(fs.readFileSync(path.join(fakeHome, '.copilot', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hookJsonB.hooks.UserPromptSubmit[0].env.AE_HOME, homeB);

  const claudeSettingsB = fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8');
  assert.match(claudeSettingsB, new RegExp(homeB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const claudeSkillB = fs.readFileSync(path.join(fakeHome, '.claude', 'skills', 'engineer', 'SKILL.md'), 'utf8');
  assert.match(claudeSkillB, new RegExp(homeB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const hostStatusB = runCli(['host', 'status', '--host', 'claude-code', '--json']);
  assert.equal(hostStatusB.status, 0, hostStatusB.stdout + hostStatusB.stderr);
  assert.equal(JSON.parse(hostStatusB.stdout).roots.home, homeB);
  assert.equal(JSON.parse(hostStatusB.stdout).assetState, 'current');

  const doctorB = runCli(['doctor', '--json']);
  assert.equal(doctorB.status, 0, doctorB.stdout + doctorB.stderr);
  assert.equal(JSON.parse(doctorB.stdout).pass, true);

  // Global shim respects the configured global home
  const shim = path.join(fakeHome, '.copilot', 'bin', 'ae');
  const shimTrust = spawnSync(process.execPath, [shim, 'trust', 'status', '--workspace', repo, '--json', '--no-events'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(shimTrust.status, 0, shimTrust.stdout + shimTrust.stderr);
  assert.equal(JSON.parse(shimTrust.stdout).binding.home, homeB);

  // ae config unset ae.home removes the pointer and reverts to ~/.ae + refreshes hosts
  const unsetRes = runCli(['config', 'unset', 'ae.home', '--json']);
  assert.equal(unsetRes.status, 0, unsetRes.stdout + unsetRes.stderr);
  const unsetOut = JSON.parse(unsetRes.stdout);
  assert.equal(unsetOut.verb, 'unset');
  assert.ok(unsetOut.removed.includes('ae.home'));
  assert.equal(fs.existsSync(pointerPath), false);
  assert.equal(unsetOut.value, '');

  const defaultHome = path.join(fakeHome, '.ae');
  const hostStatusDefault = runCli(['host', 'status', '--host', 'claude-code', '--json']);
  assert.equal(hostStatusDefault.status, 0, hostStatusDefault.stdout + hostStatusDefault.stderr);
  assert.equal(JSON.parse(hostStatusDefault.stdout).roots.home, defaultHome);

  const hookJsonDefault = JSON.parse(fs.readFileSync(path.join(fakeHome, '.copilot', 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hookJsonDefault.hooks.UserPromptSubmit[0].env.AE_HOME, defaultHome);
});
