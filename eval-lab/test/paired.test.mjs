import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectPairs, summarizePairs, tracePi } from '../analysis/paired.mjs';

const model = 'model';
const provider = 'github-copilot';
const hash = text => createHash('sha256').update(text).digest('hex');

function turn(total, command, id = 'end', outcome = 'stop') {
  return { type: 'message_end', message: {
    role: 'assistant', provider, model, stopReason: outcome,
    usage: { input: total - 2, cacheRead: 1, output: 1, cacheWrite: 0, totalTokens: total,
      cost: { total: total / 1000, totalFromProvider: false } },
    content: command ? [{ type: 'toolCall', id, name: 'bash', arguments: { command } }] : [],
  } };
}
function tool(id, result, isError = false) {
  return { type: 'tool_execution_end', toolCallId: id, isError,
    result: { content: [{ type: 'text', text: JSON.stringify(result) }] } };
}
const receipt = {
  status: 'ok', terminal: true, persisted: true,
  verify: { outcome: 'passed', checksPassed: 1, failedChecks: [], scopeViolations: [], evidencePath: 'current.json' },
  compound: { pass: true }, completed: { ok: true, completion: 'a'.repeat(64) },
};
const request = text => ({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
const jsonl = events => events.map(e => JSON.stringify(e)).join('\n');

test('charge every turn but distinguish redundant work from a final response and a rejected finish', () => {
  const raw = jsonl([
    turn(10, 'ae finish --file -', 'a', 'toolUse'), tool('a', receipt, true),
    turn(20, 'ae finish --file -', 'b', 'toolUse'), tool('b', receipt),
    turn(30, 'ae compound --complete', 'c', 'toolUse'), tool('c', {}),
    turn(40),
  ]);
  const trace = tracePi(raw, { provider, model });
  assert.equal(trace.tokens, 100);
  assert.equal(trace.cacheRead, 4);
  assert.equal(trace.receipts, 1);
  assert.equal(trace.afterCalls, 1);
  assert.equal(trace.afterTokens, 30);
  assert.equal(trace.badReceipts, 0);
  assert.equal(trace.billed, null);
  assert.equal(trace.estimate, 0.1);
  assert.throws(() => tracePi(raw, { provider, model: 'wrong' }), /model/);
  assert.throws(() => tracePi(raw, { provider: 'other', model }), /provider/);
});

test('retain contradictory receipts for audit and count an unfinished final tool turn', () => {
  const suspect = { ...receipt, verify: { ...receipt.verify, failedChecks: ['some-check'] } };
  const raw = jsonl([turn(10, 'ae finish', 'a', 'toolUse'), tool('a', suspect), turn(12, 'ae review', 'b', 'toolUse')]);
  const trace = tracePi(raw, { provider, model });
  assert.equal(trace.badReceipts, 1);
  assert.equal(trace.afterTokens, 12);
});

function fixture(t, treatment = 'ae-both') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-paired-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const job = { task: 'feature', benchmark: 'bench', split: 'dev', model, repeat: 1, name: 'a', arms: ['bare', treatment] };
  const plan = JSON.stringify({ provider, jobs: [job] });
  fs.writeFileSync(path.join(root, 'plan.json'), plan);
  const snapshotId = 'pinned';
  fs.writeFileSync(path.join(root, 'pin.json'), JSON.stringify({ snapshotId, planSha256: hash(plan) }));
  function write(name, variants, snapshot = snapshotId) {
    const rows = variants.map(([arm, status, prompt = 'task']) => {
      const dir = path.join(root, name, 'trials', arm);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt);
      fs.writeFileSync(path.join(dir, 'transcript.jsonl'), jsonl([request(prompt), turn(20)]));
      const rawAllPass = status === 'ok';
      return { trialId: arm, taskId: job.task, arm, status, wallMs: 100,
        driver: { turns: 1, tokens: { total: 20, input: 18, output: 1, cacheRead: 1, cacheWrite: 0 } },
        score: status === 'setup-error' ? null : {
          rawAllPass, gatedAllPass: false, denseCriterionRate: Number(rawAllPass),
          governance: { passed: false, flags: {}, friction: { nonZeroExits: 0 } }, grounding: { passed: true },
        } };
    });
    fs.writeFileSync(path.join(root, name, 'results.json'), JSON.stringify({ snapshotId: snapshot, split: job.split, rows }));
  }
  return { root, write };
}

test('only replace infrastructure failures and retain their expense in cost per solved task', t => {
  const { root, write } = fixture(t);
  write('a', [['bare', 'timeout'], ['ae-both', 'setup-error']]);
  write('a-retry', [['ae-both', 'ok']]);
  const study = collectPairs(root);
  assert.equal(study.first.length, 0);
  assert.equal(study.recovered.length, 1);
  assert.equal(study.invalid.length, 1);
  const stats = summarizePairs(study.recovered);
  assert.equal(stats.wins, 1);
  assert.equal(stats.bare.perSolve, null);
  assert.equal(stats.ae.perSolve, 40);
  assert.equal(stats.ae.meanTokens, 20);
  assert.equal(stats.ae.medianMs, 100);
  assert.equal(stats.ae.raw, 1);
  assert.equal(stats.ae.gated, 0);
  assert.equal(stats.ae.strict, 0);
  write('a-retry', [['bare', 'ok']]);
  assert.throws(() => collectPairs(root), /arm/);
});

test('selective runs require the exact direct tool set and deferred remaining tools', t => {
  const arm = 'ae-pi-selective';
  const { root, write } = fixture(t, arm);
  write('a', [['bare', 'ok'], [arm, 'ok']]);
  const file = path.join(root, 'a', 'trials', arm, 'pi-mcp.json');
  const tools = ['ae_orient', 'ae_plan_new', 'ae_review_prepare', 'ae_finish'];
  const server = { connected: true, exposure: 'deferred', tools, setupMs: 5 };
  fs.writeFileSync(file, JSON.stringify(server));
  assert.throws(() => collectPairs(root), /exposure/);
  server.toolExposure = Object.fromEntries(tools.map(name => [name, 'direct']));
  fs.writeFileSync(file, JSON.stringify(server));
  assert.equal(summarizePairs(collectPairs(root).first).ae.nativeAvailable, 1);
  server.toolExposure.ae_plan_update = 'direct';
  fs.writeFileSync(file, JSON.stringify(server));
  assert.throws(() => collectPairs(root), /exposure/);
});

test('refuse unmatched prompts, snapshot drift, and plan edits', t => {
  const { root, write } = fixture(t);
  write('a', [['bare', 'ok'], ['ae-both', 'ok', 'hint']]);
  assert.throws(() => collectPairs(root), /prompt/);
  write('a', [['bare', 'ok'], ['ae-both', 'ok']]);
  const trace = path.join(root, 'a', 'trials', 'bare', 'transcript.jsonl');
  fs.writeFileSync(trace, jsonl([request('task'), request('controller hint'), turn(20)]));
  assert.throws(() => collectPairs(root), /prompt/);
  fs.writeFileSync(trace, jsonl([request('different'), turn(20)]));
  assert.throws(() => collectPairs(root), /prompt/);
  write('a', [['bare', 'ok'], ['ae-both', 'ok']], 'wrong');
  assert.throws(() => collectPairs(root), /snapshot/);
  fs.appendFileSync(path.join(root, 'plan.json'), '\n');
  assert.throws(() => collectPairs(root), /plan/);
});

test('native Pi exposure requires a host receipt and is distinct from tool invocation', t => {
  const { root, write } = fixture(t, 'ae-pi-direct');
  write('a', [['bare', 'ok'], ['ae-pi-direct', 'ok']]);
  assert.throws(() => collectPairs(root), /exposure/);
  const server = { connected: true, exposure: 'direct', tools: ['ae_orient', 'ae_plan_new', 'ae_review_prepare', 'ae_finish'], setupMs: 20 };
  fs.writeFileSync(path.join(root, 'a/trials/ae-pi-direct/pi-mcp.json'), JSON.stringify(server));
  const stats = summarizePairs(collectPairs(root).first);
  assert.equal(stats.ae.nativeAvailable, 1);
  assert.equal(stats.ae.nativeUsed, 0);
  assert.equal(stats.ae.nativeSetupMs, 20);
});

test('replacements cannot turn missing usage into zero-cost retries', t => {
  const { root, write } = fixture(t);
  write('a', [['bare', 'ok'], ['ae-both', 'setup-error']]);
  fs.writeFileSync(path.join(root, 'a/trials/ae-both/transcript.jsonl'), '');
  write('a-retry', [['ae-both', 'ok']]);
  const stats = summarizePairs(collectPairs(root).recovered);
  assert.equal(stats.ae.unknownUsage, 1);
  assert.equal(stats.ae.perSolve, null);
  assert.equal(stats.ae.recordedPerSolve, 20);
  assert.equal(stats.ae.estimatePerSolve, null);
});

test('count independent tasks separately from repetitions', t => {
  const { root, write } = fixture(t);
  write('a', [['bare', 'ok'], ['ae-both', 'timeout']]);
  const [pair] = collectPairs(root).first;
  const stats = summarizePairs([pair, { ...pair, repeat: 2 }, { ...pair, task: 'feature-2', bare: pair.ae, ae: pair.bare }]);
  assert.equal(stats.pairs, 3);
  assert.equal(stats.tasks, 2);
  assert.equal(stats.losses, 2);
  assert.equal(stats.ae.raw, 1);
  assert.equal(stats.bare.raw, 2);
  assert.deepEqual(stats.clusterIntervalPp, [-100, 100]);
});
