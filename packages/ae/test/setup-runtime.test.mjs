import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { resolveHarnessBin } from '../lib/resolve-harness-bin.mjs';
import { projectStoreDir } from '../lib/project-layout.mjs';
import { runHarness } from './helpers/index.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, COPILOT_HOME: path.join(root, 'copilot') };
  for (const key of Object.keys(env)) if (/^(?:AE_BIN|HARNESS_BIN|PATH)$/i.test(key)) delete env[key];
  env.PATH = '';
  return { root, env };
}

test('runtime discovery reports an unavailable explicit selection instead of a different installation', t => {
  const f = fixture(t), oldAE = process.env.AE_BIN, oldLegacy = process.env.HARNESS_BIN;
  const fallback = path.join(f.env.COPILOT_HOME, 'bin', 'ae');
  fs.mkdirSync(path.dirname(fallback), { recursive: true });
  fs.writeFileSync(fallback, 'console.log("WRONG INSTALLATION");\n');
  process.env.AE_BIN = path.join(f.root, 'missing.mjs');
  delete process.env.HARNESS_BIN;
  try {
    const selected = resolveHarnessBin({ workspace: f.root, copilotHome: f.env.COPILOT_HOME });
    assert.equal(selected.bin, null);
    assert.match(selected.error, /selected.*runtime/i);
  } finally {
    if (oldAE === undefined) delete process.env.AE_BIN; else process.env.AE_BIN = oldAE;
    if (oldLegacy === undefined) delete process.env.HARNESS_BIN; else process.env.HARNESS_BIN = oldLegacy;
  }
});

function gitWorkspaceFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-init-onboarding-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product');
  const copilotHome = path.join(root, 'copilot');
  const aeHome = path.join(root, 'ae');
  fs.mkdirSync(workspace, { recursive: true });
  const git = args => {
    const res = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(workspace, 'index.js'), 'export const x = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  return { root, workspace, copilotHome, aeHome };
}

test('init-repo creates no runner shim, surfaces trust approve, and does not nag ae prepare', t => {
  const f = gitWorkspaceFixture(t);
  const human = runHarness(['init-repo', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--ae-home', f.aeHome]);
  assert.equal(human.status, 0, human.stderr + human.stdout);
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness', 'run.mjs')), false);
  assert.match(human.stdout, /ae trust approve/);
  assert.doesNotMatch(human.stdout, /ae prepare/);

  const json = runHarness(['init-repo', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--json']);
  assert.equal(json.status, 0, json.stderr + json.stdout);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.trust?.state, 'untrusted');
  assert.equal(parsed.trust?.trusted, false);
});

test('init-repo --trust approves project trust in one step', t => {
  const f = gitWorkspaceFixture(t);
  const res = runHarness(['init-repo', '--trust', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.trust?.trusted, true);
  assert.equal(parsed.trust?.state, 'trusted');
  assert.equal(fs.existsSync(path.join(projectStoreDir(f.workspace, { home: f.aeHome }), 'authority', 'checks.yaml')), true);
});

test('init-repo --shared creates .ae-project config and never legacy shared dir', t => {
  const f = gitWorkspaceFixture(t);
  const res = runHarness(['init-repo', '--shared', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--json']);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  for (const name of ['checks.yaml', 'policy.yaml', 'routing.yaml']) {
    assert.equal(fs.existsSync(path.join(f.workspace, '.ae-project', name)), true, name);
  }
  assert.equal(fs.existsSync(path.join(f.workspace, '.github')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness', 'run.mjs')), false);
});
