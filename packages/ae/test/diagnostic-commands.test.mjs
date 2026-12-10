import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { tempDir } from './helpers/temp.mjs';
import { harnessControlCommand } from '../corpus/hooks/lib/tool-payload.mjs';

const bin = path.resolve(import.meta.dirname, '../bin/ae.mjs');
function fixture(t) {
  const root = tempDir('diagnostic-cli-'), workspace = path.join(root, 'workspace'), home = path.join(root, 'selected-home');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(workspace); fs.writeFileSync(path.join(workspace, 'README.md'), 'Keep product bytes.\n');
  const env = { ...process.env }; delete env.HARNESS_NO_EVENTS;
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, '--workspace', workspace, '--harness-home', home, '--json'], { cwd: workspace, env, encoding: 'utf8', timeout: 10_000 });
  return { root, workspace, home, cli };
}

test('inventory show and dry-run do not create product journals or a selected home', t => {
  const f = fixture(t);
  for (const args of [['inventory', 'show'], ['inventory', 'refresh', '--editor', 'vscode', '--dry-run']]) {
    const result = f.cli(...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(fs.existsSync(f.home), false);
    assert.deepEqual(fs.readdirSync(f.workspace), ['README.md']);
  }
});

test('diagnostic hooks admit only exact supported inventory controls', () => {
  const valid = [
    ['inventory', 'show'],
    ['inventory', 'refresh', '--editor', 'vscode'],
    ['inventory', 'refresh', '--editor', 'jetbrains', '--config-root', '/tmp/config'],
  ];
  for (const argv of valid) {
    assert.equal(harnessControlCommand(['harness', ...argv], '/tmp/workspace'), argv[0], argv.join(' '));
  }
  const invalid = [
    ['inventory', 'refresh'], ['inventory', 'refresh', '--editor', 'unknown'],
    ['inventory', 'show', '--editor', 'vscode'], ['inventory', 'show', '--unrecognized'],
    ['inventory', 'refresh', '--editor', 'vscode', '--editor', 'cursor'],
    ['sh', '-c', 'ae inventory show'],
  ];
  for (const argv of invalid) {
    assert.equal(harnessControlCommand(['harness', ...argv], '/tmp/workspace'), null, argv.join(' '));
  }
});
