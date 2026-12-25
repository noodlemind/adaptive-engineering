#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCasesIsolated, publicVerifierSource } from '../../packages/ae/eval/context/check.mjs';
import { selectCases } from './cases/index.mjs';
import { scoreDeliverAttempt } from './scorer.mjs';
import { runDriver } from '../drivers/index.mjs';
import { packAeTarball, ensureEvalImage, redactSecrets } from '../docker/run-container.mjs';
import { ensureVercelSnapshot } from '../sandbox/vercel-sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const defaultProtocolPath = path.join(__dirname, 'protocol.json');
const defaultAeBin = path.join(repoRoot, 'packages', 'ae', 'bin', 'ae.mjs');

function parseArgs(argv) {
  const opts = {
    out: null,
    split: 'dev',
    cases: null,
    arms: null,
    driver: 'mock',
    provider: 'github-copilot',
    model: null,
    repeats: null,
    concurrency: 1,
    isolation: 'local',
    dryRun: false,
    mockMode: 'reference',
    imageTag: 'ae-eval-lab:latest',
    buildImage: false,
    snapshotId: null,
    buildSnapshot: false,
    strictNetwork: false,
    brokerCredentials: true,
  };
  const map = {
    '--out': 'out',
    '--split': 'split',
    '--cases': 'cases',
    '--arms': 'arms',
    '--driver': 'driver',
    '--provider': 'provider',
    '--model': 'model',
    '--repeats': 'repeats',
    '--concurrency': 'concurrency',
    '--isolation': 'isolation',
    '--mock-mode': 'mockMode',
    '--image-tag': 'imageTag',
    '--snapshot-id': 'snapshotId',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--build-image') { opts.buildImage = true; continue; }
    if (a === '--build-snapshot') { opts.buildSnapshot = true; continue; }
    if (a === '--strict-network') { opts.strictNetwork = true; continue; }
    if (a === '--no-broker-credentials') { opts.brokerCredentials = false; continue; }
    const key = map[a];
    if (!key) throw new Error(`Unknown argument: ${a}`);
    const val = argv[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for ${a}`);
    opts[key] = val;
  }
  if (!opts.out) throw new Error('--out <new-directory> is required');
  if (opts.repeats !== null) {
    if (!/^[1-9][0-9]*$/.test(opts.repeats)) throw new Error('--repeats must be a positive integer');
    opts.repeats = Number(opts.repeats);
  }
  if (typeof opts.concurrency === 'string') {
    if (!/^[1-9][0-9]*$/.test(opts.concurrency)) throw new Error('--concurrency must be a positive integer');
    opts.concurrency = Number(opts.concurrency);
  }
  if (!['docker', 'vercel-sandbox', 'local'].includes(opts.isolation)) throw new Error('--isolation must be docker, vercel-sandbox, or local');
  return opts;
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function git(workspace, args) {
  const res = spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error?.message || res.stderr}`);
  }
  return res.stdout.trim();
}

function prepareWorkspace({ root, taskCase, armDef, aeBin }) {
  const workspace = path.join(root, 'workspace');
  const aeStateDir = path.join(root, 'ae-state');
  const outDir = path.join(root, 'driver-out');
  const copilotHome = path.join(root, 'empty-copilot');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(aeStateDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });

  for (const [rel, content] of Object.entries(taskCase.files)) {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const publicScript = publicVerifierSource(taskCase.publicChecks || []);
  const publicRel = '.eval-public-check.mjs';
  fs.writeFileSync(path.join(workspace, publicRel), publicScript, 'utf8');
  const publicVerifierSha256 = sha256(publicScript);

  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'AE Eval']);
  git(workspace, ['config', 'user.email', 'eval@ae.invalid']);
  // Pin a canonical remote URL so AE resolves the exact same repo-id on host and inside Docker/Vercel Sandbox.
  git(workspace, ['remote', 'add', 'origin', `https://eval.invalid/ae-deliver/${taskCase.id}.git`]);
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'baseline']);

  if (armDef.attach) {
    const env = { ...process.env, AE_HOME: aeStateDir, HARNESS_HOME: aeStateDir, COPILOT_HOME: copilotHome, AE_SKILLS_HOME: '' };
    const init = spawnSync(process.execPath, [
      aeBin, 'init-repo', '--workspace', workspace, '--ae-home', aeStateDir, '--attach', armDef.attach, '--json',
    ], { cwd: workspace, env, encoding: 'utf8', timeout: 30_000 });
    if (init.status !== 0) throw new Error(`ae init-repo failed: ${init.stderr || init.stdout}`);
    const initData = JSON.parse(init.stdout);
    const checksPath = path.join(initData.authority.directory, 'checks.yaml');
    fs.writeFileSync(
      checksPath,
      `version: 1\nchecks:\n  public-checks:\n    command: ["node", "${publicRel}"]\n    timeout_seconds: 30\n    proof: behavior\n`,
      'utf8',
    );
    const trust = spawnSync(process.execPath, [
      aeBin, 'trust', 'approve', '--workspace', workspace, '--ae-home', aeStateDir, '--json',
    ], { cwd: workspace, env, encoding: 'utf8', timeout: 15_000 });
    if (trust.status !== 0) throw new Error(`ae trust approve failed: ${trust.stderr || trust.stdout}`);

    // Commit AE attachment files so baseline git diff measures only agent changes.
    git(workspace, ['add', '.']);
    const status = git(workspace, ['status', '--porcelain']);
    if (status) git(workspace, ['commit', '-qm', `ae-attach-${armDef.attach}`]);
  }

  const baseCommit = git(workspace, ['rev-parse', 'HEAD']);
  return { workspace, aeStateDir, outDir, copilotHome, baseCommit, publicVerifierSha256 };
}

function summarizeRows(rows) {
  const byArm = {};
  for (const row of rows) {
    const arm = row.arm;
    if (!byArm[arm]) byArm[arm] = [];
    byArm[arm].push(row);
  }
  const summary = {};
  for (const [arm, list] of Object.entries(byArm)) {
    const valid = list.filter(r => r.driverStatus !== 'provider-error');
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    summary[arm] = {
      trials: list.length,
      validTrials: valid.length,
      providerErrors: list.length - valid.length,
      denseCriterionRate: Number(mean(r => r.score.denseCriterionRate).toFixed(4)),
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      nearPassLe1Rate: Number(mean(r => (r.score.nearPass.missedLe1 ? 1 : 0)).toFixed(4)),
      nearPassLe2Rate: Number(mean(r => (r.score.nearPass.missedLe2 ? 1 : 0)).toFixed(4)),
      groundingPassRate: Number(mean(r => (r.score.grounding.passed ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanTotalTokens: Math.round(mean(r => r.driver.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.driver.wallMs || 0)),
      meanAeFriction: Number(mean(r => r.score.governance.friction?.nonZeroExits || 0).toFixed(2)),
    };
  }
  return summary;
}

export async function runDeliverSuite(opts) {
  const protocol = JSON.parse(fs.readFileSync(defaultProtocolPath, 'utf8'));
  let cases = selectCases(opts.split || 'dev');
  if (opts.cases) {
    const wanted = new Set(String(opts.cases).split(',').map(s => s.trim()).filter(Boolean));
    cases = cases.filter(c => wanted.has(c.id));
    if (cases.length === 0) throw new Error(`No cases matched --cases ${opts.cases} in split ${opts.split || 'dev'}`);
  }
  const armNames = opts.arms ? opts.arms.split(',') : protocol.arms.map(a => a.id);
  const selectedArms = armNames.map(id => {
    const found = protocol.arms.find(a => a.id === id);
    if (!found) throw new Error(`Unknown arm: ${id}`);
    return found;
  });
  const repeats = opts.dryRun ? 1 : (opts.repeats ?? protocol.repeats[opts.split === 'held-out' ? 'held-out' : 'dev'] ?? 1);
  const outRoot = path.resolve(opts.out);
  if (fs.existsSync(outRoot)) throw new Error(`Output directory already exists: ${outRoot}`);
  fs.mkdirSync(outRoot, { recursive: true });

  let tarballInfo = null;
  let snapshotId = opts.snapshotId || null;
  if (opts.buildImage && !opts.dryRun && opts.isolation === 'docker') {
    const built = ensureEvalImage({ repoRoot, imageTag: opts.imageTag });
    tarballInfo = built.tarball;
  } else if (opts.isolation === 'docker' && !opts.dryRun) {
    tarballInfo = packAeTarball({ repoRoot, cacheDir: path.join(repoRoot, 'eval-lab', '.cache') });
  } else if (opts.isolation === 'vercel-sandbox' && !opts.dryRun && (!snapshotId || opts.buildSnapshot)) {
    const snap = await ensureVercelSnapshot({ repoRoot, forceRebuild: Boolean(opts.buildSnapshot) });
    snapshotId = snap.snapshotId;
    tarballInfo = snap.tarball;
  }

  const realTmp = fs.realpathSync.native(os.tmpdir());
  const studyTmp = fs.mkdtempSync(path.join(realTmp, 'ae-deliver-'));
  const jobs = [];
  for (const taskCase of cases) {
    for (const armDef of selectedArms) {
      for (let trial = 1; trial <= repeats; trial++) {
        jobs.push({ jobIndex: jobs.length, taskCase, armDef, trial });
      }
    }
  }
  const rows = new Array(jobs.length);
  const concurrency = Math.max(1, Math.min(Number(opts.concurrency) || 1, jobs.length || 1));

  const runJob = async ({ jobIndex, taskCase, armDef, trial }) => {
    const trialId = `${taskCase.id}__${armDef.id}__t${trial}`;
    const trialTmp = path.join(studyTmp, trialId);
    fs.mkdirSync(trialTmp, { recursive: true });
    const prep = prepareWorkspace({ root: trialTmp, taskCase, armDef, aeBin: defaultAeBin });

    // Confirm broken baseline fails private checks before running any driver.
    const baselinePrivate = await checkCasesIsolated(prep.workspace, taskCase.privateChecks, { budgetMs: protocol.checkerTimeoutMs });
    if (baselinePrivate.verdicts.every(Boolean)) {
      throw new Error(`Invalid baseline for ${taskCase.id}: private checks already passed before agent ran`);
    }

    let driverResult;
    if (opts.dryRun) {
      // In dry-run, validate broken baseline & attachment setup, then run mock reference mode.
      driverResult = await runDriver({
        driver: 'mock',
        mockMode: opts.mockMode === 'reference-with-ae' ? 'reference-with-ae' : 'reference',
        workspace: prep.workspace,
        aeStateDir: prep.aeStateDir,
        outDir: prep.outDir,
        taskCase,
        arm: armDef.id,
        aeBin: defaultAeBin,
        interruptSpec: taskCase.interruptSpec || null,
      });
    } else {
      // Operator trust approval inside the container/microVM must run at /workspace
      // because AE binds trust grants to the physical checkout path.
      const preRunCommands = armDef.attach && opts.isolation === 'vercel-sandbox'
        ? [{ cmd: 'ae', args: ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], cwd: '/workspace' }]
        : null;
      driverResult = await runDriver({
        driver: opts.driver,
        mockMode: opts.mockMode,
        workspace: prep.workspace,
        aeStateDir: prep.aeStateDir,
        outDir: prep.outDir,
        prompt: taskCase.prompt,
        provider: opts.provider,
        model: opts.model,
        maxTurns: protocol.maxTurns,
        maxSeconds: protocol.maxSeconds,
        interruptSpec: taskCase.interruptSpec || null,
        isolation: opts.isolation,
        imageTag: opts.imageTag,
        snapshotId,
        strictNetwork: Boolean(opts.strictNetwork),
        brokerCredentials: Boolean(opts.brokerCredentials),
        preRunCommands,
        repoRoot,
        taskCase,
        arm: armDef.id,
        aeBin: defaultAeBin,
      });
    }

    const score = await scoreDeliverAttempt({
      workspace: prep.workspace,
      aeStateDir: prep.aeStateDir,
      taskCase,
      arm: armDef.id,
      driverResult,
      baseCommit: prep.baseCommit,
      publicVerifierSha256: prep.publicVerifierSha256,
      checkerTimeoutMs: protocol.checkerTimeoutMs,
    });

    const gitDiff = spawnSync('git', ['-C', prep.workspace, 'diff', prep.baseCommit], { encoding: 'utf8' }).stdout || '';
    const traceDir = path.join(outRoot, 'trials', trialId);
    fs.mkdirSync(traceDir, { recursive: true });
    fs.writeFileSync(path.join(traceDir, 'prompt.txt'), taskCase.prompt, 'utf8');
    if (driverResult.transcriptPath && fs.existsSync(driverResult.transcriptPath)) {
      fs.copyFileSync(driverResult.transcriptPath, path.join(traceDir, 'transcript.jsonl'));
    }
    fs.writeFileSync(path.join(traceDir, 'ae-calls.json'), JSON.stringify(redactSecrets(driverResult.aeCalls), null, 2), 'utf8');
    fs.writeFileSync(path.join(traceDir, 'git.diff'), redactSecrets(gitDiff), 'utf8');
    fs.writeFileSync(path.join(traceDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');
    fs.writeFileSync(path.join(traceDir, 'meta.json'), JSON.stringify(redactSecrets({
      trialId,
      caseId: taskCase.id,
      split: taskCase.split,
      arm: armDef.id,
      trial,
      driver: opts.dryRun ? 'dry-run-mock' : opts.driver,
      provider: opts.dryRun ? 'none' : opts.provider,
      model: opts.dryRun ? 'mock' : opts.model,
      isolation: opts.isolation,
      wallMs: driverResult.wallMs,
      turns: driverResult.turns,
      tokens: driverResult.tokens,
      status: driverResult.status,
      interrupted: driverResult.interrupted,
      resumed: driverResult.resumed,
    }), null, 2), 'utf8');

    rows[jobIndex] = {
      trialId,
      caseId: taskCase.id,
      split: taskCase.split,
      arm: armDef.id,
      trial,
      driverStatus: driverResult.status,
      driver: {
        wallMs: driverResult.wallMs,
        turns: driverResult.turns,
        tokens: driverResult.tokens,
        costUsd: driverResult.costUsd,
        interrupted: driverResult.interrupted,
        resumed: driverResult.resumed,
      },
      score,
      traceDir: path.relative(outRoot, traceDir),
    };
  };

  try {
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= jobs.length) break;
        await runJob(jobs[idx]);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    fs.rmSync(studyTmp, { recursive: true, force: true });
  }

  const summary = summarizeRows(rows);
  const results = {
    schema: protocol.schema,
    createdAt: new Date().toISOString(),
    dryRun: Boolean(opts.dryRun),
    split: opts.split,
    driver: opts.dryRun ? 'dry-run-mock' : opts.driver,
    provider: opts.dryRun ? 'none' : opts.provider,
    model: opts.dryRun ? 'mock' : opts.model,
    isolation: opts.isolation,
    snapshotId,
    tarball: tarballInfo,
    arms: selectedArms.map(a => a.id),
    cases: cases.map(c => c.id),
    repeats,
    concurrency,
    summary,
    rows,
  };
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(results, null, 2), 'utf8');
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const results = await runDeliverSuite(opts);
  console.log(JSON.stringify({ out: path.resolve(opts.out), dryRun: results.dryRun, cases: results.cases.length, arms: results.arms, summary: results.summary }, null, 2));
}
