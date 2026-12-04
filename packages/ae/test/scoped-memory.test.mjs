import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { tempDir } from './helpers/temp.mjs';
import { trackWorkspaceSolutions } from './helpers/workspace.mjs';
import { git } from './helpers/store.mjs';

const bin = fileURLToPath(new URL('../bin/ae.mjs', import.meta.url));
const trigger = 'review summary';
const claim = 'Use concise review summaries with prioritised findings.';

function setup(t) {
  const root = tempDir('ae-scoped-memory-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'state');
  const copilotHome = path.join(root, 'copilot');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const cli = (workspace, ...args) => spawnSync(process.execPath, [
    bin, ...args, '--workspace', workspace, '--ae-home', home, '--copilot-home', copilotHome, '--json',
  ], { encoding: 'utf8', cwd: workspace });
  const run = (workspace, ...args) => {
    const result = cli(workspace, ...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  return { root, a, b, home, copilotHome, cli, run };
}

test('personal memory is owner-local across workspaces and explicit in retrieval', (t) => {
  const { a, b, home, copilotHome, run } = setup(t);
  const written = run(a, 'remember', '--scope', 'personal', claim, '--trigger', trigger);
  assert.equal(written.scope, 'personal');
  assert.equal(written.learningId, 'general/review-summary');
  const { recall } = run(b, 'recall', '--scope=personal', trigger);
  assert.equal(recall.length, 1);
  assert.equal(recall[0].summary, claim);
  assert.equal(recall[0].scope, 'personal');
  assert.equal(recall[0].authority, 'advisory');
  assert.equal(recall[0].docid, written.learningId);
  assert.equal(path.isAbsolute(recall[0].path), true);
  assert.equal(path.relative(home, recall[0].path).startsWith('..'), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(recall[0].path).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(a, '.harness')), false);
  assert.equal(fs.existsSync(path.join(b, '.harness')), false);
  assert.equal(fs.existsSync(copilotHome), false);
  assert.equal(run(b, 'recall', trigger).recall.length, 0);
  assert.equal(run(b, 'recall', trigger, '--scope', 'workspace').recall.length, 0);
  assert.equal(JSON.stringify(run(b, 'orient', '--query', trigger, '--dry-run')).includes(claim), false);
});

test('workspace teaching is visible in linked worktrees and excluded across repositories', (t) => {
  const { root, a, b, run } = setup(t);
  trackWorkspaceSolutions(a);
  const worktree = path.join(root, 'review-tree');
  const created = git(a, ['worktree', 'add', '-b', 'review', worktree, 'HEAD']);
  assert.equal(created.status, 0, created.stderr);
  const written = run(worktree, 'remember', claim, '--trigger', trigger, '--scope', 'workspace');
  assert.equal(written.scope, 'workspace');
  const result = run(a, 'recall', trigger, '--scope', 'workspace').recall;
  assert.equal(result.length, 1);
  assert.equal(result[0].docid, written.learningId);
  assert.equal(result[0].scope, 'workspace');
  assert.equal(result[0].summary, claim);
  assert.match(JSON.stringify(run(a, 'orient', '--query', trigger, '--dry-run').learnings), /prioritised findings/);
  assert.equal(run(b, 'recall', trigger, '--scope', 'workspace').recall.length, 0);
  assert.equal(run(a, 'recall', trigger, '--scope', 'personal').recall.length, 0);
  const dryRun = run(a, 'learning', 'retire', written.learningId, '--scope', 'workspace', '--reason', 'superseded policy', '--dry-run');
  assert.equal(dryRun.dryRun, true);
  assert.equal(run(a, 'recall', trigger, '--scope', 'workspace').recall.length, 1);
  run(a, 'learning', 'retire', written.learningId, '--scope', 'workspace', '--reason', 'superseded policy');
  assert.equal(run(a, 'recall', trigger, '--scope', 'workspace').recall.length, 0);
  assert.equal(run(a, 'recall', trigger).recall.length, 0);
  assert.doesNotMatch(JSON.stringify(run(a, 'orient', '--query', trigger, '--dry-run')), /prioritised findings/);
});

test('shared workspace recall ignores branch-local alternatives with the same identity', (t) => {
  const { root, a, run } = setup(t);
  trackWorkspaceSolutions(a);
  const worktree = path.join(root, 'review-tree');
  const created = git(a, ['worktree', 'add', '-b', 'review', worktree, 'HEAD']);
  assert.equal(created.status, 0, created.stderr);
  run(worktree, 'remember', 'Keep review summaries verbose on this branch.', '--trigger', trigger);
  assert.equal(run(worktree, 'recall', trigger, '--scope', 'workspace').recall.length, 0);
  run(a, 'remember', claim, '--trigger', trigger, '--scope', 'workspace');
  const updated = 'Summarize review findings with supporting line numbers.';
  run(worktree, 'remember', updated, '--trigger', trigger, '--scope', 'workspace');
  for (const checkout of [a, worktree]) {
    assert.deepEqual(run(checkout, 'recall', trigger, '--scope', 'workspace').recall.map(row => row.summary), [updated]);
  }
});

test('personal re-teaching replaces the active claim and retirement removes it from the store', (t) => {
  const { a, b, run } = setup(t);
  const first = run(a, 'remember', claim, '--trigger', trigger, '--scope', 'personal');
  const replacement = 'Start review summaries with the largest residual risk.';
  const next = run(b, 'remember', replacement, '--trigger', trigger, '--scope', 'personal');
  assert.equal(first.learningId, next.learningId);
  const { recall } = run(a, 'recall', trigger, '--scope', 'personal');
  assert.deepEqual(recall.map(r => r.summary), [replacement]);
  assert.doesNotMatch(fs.readFileSync(recall[0].path, 'utf8'), /prioritised findings/);
  run(a, 'learning', 'retire', first.learningId, '--scope', 'personal', '--dry-run');
  assert.equal(fs.existsSync(recall[0].path), true);
  run(a, 'learning', '--scope', 'personal', 'retire', first.learningId);
  assert.equal(fs.existsSync(recall[0].path), false);
  assert.equal(run(b, 'recall', trigger, '--scope', 'personal').recall.length, 0);
});

test('personal memory refuses credentials and unsafe paths and dry runs write nothing', (t) => {
  const { root, a, home, cli, run } = setup(t);
  const result = run(a, 'remember', claim, '--trigger', trigger, '--scope', 'personal', '--dry-run');
  assert.equal(result.dryRun, true);
  assert.equal(fs.existsSync(home), false);
  const secret = 'AKIAIOSFODNN7EXAMPLE';
  for (const [text, when] of [[secret, trigger], [claim, secret]]) {
    const refused = cli(a, 'remember', text, '--trigger', when, '--scope', 'personal');
    assert.equal(refused.status, 1, refused.stderr + refused.stdout);
    assert.doesNotMatch(refused.stdout + refused.stderr, new RegExp(secret));
  }
  assert.equal(fs.existsSync(home), false);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, 'memory', 'personal'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cli(a, 'remember', claim, '--trigger', trigger, '--scope', 'personal').status, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(cli(a, 'recall', trigger, '--scope', 'anywhere').status, 2);
});

test('personal memory remains available when workspace learning is disabled', (t) => {
  const { a, run, cli } = setup(t);
  run(a, 'remember', claim, '--trigger', trigger, '--scope', 'workspace');
  run(a, 'knowledge', 'off');
  assert.equal(cli(a, 'remember', claim, '--trigger', trigger, '--scope', 'workspace').status, 2);
  assert.equal(run(a, 'recall', trigger, '--scope', 'workspace').recall.length, 0);
  run(a, 'remember', claim, '--trigger', trigger, '--scope', 'personal');
  assert.equal(run(a, 'recall', trigger, '--scope', 'personal').recall[0].summary, claim);
});

test('personal teaching works outside a repo but cannot use a state home inside a checkout', (t) => {
  const { root, a, run } = setup(t);
  const outsideRepo = run(root, 'remember', claim, '--trigger', trigger, '--scope', 'personal');
  assert.equal(outsideRepo.scope, 'personal');
  trackWorkspaceSolutions(a);
  const badHome = path.join(a, 'ae-state');
  const result = spawnSync(process.execPath, [
    bin, 'remember', claim, '--trigger', trigger, '--scope', 'personal', '--ae-home', badHome, '--json',
  ], { cwd: a, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.equal(fs.existsSync(badHome), false);
});

test('the enforce hook admits only standalone installed-runtime personal teaching and retirement', (t) => {
  const { a, home, copilotHome } = setup(t);
  const hook = fileURLToPath(new URL('../corpus/hooks/require-plan-gate.mjs', import.meta.url));
  const control = `"${process.execPath}" "${bin}"`;
  const invoke = command => spawnSync(process.execPath, [hook], {
    cwd: a,
    input: JSON.stringify({ cwd: a, hook_event_name: 'PreToolUse', tool_name: 'run_in_terminal', tool_input: { command } }),
    encoding: 'utf8',
    env: {
      ...process.env, AE_HOME: home, HARNESS_HOME: home, COPILOT_HOME: copilotHome, AE_BIN: bin, HARNESS_BIN: bin,
      AE_ENFORCEMENT: 'enforce', HARNESS_ENFORCEMENT: 'enforce',
    },
  });
  const teach = 'remember "Lead with evidence." --trigger "review summary" --scope personal';
  for (const command of [`${control} ${teach}`, `${control} learning retire general/review-summary --scope personal`]) {
    const result = invoke(command);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).continue, true);
  }
  for (const command of [
    `ae ${teach}`, `${control} ${teach.replace('personal', 'workspace')}`,
    `${control} ${teach} --ae-home "${a}"`, `${control} ${teach} && touch file`,
  ]) {
    const result = invoke(command);
    assert.match(result.stdout + result.stderr, /missing-implement-gate/);
  }
});
