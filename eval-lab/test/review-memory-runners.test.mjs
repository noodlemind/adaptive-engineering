import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { materializeTwoCommitReviewRepo, runReviewSuite } from '../review/run.mjs';
import { workspaceStorageId } from '../../packages/ae/lib/knowledge/store.mjs';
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

test('memory trials use the same product prompt and preserve only recall evidence across tasks', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-memory-driver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { series } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/ae/eval/memory/cases.json'), 'utf8'));
  const sample = series.find(s => s.split === 'development');
  const observations = [];
  const run = await runMemorySuite({
    out: path.join(root, 'trials'), series: sample.id, split: sample.split,
    arms: 'bare,ae-fresh,ae-recall', driver: 'pi', isolation: 'local', repeats: 1, concurrency: 1,
  }, async ({ workspace, aeStateDir, outDir, prompt }) => {
    assert.ok(fs.existsSync(path.join(workspace, '.eval-public-check.mjs')));
    const transcriptPath = path.join(outDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '{"type":"agent_end"}\n');
    const project = workspaceStorageId(workspace, { home: aeStateDir });
    const paths = [`knowledge/${project}/fact`, `projects/${project}/docs/solutions/lesson.md`,
      'checkouts/sample/session.json', `projects/${project}/plans/open.md`, 'trust-index/marker', 'knowledge/other/foreign'];
    const present = paths.filter(rel => fs.existsSync(path.join(aeStateDir, rel))).map(rel => path.basename(rel));
    observations.push({ prompt, present, attached: fs.existsSync(path.join(workspace, 'AGENTS.md')) });
    for (const rel of paths) {
      const file = path.join(aeStateDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'marker');
    }
    return { status: 'ok', transcriptPath, aeCalls: [] };
  });
  assert.equal(observations.length, sample.tasks.length * 3);
  for (const [i, row] of run.rows.entries()) {
    const task = sample.tasks.find(item => item.id === row.taskId);
    const carried = row.arm === 'ae-recall' && task !== sample.tasks[0];
    assert.deepEqual(observations[i], {
      prompt: task.prompt, attached: row.arm !== 'bare',
      present: carried ? ['fact', 'lesson.md'] : [],
    });
    const dir = path.join(run.out, 'trials', row.trialId);
    assert.equal(fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8'), task.prompt);
    assert.equal(fs.readFileSync(path.join(dir, 'transcript.jsonl'), 'utf8'), '{"type":"agent_end"}\n');
  }
});
