import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePiJsonlEvents } from '../drivers/pi.mjs';
import { DELIVERY_TOOLS } from '../benchmarks/arms.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0);
const round = n => Number(n.toFixed(6));
const ratio = (a, b) => b ? round(a / b) : null;

function receiptFrom(event) {
  if (event.type !== 'tool_execution_end' || event.isError || event.result?.isError) return null;
  const content = event.result?.content;
  if (content?.length !== 1) return null;
  let result;
  try { result = JSON.parse(content[0].text); } catch { return null; }
  return result?.terminal === true || result?.completed?.ok === true ? result : null;
}

// Audit visible receipts independently of product scores. The configured checks
// can succeed even when a hidden assertion catches a real product defect.
export function tracePi(raw, { provider, model }) {
  const { aeCalls, tokens, turns, providerErrors } = parsePiJsonlEvents(raw);
  const calls = new Map(aeCalls.map(c => [c.id, c]));
  let receipts = 0, badReceipts = 0, afterCalls = 0;
  const messages = [], userPrompts = [];
  for (const line of raw.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const m = e.message;
    if (e.type === 'message_end' && m?.role === 'user') {
      const text = Array.isArray(m.content) ? m.content.map(block => block.text ?? '').join('') : m.content;
      userPrompts.push(hash(text));
    }
    if (e.type === 'message_end' && m?.role === 'assistant') {
      assert.equal(m.provider, provider, 'provider drift');
      assert.equal(m.model, model, 'model drift');
      if (receipts) afterCalls += (m.content || []).filter(block => block.id && calls.has(block.id)).length;
      messages.push({ after: receipts > 0, tokens: m.usage?.totalTokens || 0, stop: m.stopReason, cost: m.usage?.cost });
    }
    if (!calls.has(e.toolCallId)) continue;
    const receipt = receiptFrom(e);
    if (!receipt) continue;
    receipts++;
    const { verify, compound, completed } = receipt;
    if (!(receipt.status === 'ok' && receipt.persisted && verify?.outcome === 'passed' && verify.evidencePath
      && verify.checksPassed > 0 && verify.failedChecks?.length === 0 && verify.scopeViolations?.length === 0
      && compound?.pass && completed?.ok && completed.completion)) badReceipts++;
  }
  assert.equal(sum(messages, m => m.tokens), tokens.total, 'usage mismatch');
  assert.equal(tokens.total, tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite, 'token breakdown');
  const last = messages.at(-1);
  const work = last?.stop === 'stop' ? messages.slice(0, -1) : messages;
  const priced = messages.length > 0 && messages.every(m => Number.isFinite(m.cost?.total));
  const estimate = priced ? sum(messages, m => m.cost.total) : null;
  const billed = priced && messages.every(m => m.cost.totalFromProvider) ? estimate : null;
  return {
    tokens: tokens.total, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite, input: tokens.input, output: tokens.output,
    turns, userPrompts, estimate, billed, calls: aeCalls.length, receipts, badReceipts, afterCalls,
    nativeCalls: aeCalls.filter(c => c.nativeTool).length,
    afterTokens: sum(work, m => m.after ? m.tokens : 0), stop: last?.stop, providerErrors: providerErrors.length,
  };
}

function trial(root, row, job, provider, prompts) {
  assert.equal(row.instanceId || row.taskId, job.task, 'task drift');
  const dir = path.join(root, 'trials', row.trialId);
  const prompt = path.join(dir, 'prompt.txt');
  const transcript = path.join(dir, 'transcript.jsonl');
  const promptSha256 = fs.existsSync(prompt) ? hash(fs.readFileSync(prompt)) : null;
  const key = JSON.stringify([job.benchmark, job.task]);
  if (promptSha256) {
    if (prompts.has(key)) assert.equal(promptSha256, prompts.get(key), 'prompt drift');
    prompts.set(key, promptSha256);
  }
  const raw = fs.existsSync(transcript) ? fs.readFileSync(transcript, 'utf8') : '';
  const trace = tracePi(raw, { provider, model: job.model });
  const entry = { status: row.status, promptSha256, transcriptSha256: raw ? hash(raw) : null, ms: row.wallMs ?? null, ...trace };
  if (!row.score) {
    assert.ok(['setup-error', 'provider-error', 'judge-error'].includes(row.status), 'unscored product attempt');
    entry.unknownUsage = !trace.tokens && Boolean(promptSha256);
    return entry;
  }
  if (row.arm === 'ae-pi-direct' || row.arm === 'ae-pi-selective') {
    const file = path.join(dir, 'pi-mcp.json');
    const server = fs.existsSync(file) && read(file);
    const selective = row.arm === 'ae-pi-selective';
    assert.ok(server.connected && server.exposure === (selective ? 'deferred' : 'direct')
      && Array.isArray(server.tools) && DELIVERY_TOOLS.every(name => server.tools.includes(name)), 'missing Pi exposure receipt');
    assert.deepEqual(server.toolExposure, selective ? Object.fromEntries(DELIVERY_TOOLS.map(name => [name, 'direct'])) : undefined,
      'unexpected per-tool exposure');
    entry.nativeSetupMs = server.setupMs;
  }
  assert.ok(['ok', 'timeout'].includes(row.status) && promptSha256 && trace.tokens > 0, 'missing live trial');
  assert.deepEqual(trace.userPrompts, [promptSha256], 'unexpected live prompt or intervention');
  assert.equal(row.driver.tokens.total, trace.tokens, 'reported tokens differ from transcript');
  assert.equal(row.driver.turns, trace.turns, 'turn mismatch');
  const s = row.score;
  assert.notEqual(s.judgeParseOk, false, 'unparsed judge');
  assert.ok(typeof s.rawAllPass === 'boolean' && Number.isFinite(s.denseCriterionRate), 'missing product score');
  const g = s.governance;
  const missing = ['oriented', 'planLocked', 'gated', 'reviewed', 'verified', 'compounded', 'completed']
    .filter(step => !g.flags?.[step]);
  return {
    ...entry, raw: s.rawAllPass, dense: s.denseCriterionRate, gated: s.gatedAllPass,
    governance: g.passed, strict: row.arm !== 'bare' && missing.length === 0, missing: row.arm === 'bare' ? [] : missing,
    friction: g.friction.nonZeroExits, grounded: s.grounding.passed,
    p2pPassed: s.p2pPassed, p2pTotal: s.p2pTotal, hallucinations: s.materialHallucinations,
  };
}

export function collectPairs(root) {
  const pin = read(path.join(root, 'pin.json'));
  const bytes = fs.readFileSync(path.join(root, 'plan.json'));
  assert.equal(hash(bytes), pin.planSha256, 'plan hash mismatch');
  const { jobs, provider, targets } = JSON.parse(bytes);
  const first = [], recovered = [], invalid = [], unmatched = [];
  const prompts = new Map(), unique = new Set(), names = new Set();
  for (const job of jobs) {
    const { name, task, benchmark, model, repeat, arms, split, seen, tag } = job;
    const key = JSON.stringify([benchmark, task, model, repeat]);
    assert.ok(!unique.has(key) && !names.has(name), 'duplicate pair');
    unique.add(key);
    names.add(name);
    const pair = { name, task, benchmark, model, repeat, split, seen, tag };
    const attempts = {};
    const load = (folder, expected) => {
      const dir = path.join(root, folder);
      const result = read(path.join(dir, 'results.json'));
      assert.equal(result.snapshotId, pin.snapshotId, 'snapshot drift');
      assert.equal(result.split, split, 'split drift');
      assert.deepEqual(result.rows.map(row => row.arm).sort(), [...expected].sort(), 'unexpected arms');
      for (const row of result.rows) {
        const outcome = trial(dir, row, job, provider, prompts);
        const prior = attempts[row.arm];
        if (prior) {
          outcome.unknownUsage = prior.unknownUsage || outcome.unknownUsage;
          outcome.retryTokens = prior.tokens;
          outcome.retryEstimate = prior.estimate;
          outcome.retryMs = prior.ms;
        }
        attempts[row.arm] = outcome;
        if (outcome.raw === undefined) invalid.push({ folder, arm: row.arm, ...outcome });
      }
    };
    const treatment = arms.find(arm => arm !== 'bare');
    assert.ok(arms.length === 2 && arms.includes('bare') && ['ae-both', 'ae-pi-direct', 'ae-pi-selective'].includes(treatment), 'expected matched arms');
    load(name, arms);
    const missing = arms.filter(arm => attempts[arm].raw === undefined);
    const retry = name + '-retry';
    if (fs.existsSync(path.join(root, retry))) {
      assert.ok(missing.length, 'no failed arm to replace');
      load(retry, missing);
    }
    pair.bare = attempts.bare;
    pair.treatment = treatment;
    pair.ae = attempts[treatment];
    if (!missing.length) first.push(pair);
    if (arms.every(arm => attempts[arm].raw !== undefined)) recovered.push(pair);
    else unmatched.push(pair);
  }
  return { pin, provider, targets, scheduled: jobs.length, first, recovered, invalid, unmatched };
}

// Sample whole tasks. Repeats and alternate models on the same request are
// correlated. Identical task effects cannot give a useful bootstrap interval.
function taskInterval(clusters) {
  const effects = [...clusters.values()];
  if (effects.length < 2 || new Set(effects.map(e => e.delta / e.n)).size < 2) return null;
  const draws = [];
  let seed = 22122026;
  for (let i = 0; i < 10000; i++) {
    let delta = 0, size = 0;
    for (let j = 0; j < effects.length; j++) {
      seed = Math.imul(1664525, seed) + 1013904223 >>> 0;
      const effect = effects[Math.floor(seed / 2 ** 32 * effects.length)];
      delta += effect.delta;
      size += effect.n;
    }
    draws.push(delta * 100 / size);
  }
  draws.sort((a, b) => a - b);
  return [round(draws[249]), round(draws[9749])];
}

function armStats(rows) {
  const total = key => sum(rows, r => Number(r[key] ?? 0));
  const raw = total('raw');
  const tokens = total('tokens') + total('retryTokens');
  const times = rows.map(r => r.ms).sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const unknownUsage = total('unknownUsage');
  const priced = !unknownUsage && rows.every(r => r.estimate !== null && (!r.retryTokens || r.retryEstimate !== null));
  const estimate = priced ? total('estimate') + total('retryEstimate') : null;
  const gaps = {};
  for (const r of rows) {
    if (r.missing.length) gaps[r.missing[0]] = (gaps[r.missing[0]] || 0) + 1;
  }
  return {
    raw, gated: total('gated'), grounded: total('grounded'), dense: ratio(total('dense'), rows.length),
    governance: total('governance'), strict: total('strict'), firstMissing: gaps,
    p2pPassed: total('p2pPassed'), p2pTotal: total('p2pTotal'),
    hallucinations: rows.some(r => r.hallucinations != null) ? total('hallucinations') : null,
    meanTokens: ratio(total('tokens'), rows.length), meanWithoutCacheReads: ratio(total('tokens') - total('cacheRead'), rows.length),
    meanTurns: ratio(total('turns'), rows.length), meanFriction: ratio(total('friction'), rows.length),
    medianMs: (times[middle] + times[Math.floor((times.length - 1) / 2)]) / 2,
    tokens, retryTokens: total('retryTokens'), unknownUsage, recordedPerSolve: ratio(tokens, raw),
    perSolve: unknownUsage ? null : ratio(tokens, raw),
    nativeAvailable: rows.filter(r => Number.isFinite(r.nativeSetupMs)).length, nativeSetupMs: total('nativeSetupMs'),
    nativeUsed: rows.filter(r => r.nativeCalls > 0).length, nativeCalls: total('nativeCalls'),
    estimate, estimatePerSolve: estimate === null ? null : ratio(estimate, raw),
    interrupted: rows.filter(r => r.stop !== 'stop').length,
    providerErrors: total('providerErrors'), zeroCalls: rows.filter(r => !r.calls).length,
    receipts: total('receipts'), withReceipt: rows.filter(r => r.receipts).length,
    badReceipts: total('badReceipts'), receiptButFailed: rows.filter(r => r.receipts && !r.raw).length,
    postReceiptTrials: rows.filter(r => r.afterCalls).length, afterCalls: total('afterCalls'),
    afterTokens: total('afterTokens'), afterFraction: ratio(total('afterTokens'), total('tokens')),
  };
}

export function summarizePairs(rows) {
  if (!rows.length) return null;
  const tasks = new Map();
  let wins = 0, losses = 0;
  for (const pair of rows) {
    const key = JSON.stringify([pair.benchmark, pair.task]);
    if (!tasks.has(key)) tasks.set(key, { n: 0, delta: 0 });
    const effect = Number(pair.ae.raw) - Number(pair.bare.raw);
    wins += Number(effect > 0);
    losses += Number(effect < 0);
    tasks.get(key).n++;
    tasks.get(key).delta += effect;
  }
  const bare = armStats(rows.map(r => r.bare));
  const ae = armStats(rows.map(r => r.ae));
  return {
    pairs: rows.length, tasks: tasks.size, wins, losses, ties: rows.length - wins - losses,
    changePp: ratio(100 * (wins - losses), rows.length), clusterIntervalPp: taskInterval(tasks),
    tokensRatio: ratio(ae.meanTokens, bare.meanTokens), medianTimeRatio: ratio(ae.medianMs, bare.medianMs),
    bare, ae,
  };
}

export function comparisons(rows) {
  const summaries = { all: summarizePairs(rows) };
  const groups = new Map();
  for (const row of rows) {
    const keys = [row.tag, row.model, row.split, row.split + '/' + row.seen, row.tag + '/' + row.seen];
    if (row.benchmark === 'workbuddy') {
      keys.push('routine', 'routine/' + row.model);
      if (row.task.includes('-easy-')) keys.push('easy', 'easy/' + row.model);
    }
    for (const key of keys) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
  }
  for (const [name, group] of groups) summaries[name] = summarizePairs(group);
  return summaries;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { first, recovered, ...details } = collectPairs(process.argv[2]);
  const report = {
    ...details, firstAttempts: comparisons(first), withReplacements: comparisons(recovered), pairs: recovered,
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
