/**
 * Adaptive Engineering growth report + product boundary labels.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { buildGrowthReport, GROWTH_REPORT_SCHEMA } from '../lib/growth-report.mjs';
import { eventPath } from '../lib/events.mjs';
import { tempDir, binPath, packageRoot } from './helpers/index.mjs';

test('growth report schema is stable and honest about missing data (AC6–AC8)', () => {
  const ws = tempDir('growth-empty-');
  fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
  const report = buildGrowthReport({
    workspace: ws,
    events: [],
    now: () => '2026-08-11T12:00:00.000Z',
  });
  assert.equal(report.schema, GROWTH_REPORT_SCHEMA);
  assert.equal(report.compound.status, 'not-attempted');
  assert.equal(report.metrics.verifyPassCompoundRate, null, 'no fake rates without verify-pass data');
  assert.equal(report.metrics.recallCiteRate, null);
  assert.ok(report.metrics.secondary?.note);
  assert.equal(report.generatedAt, '2026-08-11T12:00:00.000Z');
});

test('growth report links orient recall, verify cite, and compound skip reason', () => {
  const ws = tempDir('growth-events-');
  const events = [
    { type: 'orient', result: 'pass', learnings: ['L-alpha', 'L-beta'], ts: '2026-08-11T10:00:00.000Z' },
    {
      type: 'verify',
      result: 'pass',
      outcome: 'passed',
      plan: 'docs/plans/x.md',
      learnings: ['L-alpha'],
      ts: '2026-08-11T10:05:00.000Z',
    },
    {
      type: 'compound',
      result: 'fail',
      compoundStatus: 'skipped',
      blockedReason: 'Verification evidence is stale',
      plan: 'docs/plans/x.md',
      ts: '2026-08-11T10:06:00.000Z',
    },
  ];
  const report = buildGrowthReport({ workspace: ws, events });
  assert.deepEqual(report.learningsRecalled.map((x) => x.id).sort(), ['L-alpha', 'L-beta']);
  assert.deepEqual(report.learningsCited.map((x) => x.id), ['L-alpha']);
  assert.equal(report.compound.status, 'skipped');
  assert.match(report.compound.reason, /stale/i);
  assert.equal(report.metrics.recallCiteRate, 0.5);
  assert.equal(report.metrics.verifyPassCompoundRate, 0);
});

test('growth report redacts secret-shaped strings in skip reasons (AC16)', () => {
  const ws = tempDir('growth-secret-');
  const events = [
    {
      type: 'compound',
      result: 'fail',
      blockedReason: 'secret-shaped content blocked capture: sk-abcdefghijklmnopqrstuvwxyz012345',
      compoundStatus: 'skipped',
    },
  ];
  const report = buildGrowthReport({ workspace: ws, events });
  assert.equal(report.compound.status, 'skipped');
  assert.doesNotMatch(JSON.stringify(report), /sk-abcdefghijklmnopqrstuvwxyz012345/);
});

test('CLI report --growth returns JSON schema (AC6)', () => {
  const ws = tempDir('growth-cli-');
  const eventsFile = eventPath(ws);
  fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
  fs.writeFileSync(
    eventsFile,
    `${JSON.stringify({ type: 'orient', result: 'pass', learnings: ['L-1'] })}\n`,
  );
  const r = spawnSync(
    process.execPath,
    [binPath, 'report', '--growth', '--json', '--workspace', ws, '--no-events'],
    { cwd: packageRoot, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.schema, GROWTH_REPORT_SCHEMA);
  assert.equal(payload.learningsRecalled[0].id, 'L-1');
});

test('buildGrowthReport reads events and store config from ae home, not copilotHome', () => {
  const ws = tempDir('growth-sep-ws-');
  const aeHome = tempDir('growth-sep-ae-');
  const copilotHome = tempDir('growth-sep-copilot-');
  const aeEvents = eventPath(ws, { home: aeHome });
  fs.mkdirSync(path.dirname(aeEvents), { recursive: true });
  fs.writeFileSync(aeEvents, `${JSON.stringify({ type: 'orient', result: 'pass', learnings: ['L-ae-home'] })}\n`);
  const wrongEvents = eventPath(ws, { home: copilotHome });
  fs.mkdirSync(path.dirname(wrongEvents), { recursive: true });
  fs.writeFileSync(wrongEvents, `${JSON.stringify({ type: 'orient', result: 'pass', learnings: ['L-wrong-copilot'] })}\n`);

  const prevAe = process.env.AE_HOME;
  const prevHarness = process.env.HARNESS_HOME;
  process.env.AE_HOME = aeHome;
  process.env.HARNESS_HOME = aeHome;
  try {
    const report = buildGrowthReport({ workspace: ws, copilotHome });
    assert.deepEqual(report.learningsRecalled.map((x) => x.id), ['L-ae-home']);
  } finally {
    if (prevAe === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prevAe;
    if (prevHarness === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prevHarness;
  }
});
