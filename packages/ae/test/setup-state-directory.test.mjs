import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { binPath } from './helpers/index.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-setup-state-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const user = path.join(root, 'user'), workspace = path.join(root, 'product');
  const state = path.join(root, 'AE state'), corpus = path.join(root, 'copilot');
  const host = path.join(root, 'claude');
  fs.mkdirSync(user);
  fs.mkdirSync(workspace);
  const env = { ...process.env, HOME: user, USERPROFILE: user };
  for (const name of ['AE_HOME', 'HARNESS_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'AE_SKILLS_HOME']) delete env[name];
  const execute = (args, extraEnv, cwd = workspace) => spawnSync(process.execPath, args, {
    cwd, env: { ...env, ...extraEnv }, encoding: 'utf8',
  });
  const run = (args, extraEnv, binary = binPath) => execute([binary, ...args, '--workspace', workspace, '--no-events', '--json'], extraEnv);
  const setup = args => run(['host', 'setup', '--host', 'claude-code', '--config-home', host, '--state-directory', state, ...args]);
  const json = result => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, user, workspace, state, corpus, host, execute, run, setup, json };
}

test('native setup persists the selected directory for another CLI process and binds its host integration', t => {
  const f = fixture(t);
  const planned = f.json(f.setup(['--dry-run']));
  assert.equal(planned.roots.home, f.state);
  assert.deepEqual(fs.readdirSync(f.user), []);
  assert.equal(fs.existsSync(f.state), false);
  const result = f.json(f.setup([]));
  assert.equal(result.roots.home, f.state);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.host, '.ae-host.json'), 'utf8')).home, f.state);
  assert.ok(fs.readFileSync(path.join(f.host, 'settings.json'), 'utf8').includes(JSON.stringify(f.state).slice(1, -1)));

  const status = (args = [], env) => f.json(f.run(['trust', 'status', '--copilot-home', f.corpus, ...args], env));
  assert.equal(status().binding.home, f.state);
  assert.equal(status().binding.store, path.join(f.state, 'trust.yaml'));

  const explicit = path.join(f.root, 'some other profile');
  assert.equal(status([], { AE_HOME: explicit }).binding.home, explicit);
  assert.equal(status(['--ae-home', explicit]).binding.home, explicit);
  assert.equal(status().binding.home, f.state);
});

test('legacy setup keeps old state and resolves new CLI, plan, episode and copied-hook state consistently', t => {
  const f = fixture(t);
  const prior = path.join(f.user, '.ae');
  const legacy = (args, binary) => f.json(f.run([...args, '--copilot-home', f.corpus], undefined, binary));
  legacy(['install', '--target', 'cli', '--state-directory', prior]);
  legacy(['init-repo', '--shared']);
  legacy(['trust', 'approve']);
  assert.equal(legacy(['trust', 'status']).state, 'trusted');
  const legacyTrust = path.join(f.corpus, 'harness', 'trust.yaml');
  fs.mkdirSync(path.dirname(legacyTrust), { recursive: true });
  fs.copyFileSync(path.join(prior, 'trust.yaml'), legacyTrust);

  const upgrade = legacy(['upgrade', '--target', 'cli', '--state-directory', f.state]);
  assert.equal(upgrade.stateDirectory.path, f.state);
  const status = legacy(['trust', 'status']);
  assert.equal(status.binding.home, f.state);
  assert.equal(status.state, 'untrusted');
  assert.equal(legacy(['trust', 'status', '--ae-home', prior]).state, 'trusted');
  assert.equal(fs.readFileSync(path.join(f.state, 'trust.yaml'), 'utf8'), 'version: 1\nprojects: {}\n');

  const copiedHook = pathToFileURL(path.join(f.corpus, 'hooks', 'lib', 'runtime-identity.mjs')).href;
  const hook = f.execute(['--input-type=module', '--eval', `import { runtimeHome } from ${JSON.stringify(copiedHook)}; console.log(runtimeHome());`]);
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout.trim(), f.state);
  const installed = path.join(f.corpus, '.ae-bin', 'bin', 'ae.mjs');
  assert.equal(legacy(['trust', 'status'], installed).binding.home, f.state);
  assert.equal(legacy(['trust', 'status', '--ae-home', prior], installed).binding.home, prior);

  const initialized = legacy(['init-repo']);
  fs.writeFileSync(initialized.checkReadiness.source, 'version: 1\nchecks:\n  decimals:\n    command: [node, --version]\n');
  const plan = legacy(['plan-new', '--type', 'fix', '--slug', 'use-decimals', '--intent', 'Fix rounding']);
  assert.ok(plan.path.startsWith(path.join(f.state, 'projects') + path.sep), JSON.stringify(plan));
  const remember = legacy(['remember', 'Use decimal arithmetic for monetary values.', '--trigger', 'Editing totals']);
  const project = path.dirname(path.dirname(plan.path));
  assert.ok(fs.existsSync(path.join(project, remember.episodePath)), JSON.stringify(remember));
  assert.ok(fs.existsSync(path.join(f.state, 'knowledge')));
});

test('an installed launcher can switch the saved state and follows later selections ahead of its fallback', t => {
  const f = fixture(t);
  const prior = path.join(f.root, 'previous state');
  const run = (args, env, binary) => f.run([...args, '--copilot-home', f.corpus], env, binary);
  f.json(run(['install', '--target', 'cli', '--ae-home', prior]));
  const launcher = path.join(f.corpus, 'bin', 'ae');
  const previousLauncher = path.join(f.corpus, 'bin', 'previous-ae.mjs');
  fs.copyFileSync(launcher, previousLauncher);
  assert.equal(f.json(run(['trust', 'status'], undefined, launcher)).binding.home, prior);

  const conflict = run(['upgrade', '--target', 'cli', '--state-directory', f.state, '--ae-home', prior], undefined, launcher);
  assert.equal(conflict.status, 2, conflict.stdout + conflict.stderr);
  assert.equal(fs.existsSync(path.join(f.user, '.ae-state.json')), false);

  // An older installed launcher may inject its bound root as AE_HOME.
  const upgraded = f.json(run(['upgrade', '--target', 'cli', '--state-directory', f.state], { AE_HOME: prior }, launcher));
  assert.equal(upgraded.stateDirectory.path, f.state);
  assert.equal(f.json(run(['trust', 'status'], undefined, previousLauncher)).binding.home, f.state);
  assert.equal(f.json(run(['trust', 'status'], { AE_HOME: prior }, launcher)).binding.home, prior);
});

test('state selection failures preserve the last binding and refuse an in-project directory', t => {
  const f = fixture(t);
  const collision = path.join(f.host, 'agents', 'engineer.md');
  fs.mkdirSync(path.dirname(collision), { recursive: true });
  fs.writeFileSync(collision, 'User-owned agent\n');
  assert.equal(f.setup([]).status, 1);
  assert.deepEqual(fs.readdirSync(f.user), []);
  fs.unlinkSync(collision);
  f.json(f.setup([]));
  const refused = f.run(['host', 'setup', '--host', 'claude-code', '--config-home', f.host, '--state-directory', path.join(f.workspace, 'private')]);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /outside the product checkout/);
  assert.equal(fs.existsSync(path.join(f.workspace, 'private')), false);
  assert.equal(f.json(f.run(['trust', 'status'])).binding.home, f.state);
});

test('a user can set up global state from their home without selecting a workspace', t => {
  const f = fixture(t);
  const state = path.join(f.user, 'engineering', 'state');
  const result = f.json(f.execute([binPath, 'host', 'setup', '--host', 'terminal', '--state-directory', state, '--json'], undefined, f.user));
  assert.equal(result.roots.home, state);
  assert.equal(f.json(f.run(['trust', 'status'])).binding.home, state);
});
