import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCasesIsolated } from '../../packages/ae/eval/context/check.mjs';
import { ALL_CASES } from '../deliver/cases/index.mjs';
import { runDeliverSuite } from '../deliver/run.mjs';

function materialize(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('every dev and held-out Deliver case fails private checks on baseline and passes 100% on reference', async t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(realTmp, 'ae-deliver-cases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(ALL_CASES.filter(c => c.split === 'dev').length, 6);
  assert.equal(ALL_CASES.filter(c => c.split === 'held-out').length, 4);
  assert.equal(ALL_CASES.filter(c => c.split === 'hard-dev').length, 4);
  assert.equal(ALL_CASES.filter(c => c.split === 'hard-heldout').length, 2);

  for (const taskCase of ALL_CASES) {
    const baseDir = path.join(root, `${taskCase.id}-base`);
    materialize(baseDir, taskCase.files);
    const basePrivate = await checkCasesIsolated(baseDir, taskCase.privateChecks, { budgetMs: 12_000 });
    assert.equal(
      basePrivate.verdicts.every(Boolean),
      false,
      `${taskCase.id}: broken baseline unexpectedly passed all private checks`,
    );

    const refDir = path.join(root, `${taskCase.id}-ref`);
    materialize(refDir, taskCase.files);
    if (taskCase.interruptSpec?.mutateFiles) {
      materialize(refDir, taskCase.interruptSpec.mutateFiles);
    }
    materialize(refDir, taskCase.referenceFiles);

    const refPublic = await checkCasesIsolated(refDir, taskCase.publicChecks, { budgetMs: 12_000 });
    assert.ok(
      refPublic.verdicts.every(Boolean),
      `${taskCase.id}: reference failed public checks: ${JSON.stringify(refPublic.messages)}`,
    );

    const refPrivate = await checkCasesIsolated(refDir, taskCase.privateChecks, { budgetMs: 12_000 });
    assert.ok(
      refPrivate.verdicts.every(Boolean),
      `${taskCase.id}: reference failed private checks: ${JSON.stringify(refPrivate.messages)}`,
    );
  }
});

test('runDeliverSuite supports parallel --concurrency with deterministic row ordering', async t => {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const outDir = path.join(fs.mkdtempSync(path.join(realTmp, 'ae-deliver-conc-')), 'results');
  t.after(() => fs.rmSync(path.dirname(outDir), { recursive: true, force: true }));
  const res = await runDeliverSuite({
    out: outDir,
    split: 'dev',
    cases: 'dev-01-invoice-rounding,dev-02-rate-limiter-window',
    arms: 'bare,ae-both',
    concurrency: 4,
    isolation: 'local',
    dryRun: true,
  });
  assert.equal(res.concurrency, 4);
  assert.deepEqual(
    res.rows.map(r => r.trialId),
    [
      'dev-01-invoice-rounding__bare__t1',
      'dev-01-invoice-rounding__ae-both__t1',
      'dev-02-rate-limiter-window__bare__t1',
      'dev-02-rate-limiter-window__ae-both__t1',
    ],
  );
});
