#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDeliverSuite } from '../deliver/run.mjs';
import { runSweBenchSuite } from '../benchmarks/swebench/run.mjs';
import { runTbenchSuite } from '../benchmarks/tbench/run.mjs';
import { runHarveyLabSuite } from '../benchmarks/harvey-lab/run.mjs';
import { runWorkbuddySuite } from '../benchmarks/workbuddy/run.mjs';
import { DEV_CASES } from '../deliver/cases/dev-cases.mjs';
import { HELDOUT_CASES } from '../deliver/cases/heldout-cases.mjs';
import { DEFAULT_WEIGHTS, computeBlendedScore, computeParetoFrontier, evaluatePromotion } from './scoring.mjs';
import { auditLeakage } from './leakage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const SUPPORTED_SUITES = new Set(['deliver', 'swebench', 'tbench', 'harvey-lab', 'workbuddy']);

function parseArgs(argv, baseline = {}) {
  const command = argv[0];
  const opts = {
    command,
    study: null,
    pending: null,
    suite: 'deliver',
    split: 'dev',
    limit: null,
    concurrency: 2,
    driver: 'mock',
    provider: 'github-copilot',
    model: null,
    arm: 'ae-both',
    arms: 'bare,ae-cli,ae-mcp,ae-both',
    repeats: 3,
    isolation: 'local',
    snapshotId: null,
    buildSnapshot: false,
    dryRun: false,
    skipSmoke: false,
    minDelta: 0.01,
    ...baseline,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--skip-smoke') { opts.skipSmoke = true; continue; }
    if (a === '--build-snapshot') { opts.buildSnapshot = true; continue; }
    if (a === '--study') opts.study = path.resolve(argv[++i]);
    else if (a === '--pending') opts.pending = path.resolve(argv[++i]);
    else if (a === '--suite') opts.suite = argv[++i];
    else if (a === '--split') opts.split = argv[++i];
    else if (a === '--limit') opts.limit = Number(argv[++i]);
    else if (a === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (a === '--driver') opts.driver = argv[++i];
    else if (a === '--provider') opts.provider = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--arm') opts.arm = argv[++i];
    else if (a === '--arms') opts.arms = argv[++i];
    else if (a === '--repeats') opts.repeats = Number(argv[++i]);
    else if (a === '--isolation') opts.isolation = argv[++i];
    else if (a === '--snapshot-id') opts.snapshotId = argv[++i];
    else if (a === '--min-delta') opts.minDelta = Number(argv[++i]);
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!opts.study) throw new Error('--study <study-dir> is required');
  if (!SUPPORTED_SUITES.has(opts.suite)) {
    throw new Error(`Unsupported --suite ${opts.suite} (expected ${[...SUPPORTED_SUITES].join('|')})`);
  }
  return opts;
}

export async function dispatchEvalSuite(opts, evalOut) {
  const common = {
    out: evalOut,
    split: opts.split || 'dev',
    arms: opts.arms,
    driver: opts.driver,
    provider: opts.provider,
    model: opts.model,
    repeats: opts.repeats,
    concurrency: opts.concurrency || 2,
    isolation: opts.isolation,
    snapshotId: opts.snapshotId,
    buildSnapshot: opts.buildSnapshot,
    dryRun: opts.dryRun,
    limit: opts.limit ?? null,
    brokerCredentials: true,
    maxSeconds: 480,
    maxPassToPass: 20,
    verifiedOnly: true,
  };
  if (opts.suite === 'deliver') return runDeliverSuite({ ...common, mockMode: 'reference-with-ae' });
  if (opts.suite === 'swebench') return runSweBenchSuite(common);
  if (opts.suite === 'tbench') return runTbenchSuite(common);
  if (opts.suite === 'harvey-lab') return runHarveyLabSuite(common);
  if (opts.suite === 'workbuddy') return runWorkbuddySuite(common);
  throw new Error(`Unsupported suite: ${opts.suite}`);
}

function runSmokeGate() {
  const env = { ...process.env };
  const checks = [
    ['npm', ['--prefix', path.join(repoRoot, 'packages', 'ae'), 'run', 'check:engineer']],
    ['npm', ['--prefix', path.join(repoRoot, 'packages', 'ae'), 'run', 'check:release']],
    [process.execPath, ['--test', path.join(repoRoot, 'packages', 'ae', 'test', 'workspace-attachment.test.mjs')]],
  ];
  for (const [bin, args] of checks) {
    const res = spawnSync(bin, args, { cwd: repoRoot, env, encoding: 'utf8', timeout: 120_000 });
    if (res.status !== 0) {
      return { passed: false, command: `${bin} ${args.join(' ')}`, output: (res.stderr || res.stdout || '').slice(0, 2000) };
    }
  }
  return { passed: true };
}

function readGitDiff() {
  const res = spawnSync('git', ['-C', repoRoot, 'diff', 'HEAD', '--', 'packages/ae'], { encoding: 'utf8' });
  return res.stdout || '';
}

function writeHistoryDigest(studyDir, frontier) {
  const paretoSet = new Set(frontier.paretoFrontier || []);
  const lines = [
    '# Meta-Harness History Digest',
    '',
    `- Suite: \`${frontier.suite || 'deliver'}\``,
    `- Current frontier: \`${frontier.current || 'none'}\``,
    `- Pareto frontier: \`${[...paretoSet].join(', ') || 'none'}\``,
    `- Weights: \`${JSON.stringify(frontier.weights)}\``,
    `- Min delta: \`${frontier.minDelta}\``,
    '',
    '| Iteration | Name | Promoted | Pareto | Score | Dense | Gated All-Pass | Tokens | Hypothesis |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const item of frontier.history || []) {
    const m = item.rawMetrics || {};
    lines.push(
      `| ${item.id} | ${item.name} | ${item.promoted ? 'YES' : 'no'} | ${paretoSet.has(item.id) ? '*' : ''} | ${item.score?.toFixed(4) ?? 'n/a'} | ${m.denseCriterionRate ?? 'n/a'} | ${m.gatedAllPassRate ?? 'n/a'} | ${m.meanTotalTokens ?? 'n/a'} | ${String(item.hypothesis || '').replace(/\|/g, '/').slice(0, 80)} |`,
    );
  }
  fs.writeFileSync(path.join(studyDir, 'history-digest.md'), `${lines.join('\n')}\n`, 'utf8');
}

function validatePendingEval(pending) {
  if (!pending || typeof pending !== 'object') throw new Error('pending_eval.json must be a JSON object');
  for (const field of ['name', 'hypothesis', 'changes']) {
    if (typeof pending[field] !== 'string' || !pending[field].trim()) {
      throw new Error(`pending_eval.json missing required string field: ${field}`);
    }
  }
  if (!/^[a-z0-9][a-z0-9_-]{1,48}$/.test(pending.name)) {
    throw new Error(`pending_eval.json invalid candidate name: ${pending.name}`);
  }
}

const comparisonKeys = [
  'suite', 'arm', 'arms', 'split', 'limit', 'repeats', 'driver', 'provider', 'model',
  'isolation', 'snapshotId', 'buildSnapshot', 'concurrency', 'dryRun',
];

function comparisonSettings(opts) {
  if (!opts.arms.split(',').includes(opts.arm)) throw new Error(`Missing target arm: ${opts.arm}`);
  return Object.fromEntries(comparisonKeys.map(key => [key, opts[key]]));
}

export function targetResults(results, { arm, driver, suite, dryRun }, evalOut) {
  if (!Object.hasOwn(results.summary, arm)) throw new Error(`Missing target arm: ${arm}`);
  const rawMetrics = results.summary[arm];
  const rows = results.rows.filter(row => row.arm === arm);
  const trialIds = rows.map(row => row.trialId).sort();
  if (!rows.length || new Set(trialIds).size !== rows.length || rows.some(row =>
    !row.trialId || !row.score || !['ok', 'timeout', 'dry-run'].includes(row.status ?? row.driverStatus)
  ) || (rawMetrics.validTrials !== undefined && rawMetrics.validTrials !== rows.length)) {
    throw new Error(`Incomplete or duplicate trials for ${arm}. Rerun before comparing.`);
  }
  // Synthetic Harvey and WorkBuddy trials send no prompt. Deliver records even mock prompts.
  const synthetic = (dryRun || driver === 'mock') && ['harvey-lab', 'workbuddy'].includes(suite);
  const live = !dryRun && ['pi', 'opencode'].includes(driver) && suite !== 'deliver';
  if (live) {
    const tokens = rows.map(row => row.driver?.tokens?.total);
    if (rows.some(row => row.status === 'dry-run') || tokens.some(total => !Number.isSafeInteger(total) || total <= 0)
        || Math.round(tokens.reduce((sum, total) => sum + total, 0) / rows.length) !== rawMetrics.meanTotalTokens) {
      throw new Error('Incomplete or inconsistent token usage in live trials');
    }
  }
  const byTask = new Map();
  const byTrial = new Map();
  for (const row of results.rows) {
    if (synthetic) break;
    const task = row.caseId ?? row.instanceId ?? row.taskId;
    if (!task) throw new Error('Missing task identity for prompt comparison.');
    const prompt = fs.readFileSync(path.join(evalOut, 'trials', row.trialId, 'prompt.txt'));
    const digest = createHash('sha256').update(prompt).digest('hex');
    if (byTask.has(task) && byTask.get(task) !== digest) {
      throw new Error(`Prompts differ across arms or repeats for ${task}.`);
    }
    byTask.set(task, digest);
    byTrial.set(row.trialId, digest);
  }
  const promptDigests = trialIds.map(id => synthetic ? null : byTrial.get(id));
  return {
    rawMetrics: { ...rawMetrics, validTrials: rows.length, evidence: live ? 'external' : 'diagnostic' },
    trialIds, promptDigests,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const itersDir = path.join(opts.study, 'iterations');
  const frontierPath = path.join(opts.study, 'frontier.json');

  if (opts.command === 'init') {
    const settings = comparisonSettings(opts);
    fs.mkdirSync(itersDir, { recursive: true });
    const iterId = 'iter-000-baseline';
    const iterDir = path.join(itersDir, iterId);
    const evalOut = path.join(iterDir, 'eval');
    const results = await dispatchEvalSuite(opts, evalOut);
    const { rawMetrics, trialIds, promptDigests } = targetResults(results, opts, evalOut);
    const score = computeBlendedScore(rawMetrics, DEFAULT_WEIGHTS);
    fs.writeFileSync(path.join(iterDir, 'candidate.diff'), readGitDiff(), 'utf8');
    fs.writeFileSync(path.join(iterDir, 'meta.json'), JSON.stringify({
      id: iterId,
      name: 'baseline',
      parent: null,
      promoted: false,
      suite: opts.suite,
      hypothesis: 'Initial AE baseline before optimization',
      targetArm: opts.arm,
      score,
      rawMetrics,
    }, null, 2), 'utf8');
    const history = [{ id: iterId, name: 'baseline', promoted: false, score, rawMetrics, hypothesis: 'Initial baseline' }];
    const frontier = {
      schema: 'meta-harness-frontier-v1',
      settings,
      trialIds,
      promptDigests,
      suite: opts.suite,
      targetArm: opts.arm,
      weights: DEFAULT_WEIGHTS,
      minDelta: opts.minDelta,
      current: iterId,
      currentRawMetrics: rawMetrics,
      paretoFrontier: computeParetoFrontier(history),
      history,
    };
    fs.writeFileSync(frontierPath, JSON.stringify(frontier, null, 2), 'utf8');
    writeHistoryDigest(opts.study, frontier);
    console.log(JSON.stringify({ status: 'initialized', frontier: iterId, score, rawMetrics }, null, 2));
    return;
  }

  if (opts.command === 'evaluate') {
    if (!opts.pending) throw new Error('--pending <pending_eval.json> is required');
    const frontier = JSON.parse(fs.readFileSync(frontierPath, 'utf8'));
    if (!Array.isArray(frontier.promptDigests)) throw new Error('Missing baseline prompt digests. Initialize a new study.');
    if (!frontier.settings || !Array.isArray(frontier.trialIds)) {
      throw new Error('Missing baseline settings or trials. Initialize a new study.');
    }
    const baseline = Object.fromEntries(comparisonKeys.map(key => [key, frontier.settings[key]]));
    const candidate = parseArgs(process.argv.slice(2), baseline);
    const settings = comparisonSettings(candidate);
    for (const key of comparisonKeys) {
      if (settings[key] !== baseline[key]) throw new Error(`Candidate ${key} differs from the baseline`);
    }
    const pending = JSON.parse(fs.readFileSync(opts.pending, 'utf8'));
    validatePendingEval(pending);

    const diffText = readGitDiff();
    const leakage = auditLeakage({
      diffText,
      proposerTranscript: pending.observed || '',
      heldoutCaseIds: HELDOUT_CASES.map(c => c.id),
      devCaseIds: DEV_CASES.map(c => c.id),
    });
    if (!leakage.passed) {
      throw new Error(`Leakage audit failed: ${JSON.stringify(leakage.findings)}`);
    }

    if (!opts.skipSmoke) {
      const smoke = runSmokeGate();
      if (!smoke.passed) {
        throw new Error(`Smoke gate failed (${smoke.command}): ${smoke.output}`);
      }
    }

    const nextNum = frontier.history.length;
    const iterId = `iter-${String(nextNum).padStart(3, '0')}-${pending.name}`;
    const iterDir = path.join(itersDir, iterId);
    fs.mkdirSync(iterDir, { recursive: true });
    fs.writeFileSync(path.join(iterDir, 'pending_eval.json'), JSON.stringify(pending, null, 2), 'utf8');
    fs.writeFileSync(path.join(iterDir, 'candidate.diff'), diffText, 'utf8');

    const evalOut = path.join(iterDir, 'eval');
    const results = await dispatchEvalSuite(candidate, evalOut);

    const { rawMetrics, trialIds, promptDigests } = targetResults(results, candidate, evalOut);
    if (JSON.stringify(trialIds) !== JSON.stringify(frontier.trialIds)) {
      throw new Error('Candidate trial IDs differ from the baseline. Compare matched tasks and repeats.');
    }
    if (JSON.stringify(promptDigests) !== JSON.stringify(frontier.promptDigests)) {
      throw new Error('Candidate prompts differ from the baseline. Initialize a new study.');
    }
    const decision = evaluatePromotion({
      incumbentRawMetrics: frontier.currentRawMetrics,
      challengerRawMetrics: rawMetrics,
      weights: frontier.weights || DEFAULT_WEIGHTS,
      minDelta: frontier.minDelta ?? opts.minDelta,
    });

    fs.writeFileSync(path.join(iterDir, 'meta.json'), JSON.stringify({
      id: iterId,
      name: pending.name,
      parent: frontier.current,
      promoted: decision.promoted,
      hypothesis: pending.hypothesis,
      changes: pending.changes,
      decision,
      rawMetrics,
    }, null, 2), 'utf8');

    if (decision.promoted) {
      frontier.current = iterId;
      frontier.currentRawMetrics = rawMetrics;
    }
    frontier.history.push({
      id: iterId,
      name: pending.name,
      promoted: decision.promoted,
      score: decision.challengerScore,
      rawMetrics,
      hypothesis: pending.hypothesis,
    });
    frontier.paretoFrontier = computeParetoFrontier(frontier.history);
    fs.writeFileSync(frontierPath, JSON.stringify(frontier, null, 2), 'utf8');
    writeHistoryDigest(opts.study, frontier);
    console.log(JSON.stringify({ status: 'evaluated', id: iterId, decision }, null, 2));
    return;
  }

  throw new Error(`Unknown loop subcommand: ${opts.command} (use init|evaluate)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
