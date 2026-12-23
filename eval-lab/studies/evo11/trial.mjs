import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gradeSwePatch } from '../../benchmarks/swebench/run.mjs';
import { runWorkbuddyVerifier, scoreWorkbuddyResult } from '../../benchmarks/workbuddy/run.mjs';
import { parsePiJsonlEvents } from '../../drivers/pi.mjs';
import { redactSecrets } from '../../docker/run-container.mjs';
import { digest, wbRoot } from './tasks.mjs';
import { checkReceipt, gradeOutcome, trialPrompt } from './study.mjs';
import { startPi, expectedTools } from './runtime.mjs';
import { attach, inVm } from './fork.mjs';
import { beginsReview, capturePatch } from './observe.mjs';
import { run, createRemote } from './vercel.mjs';

function write(dir, file, data) {
  fs.writeFileSync(path.join(dir, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

async function solve({ vm, env, prompt, projectContext, mcp, limits, dir, head }) {
  const dispatch = await createRemote(vm, env);
  let checkpoint;
  const remote = async (request, signal) => {
    if (checkpoint === undefined && beginsReview(request)) {
      checkpoint = null;
      try {
        const patch = await capturePatch(vm, head);
        fs.writeFileSync(path.join(dir, 'before-review.patch'), patch, { flag: 'wx' });
        checkpoint = patch;
      } catch (error) {
        write(dir, 'observation-error.json', { error: redactSecrets(String(error.message)).slice(-250) });
      }
    }
    return dispatch(request, signal);
  };
  const events = [];
  const began = Date.now();
  const pi = await startPi({ ...limits, mcp, remote, projectContext, onEvent: event => {
    events.push({ ...event, ms: Date.now() - began });
    fs.appendFileSync(path.join(dir, 'transcript.jsonl'), redactSecrets(JSON.stringify(events.at(-1))) + '\n', { mode: 0o600 });
  } });
  const { session, budget } = pi;
  let timedOut = false, exception;
  try {
    const expected = expectedTools(mcp);
    for (let i = 0; i < 300 && session.getActiveToolNames().length < expected.length; i++) await delay(100);
    const active = session.getActiveToolNames().sort();
    if (JSON.stringify(active) !== JSON.stringify(expected)) throw new Error('Pi tool mismatch: ' + active.join(','));
    if (projectContext && !session.systemPrompt.includes(projectContext.trim())) throw new Error('Missing project context');
    const setupMs = Date.now() - began;
    write(dir, 'host.json', { model: session.model.id, provider: session.model.provider, thinking: session.thinkingLevel,
      active, projectContextSha256: digest(projectContext), systemSha256: digest(session.systemPrompt), setupMs });
    const started = Date.now();
    const timer = setTimeout(() => { timedOut = true; session.agent.abort(); }, limits.maxSeconds * 1000);
    try {
      await session.prompt(prompt);
    } catch (err) {
      exception = redactSecrets(String(err.message)).slice(0, 600);
    } finally {
      clearTimeout(timer);
    }
    const solverMs = Date.now() - started;
    const driver = parsePiJsonlEvents(events.map(e => JSON.stringify(e)).join('\n'));
    const turns = events.filter(e => e.type === 'message_end');
    const timed = timedOut || solverMs > limits.maxSeconds * 1000;
    const usageComplete = pi.requests === driver.turns && budget.total === driver.tokens.total
      && budget.reason !== 'missing-usage' && turns.every(e => e.message.model === limits.model && e.message.provider === 'github-copilot');
    const stopped = turns.at(-1)?.message.stopReason;
    const reason = timed ? 'time' : budget.reason;
    const status = driver.providerErrors.length || !usageComplete || !driver.turns ? 'provider-error'
      : reason && (timed || stopped !== 'stop' || budget.total > limits.maxTokens) ? 'budget'
      : exception || stopped !== 'stop' ? 'interrupted' : 'ok';
    const measured = { status, reason, usageComplete, requests: pi.requests, turns: driver.turns, tokens: driver.tokens,
      firstInput: turns[0]?.message.usage?.input, setupMs, solverMs, exception, errors: driver.providerErrors.map(e => redactSecrets(e).slice(0, 500)) };
    write(dir, 'usage.json', measured);
    return { driver, measured, events, checkpoint };
  } finally {
    await pi.close();
  }
}

async function grade({ image, task, patch, dir, driver, attachment }) {
  return inVm(image, async (vm, env) => {
    if (patch.length) {
      await vm.writeFiles([{ path: '/tmp/product.patch', content: patch }]);
      await run(vm, 'git', ['apply', '--binary', '--whitespace=nowarn', '/tmp/product.patch']);
      await run(vm, 'git', ['add', '-N', '--', '.']);
    }
    const armDef = { attach: attachment };
    if (task.instance) {
      const { instance } = task;
      return gradeSwePatch({ sandbox: vm, env, instance, f2p: instance.FAIL_TO_PASS, p2p: instance.PASS_TO_PASS,
        parsedDriver: driver, armDef, trialDir: dir });
    }
    const taskDir = path.join(wbRoot, task.id);
    const testsTar = path.join(dir, 'grader.tar.gz');
    const ver = await runWorkbuddyVerifier(vm, { taskDir, testsDir: path.join(taskDir, 'tests'), testsTar, env });
    fs.rmSync(testsTar, { force: true });
    write(dir, 'verifier.json', ver);
    const score = scoreWorkbuddyResult({ ...ver, finalMessage: driver.finalMessage, aeCalls: driver.aeCalls, armDef });
    if (task.qualified && ver.testsTotal !== task.qualified.goldTotal) {
      score.countMismatch = true;
      score.rawAllPass = false;
      score.denseCriterionRate = 0;
    }
    write(dir, 'score.json', score);
    return score;
  });
}

export async function trial({ image, task, arm, bundle, limits, dir, candidateMode = 'both' }) {
  if (!['bare', 'previous', 'candidate', 'repeat', 'check'].includes(arm)) throw new Error('Unknown arm');
  if (!['both', 'cli', 'focused', 'direct'].includes(candidateMode)) throw new Error('Unknown candidate mode');
  const mode = arm === 'previous' ? 'both' : arm === 'candidate' ? candidateMode : null;
  const attachment = mode && mode !== 'cli' ? 'both' : mode;
  const mcp = mode === 'both' ? true : mode === 'cli' ? false : mode;
  const prompt = trialPrompt(task);
  const started = Date.now();
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt);
  const { patch, driver, measured, receipt, checkpoint } = await inVm(image, async (vm, env) => {
    const context = attachment ? await attach(vm, image, env, arm === 'candidate' ? bundle : null, attachment) : {
      head: image.base, projectContext: await run(vm, 'sh', ['-c', 'if test -f AGENTS.md; then cat AGENTS.md; fi']),
    };
    // This control gets a generic review policy. All task prompts remain verbatim.
    if (arm === 'check') context.projectContext += '\nBefore finishing, check your solution against the original request. Look for a counterexample, run the relevant checks and correct any defects you find.\n';
    const { driver, measured, events, checkpoint } = await solve({ vm, env, prompt, projectContext: context.projectContext,
      mcp, limits, dir, head: context.head });
    const patch = await capturePatch(vm, context.head);
    fs.writeFileSync(path.join(dir, 'product.patch'), patch);
    const receipt = attachment && await checkReceipt(driver.aeCalls, events, async plan => JSON.parse(await run(vm, 'ae',
      ['status', '--validate-completion', '--plan', plan, '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env })));
    if (receipt) write(dir, 'receipt.json', receipt);
    return { patch, driver, measured, receipt, checkpoint };
  });
  const grading = Date.now();
  const score = await grade({ image, task, patch, dir, driver, attachment });
  let beforeReview;
  if (checkpoint) {
    const same = checkpoint.equals(patch);
    if (!same) fs.mkdirSync(path.join(dir, 'before-review'));
    const first = same ? score : await grade({ image, task, patch: checkpoint, dir: path.join(dir, 'before-review'), driver, attachment });
    beforeReview = { changed: !same, raw: first.rawAllPass, dense: first.denseCriterionRate, patch: digest(checkpoint) };
  }
  const governance = Boolean(attachment && score.governance.passed);
  const changed = patch.length > 0;
  const summary = {
    id: task.id, suite: task.suite, arm, promptSha256: task.promptSha256, base: image.base, tree: image.tree,
    dependencies: image.dependencies, policy: digest(image.policy), patch: digest(patch),
    ...measured, elapsedMs: Date.now() - started, gradeMs: Date.now() - grading,
    raw: score.rawAllPass, changed, governance, mode, terminal: !!receipt?.terminal, validated: !!receipt?.validated,
    beforeReview, dense: score.denseCriterionRate, passToPass: score.passToPassRate, countMismatch: score.countMismatch,
    f2pPassed: score.f2pPassed, p2pPassed: score.p2pPassed, testsPassed: score.testsPassed,
    calls: driver.aeCalls.length, failedCalls: driver.aeCalls.filter(c => c.isError).length,
  };
  const result = { ...summary, ...gradeOutcome({ ...summary, tokens: measured.tokens.total, maxTokens: limits.maxTokens }) };
  write(dir, 'result.json', result);
  return result;
}
