import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { materializeTwoCommitReviewRepo, runReviewSuite } from '../review/run.mjs';
import { runMemorySuite } from '../memory/run.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

test('materializeTwoCommitReviewRepo produces a clean 2-commit repo with zero future history', t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(realTmp, 'ae-rev-mat-'));
  t.after(() => {
    spawnSync('chmod', ['-R', 'u+w', root]);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const cases = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/ae/eval/review/cases.json'), 'utf8'));
  const reviewCase = cases.cases.find(c => c.defects.length > 0);
  const prep = materializeTwoCommitReviewRepo({
    root,
    reviewCase,
    armDef: { id: 'ae-review', attach: 'both' },
  });
  const count = spawnSync('git', ['-C', prep.workspace, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' });
  assert.equal(count.status, 0);
  assert.equal(count.stdout.trim(), '2');
  const diffFiles = spawnSync('git', ['-C', prep.workspace, 'diff', '--name-only', 'HEAD~1..HEAD'], { encoding: 'utf8' });
  assert.equal(diffFiles.status, 0);
  assert.ok(!diffFiles.stdout.includes('AGENTS.md'), 'AGENTS.md must not appear in HEAD~1..HEAD diff');
  assert.ok(!diffFiles.stdout.includes('.mcp.json'), '.mcp.json must not appear in HEAD~1..HEAD diff');
  assert.equal(fs.existsSync(path.join(prep.workspace, 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(prep.workspace, '.mcp.json')), true);
});

test('runReviewSuite supports dry-run and mock execution scored via frozen scoreArm', async t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const outRoot = fs.mkdtempSync(path.join(realTmp, 'ae-rev-suite-'));
  t.after(() => fs.rmSync(outRoot, { recursive: true, force: true }));

  const mockOut = await runReviewSuite({
    out: path.join(outRoot, 'mock'),
    split: 'development',
    arms: 'bare,ae-review',
    driver: 'mock',
    repeats: 1,
    concurrency: 2,
    isolation: 'local',
    dryRun: false,
  });
  assert.equal(mockOut.summary['ae-review'].recall, 1);
  assert.ok(mockOut.summary['ae-review'].recall > mockOut.summary.bare.recall);
  assert.equal(mockOut.summary['ae-review'].cleanFindings, 0);

  const dryOut = await runReviewSuite({
    out: path.join(outRoot, 'dry'),
    split: 'development',
    arms: 'bare,ae-review',
    driver: 'mock',
    repeats: 1,
    concurrency: 1,
    isolation: 'local',
    dryRun: true,
  });
  assert.equal(dryOut.dryRun, true);
  assert.equal(dryOut.rows.length, dryOut.cases * 2);
});

test('runMemorySuite supports sequential mock execution and trap recurrence scoring', async t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const outRoot = fs.mkdtempSync(path.join(realTmp, 'ae-mem-suite-'));
  t.after(() => fs.rmSync(outRoot, { recursive: true, force: true }));

  const mockOut = await runMemorySuite({
    out: path.join(outRoot, 'mock'),
    split: 'development',
    arms: 'bare,ae-seed,ae-recall',
    driver: 'mock',
    repeats: 1,
    concurrency: 2,
    isolation: 'local',
    dryRun: false,
  });
  assert.equal(mockOut.summary.bare.trapRecurrenceRate, 1);
  assert.equal(mockOut.summary['ae-seed'].trapRecurrenceRate, 0);
  assert.equal(mockOut.summary['ae-recall'].trapRecurrenceRate, 0);
  assert.equal(mockOut.summary['ae-seed'].overallPassRate, 1);

  const dryOut = await runMemorySuite({
    out: path.join(outRoot, 'dry'),
    split: 'development',
    arms: 'bare,ae-seed,ae-recall',
    driver: 'mock',
    repeats: 1,
    concurrency: 1,
    isolation: 'local',
    dryRun: true,
  });
  assert.equal(dryOut.dryRun, true);
  assert.equal(dryOut.rows.length, 24);
});
