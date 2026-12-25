import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBalancedLabSplits } from '../benchmarks/harvey-lab/fetch.mjs';
import { parseJudgeResponse, runIndependentJudge, scoreLabVerdicts } from '../benchmarks/harvey-lab/judge.mjs';

test('buildBalancedLabSplits produces disjoint balanced dev and held-out splits', () => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    taskId: `area${i % 3}__task-${i}`,
    relDir: `area${i % 3}/task-${i}`,
    practiceArea: `area${i % 3}`,
    workType: 'analyze',
    criteriaCount: 5,
    deliverables: ['memo.docx'],
  }));
  const s = buildBalancedLabSplits(tasks, { perSplit: 6 });
  assert.equal(s.dev.length, 6);
  assert.equal(s['held-out'].length, 6);
  const devIds = new Set(s.dev.map(t => t.taskId));
  for (const h of s['held-out']) assert.equal(devIds.has(h.taskId), false);
});

test('scoreLabVerdicts enforces LAB-AA v1.1 hallucination gate zeroing all-pass', () => {
  const criteria = [{ id: 'C-001' }, { id: 'C-002' }];
  const clean = scoreLabVerdicts({
    criteria,
    verdicts: [{ id: 'C-001', verdict: 'pass' }, { id: 'C-002', verdict: 'pass' }],
    hallucinations: [],
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start', exitCode: 0 },
      { command: 'ae review assemble --compact', exitCode: 0 },
      { command: 'ae verify --compact', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(clean.rawAllPass, true);
  assert.equal(clean.grounding.passed, true);
  assert.equal(clean.gatedAllPass, true);

  const hallucinated = scoreLabVerdicts({
    criteria,
    verdicts: [{ id: 'C-001', verdict: 'pass' }, { id: 'C-002', verdict: 'pass' }],
    hallucinations: [{ claim: 'wrong amount', source: 'contract', severity: 'material' }],
    aeCalls: clean.governance.aeCallCount ? [] : [],
    armDef: { id: 'bare', attach: null },
  });
  assert.equal(hallucinated.rawAllPass, true);
  assert.equal(hallucinated.grounding.passed, false);
  assert.equal(hallucinated.gatedAllPass, false);

  const parsed = parseJudgeResponse('```json\n{"verdicts":[{"id":"C-001","verdict":"pass"}],"hallucinations":[]}\n```', criteria);
  assert.equal(parsed.parseOk, true);

  const bareParsed = parseJudgeResponse('Here is the result:\n{"verdicts":[{"id":"C-001","verdict":"pass"},{"id":"C-002","verdict":"fail"}],"hallucinations":[]}\nDone.', criteria);
  assert.equal(bareParsed.parseOk, true);
  assert.equal(bareParsed.verdicts.length, 2);

  const badParsed = parseJudgeResponse('no json at all', criteria);
  assert.equal(badParsed.parseOk, false);
  assert.equal(badParsed.verdicts.length, 2);

  const mock = runIndependentJudge({ criteria, deliverables: [{ rel: 'out.md', text: 'C-001 C-002' }], sources: [], driver: 'mock' });
  assert.equal(mock.verdicts.every(v => v.verdict === 'pass'), true);
  assert.equal(mock.parseOk, true);

  const batched = scoreLabVerdicts({
    criteria,
    verdicts: [{ id: 'C-001', verdict: 'pass' }, { id: 'C-002', verdict: 'pass' }],
    hallucinations: [],
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact', exitCode: 0 },
      { command: 'ae plan-new --file - --start --compact --json', exitCode: 0 },
      { command: 'ae review assemble --packet latest --base HEAD --verify --compact --file - --json', exitCode: 0 },
    ],
    armDef: { id: 'ae-both', attach: 'both' },
  });
  assert.equal(batched.governance.flags.verified, true);
  assert.equal(batched.governance.passed, true);
});
