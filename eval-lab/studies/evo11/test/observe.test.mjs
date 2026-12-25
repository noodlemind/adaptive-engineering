import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { capturePatch, beginsReview } from '../observe.mjs';

test('observe only actual review preparation requests', () => {
  const payload = name => ({ name: 'mcp', message: { method: 'tools/call', params: { name } } });
  assert.equal(beginsReview(payload('ae_review_prepare')), true);
  assert.equal(beginsReview(payload('ae_review_assemble')), false);
  assert.equal(beginsReview({ name: 'bash', args: { command: 'ae review --json' } }), true);
  for (const command of ['cat README', 'echo ae review', 'ae review assemble', 'ae review; echo done']) {
    assert.equal(beginsReview({ name: 'bash', args: { command } }), false);
  }
});

test('patch snapshots include new files, staged and unstaged changes and deletions without touching the solver index', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-patch-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const exec = (cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
  const git = (...args) => exec('git', args);
  git('init', '-q');
  const write = (name, text) => fs.writeFileSync(path.join(cwd, name), text);
  write('old', 'a');
  write('keep', 'a');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  write('keep', 'b');
  git('add', 'keep');
  fs.rmSync(path.join(cwd, 'old'));
  write('new file', Buffer.from([0, 1, 2, 3]));
  const before = git('status', '--porcelain');
  const index = fs.readFileSync(path.join(cwd, '.git/index'));
  const vm = { runCommand: async ({ cmd, args }) => ({ exitCode: 0, stdout: exec(cmd, args) }) };
  const patch = await capturePatch(vm, base);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);
  assert.equal(git('status', '--porcelain'), before);
  git('add', '-N', '--', '.');
  assert.equal(patch.toString(), git('diff', '--no-ext-diff', '--binary', base, '--'));
  assert.match(patch.toString(), /GIT binary patch/);
});
