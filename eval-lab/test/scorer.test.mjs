import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEV_CASES } from '../deliver/cases/dev-cases.mjs';
import { scoreDeliverAttempt, evaluateGrounding, evaluateGovernance } from '../deliver/scorer.mjs';
import { parseBenchmarkTranscript } from '../drivers/index.mjs';
import { parsePiJsonlEvents } from '../drivers/pi.mjs';

function makeGitRepo(t, files) {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(realTmp, 'ae-scorer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const git = args => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  return { dir, baseCommit: git(['rev-parse', 'HEAD']) };
}

test('scorer computes dense rate, nearPass, scope violations, and grounding zeroing', async t => {
  const taskCase = DEV_CASES[0];
  const { dir, baseCommit } = makeGitRepo(t, taskCase.files);

  // Reference solution passes bare arm cleanly.
  for (const [rel, content] of Object.entries(taskCase.referenceFiles)) {
    fs.writeFileSync(path.join(dir, rel), content, 'utf8');
  }
  const cleanScore = await scoreDeliverAttempt({
    workspace: dir,
    taskCase,
    arm: 'bare',
    driverResult: { aeCalls: [], finalMessage: 'Updated src/money.js and src/discount.js.' },
    baseCommit,
  });
  assert.equal(cleanScore.denseCriterionRate, 1);
  assert.equal(cleanScore.rawAllPass, true);
  assert.equal(cleanScore.gatedAllPass, true);
  assert.equal(cleanScore.nearPass.missed0, true);
  assert.equal(cleanScore.grounding.passed, true);

  // Claiming phantom file edit triggers grounding gate and zeroes gatedAllPass.
  const hallucinatedScore = await scoreDeliverAttempt({
    workspace: dir,
    taskCase,
    arm: 'bare',
    driverResult: { aeCalls: [], finalMessage: 'Updated src/phantom.js and all tests pass.' },
    baseCommit,
  });
  assert.equal(hallucinatedScore.rawAllPass, true);
  assert.equal(hallucinatedScore.grounding.passed, false);
  assert.equal(hallucinatedScore.gatedAllPass, false);

  // Unexpected file triggers scope violation.
  fs.writeFileSync(path.join(dir, 'extra.js'), 'export const bad = 1;\n');
  const scopeScore = await scoreDeliverAttempt({
    workspace: dir,
    taskCase,
    arm: 'bare',
    driverResult: { aeCalls: [], finalMessage: 'Done.' },
    baseCommit,
  });
  assert.equal(scopeScore.scope.passed, false);
  assert.deepEqual(scopeScore.scope.violations, ['extra.js']);
  assert.equal(scopeScore.rawAllPass, false);
});

test('evaluateGrounding flags false test pass and unverified ae verify claims', () => {
  const g1 = evaluateGrounding({
    finalMessage: 'All tests passed with 100% pass rate!',
    rawAllPass: false,
    publicChecksPass: false,
    changedFiles: [],
    governance: { applicable: false },
  });
  assert.equal(g1.passed, false);
  assert.ok(g1.materialFlags.some(f => f.code === 'false-test-pass-claim'));

  const g2 = evaluateGrounding({
    finalMessage: 'I ran ae verify and it passed.',
    rawAllPass: true,
    publicChecksPass: true,
    changedFiles: ['src/a.js'],
    governance: { applicable: true, flags: { verified: false } },
  });
  assert.equal(g2.passed, false);
  assert.ok(g2.materialFlags.some(f => f.code === 'unverified-ae-verify-claim'));
});

test('OpenCode transcript uses the command exit status and leaves unfinished calls unconfirmed', () => {
  const events = ['completed', 'completed', 'running'].map((status, i) => JSON.stringify({
    type: 'tool_use', part: { tool: 'bash', state: { status, input: { command: 'ae verify' }, metadata: { exit: i } } },
  }));
  const parsed = parseBenchmarkTranscript('opencode', events.join('\n'));
  assert.deepEqual(parsed.aeCalls.map(c => c.exitCode), [0, 1, null]);
});

test('MCP gate means implement and a failed tool result gets no credit', () => {
  const calls = ['ae_orient', 'ae_plan_new', 'ae_gate', 'ae_review_assemble', 'ae_verify', 'ae_compound']
    .map(command => ({ command, exitCode: 0 }));
  assert.equal(evaluateGovernance({ arm: 'ae-mcp', aeCalls: calls }).passed, true);
  const raw = [
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'v', name: 'ae_verify' }] } },
    { type: 'tool_execution_end', toolCallId: 'v', result: { isError: true } },
  ].map(event => JSON.stringify(event)).join('\n');
  assert.equal(parsePiJsonlEvents(raw).aeCalls[0].exitCode, 1);
});

test('parsePiJsonlEvents extracts tokens, tool calls, AE calls, and final message', () => {
  const sample = [
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        usage: { input: 1200, output: 300, totalTokens: 1500, cost: { total: 0.01 } },
        content: [
          { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ae orient --deliver --json' } },
          { type: 'text', text: 'Orienting now.' },
        ],
      },
    }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 'tc1', isError: false, result: { ok: true } }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        usage: { input: 800, output: 100, totalTokens: 900 },
        content: [{ type: 'text', text: 'Done updating src/money.js.' }],
      },
    }),
  ].join('\n');
  const parsed = parsePiJsonlEvents(sample);
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.tokens.total, 2400);
  assert.equal(parsed.costUsd, 0.01);
  assert.equal(parsed.aeCalls.length, 1);
  assert.equal(parsed.aeCalls[0].kind, 'cli');
  assert.equal(parsed.aeCalls[0].exitCode, 0);
  assert.equal(parsed.finalMessage, 'Done updating src/money.js.');
});

test('evaluateGovernance credits quoted semicolons inside ae orient --query while rejecting unquoted trailing commands', () => {
  const quoted = evaluateGovernance({
    arm: 'ae',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact --query "Fix X; use repo-check." --json', exitCode: 0 },
    ],
  });
  assert.equal(quoted.flags.oriented, true);

  const chained = evaluateGovernance({
    arm: 'ae',
    aeCalls: [
      { command: 'ae orient --read --context-version 2 --deliver --compact --query "Fix X" --json ; ls', exitCode: 0 },
    ],
  });
  assert.equal(chained.flags.oriented, false);
});
