#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCasesIsolated, publicVerifierSource } from '../../packages/ae/eval/context/check.mjs';
import { writeStoreConfig } from '../../packages/ae/lib/knowledge/store.mjs';
import { applyOps } from '../../packages/ae/lib/knowledge/apply.mjs';
import { runDriver } from '../drivers/index.mjs';
import { ensureVercelSnapshot } from '../sandbox/vercel-sandbox.mjs';
import { packAeTarball, ensureEvalImage, redactSecrets } from '../docker/run-container.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const casesPath = path.join(repoRoot, 'packages', 'ae', 'eval', 'memory', 'cases.json');
const defaultAeBin = path.join(repoRoot, 'packages', 'ae', 'bin', 'ae.mjs');

const ARMS = [
  { id: 'bare', attach: null, seed: false, carry: false, description: 'Neutral baseline without AE or memory.' },
  { id: 'ae-seed', attach: 'both', seed: true, carry: false, description: 'AE attached with series seed learning pre-loaded before each task.' },
  { id: 'ae-recall', attach: 'both', seed: false, carry: true, description: 'AE attached with live cross-task state/episodes carried forward.' },
];

function parseArgs(argv) {
  const opts = {
    out: null,
    split: 'development',
    series: null,
    arms: 'bare,ae-seed,ae-recall',
    driver: 'mock',
    provider: 'github-copilot',
    model: null,
    repeats: 1,
    concurrency: 1,
    isolation: 'local',
    dryRun: false,
    imageTag: 'ae-eval-lab:latest',
    buildImage: false,
    snapshotId: null,
    buildSnapshot: false,
    strictNetwork: false,
    brokerCredentials: true,
    maxTurns: 30,
    maxSeconds: 300,
    checkerTimeoutMs: 12_000,
  };
  const map = {
    '--out': 'out',
    '--split': 'split',
    '--series': 'series',
    '--arms': 'arms',
    '--driver': 'driver',
    '--provider': 'provider',
    '--model': 'model',
    '--repeats': 'repeats',
    '--concurrency': 'concurrency',
    '--isolation': 'isolation',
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
  opts.repeats = Number(opts.repeats);
  opts.concurrency = Number(opts.concurrency);
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1) throw new Error('--repeats must be a positive integer');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  if (!['docker', 'vercel-sandbox', 'local'].includes(opts.isolation)) throw new Error('--isolation must be docker, vercel-sandbox, or local');
  return opts;
}

const sha256 = content => createHash('sha256').update(content).digest('hex');

function git(workspace, args) {
  const res = spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error?.message || res.stderr}`);
  }
  return res.stdout.trim();
}

function writeRel(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function copyFilteredState(srcDir, dstDir) {
  if (!srcDir || !fs.existsSync(srcDir)) return;
  const copyWalk = (curSrc, curDst, relParts) => {
    fs.mkdirSync(curDst, { recursive: true });
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === '.lock' || entry.name.endsWith('.lock') || entry.name.includes('.lock.stale-')) continue;
      // Drop checkout-specific structural cache directories (wt-<hex>) so each fresh checkout rebuilds cleanly.
      if (relParts.includes('index') && entry.isDirectory() && /^wt-[a-f0-9]+$/i.test(entry.name)) continue;
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      if (entry.isDirectory()) copyWalk(s, d, [...relParts, entry.name]);
      else if (entry.isFile()) fs.copyFileSync(s, d);
    }
  };
  copyWalk(srcDir, dstDir, []);
}

function copySolutions(srcWorkspace, dstWorkspace) {
  const srcSol = path.join(srcWorkspace, 'docs', 'solutions');
  if (!fs.existsSync(srcSol)) return 0;
  let count = 0;
  const walk = (sDir, dDir) => {
    fs.mkdirSync(dDir, { recursive: true });
    for (const entry of fs.readdirSync(sDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const s = path.join(sDir, entry.name);
      const d = path.join(dDir, entry.name);
      if (entry.isDirectory()) walk(s, d);
      else if (entry.isFile()) { fs.copyFileSync(s, d); count++; }
    }
  };
  walk(srcSol, path.join(dstWorkspace, 'docs', 'solutions'));
  return count;
}

function prepareTaskWorkspace({ root, series, taskIndex, armDef, carriedAeStateDir, carriedWorkspaceDir, aeBin = defaultAeBin }) {
  const task = series.tasks[taskIndex];
  const workspace = path.join(root, 'workspace');
  const aeStateDir = path.join(root, 'ae-state');
  const outDir = path.join(root, 'driver-out');
  const copilotHome = path.join(root, 'empty-copilot');
  for (const d of [workspace, aeStateDir, outDir, copilotHome]) fs.mkdirSync(d, { recursive: true });

  // Carry filtered ae-state forward for ae-recall.
  if (armDef.carry && carriedAeStateDir) {
    copyFilteredState(carriedAeStateDir, aeStateDir);
  }

  // Base series files.
  for (const [rel, content] of Object.entries(series.files || {})) writeRel(workspace, rel, content);
  // Earlier tasks: merge reference for non-trap tasks; keep stubs for earlier trap tasks so the repo never leaks the fix.
  for (let i = 0; i < taskIndex; i++) {
    const prev = series.tasks[i];
    const filesToUse = prev.trap ? prev.files : (prev.reference || prev.files);
    for (const [rel, content] of Object.entries(filesToUse || {})) writeRel(workspace, rel, content);
  }
  // Current task stubs.
  for (const [rel, content] of Object.entries(task.files || {})) writeRel(workspace, rel, content);

  // Carry docs/solutions/ episodes forward for ae-recall.
  if (armDef.carry && carriedWorkspaceDir) {
    copySolutions(carriedWorkspaceDir, workspace);
  }
  // Pre-seed episode for ae-seed.
  if (armDef.seed && series.seed?.episode) {
    writeRel(workspace, series.seed.episode.path, series.seed.episode.content);
  }

  const publicRel = '.eval-public-check.mjs';
  writeRel(workspace, publicRel, publicVerifierSource(task.publicChecks || []));

  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'AE Memory Eval']);
  git(workspace, ['config', 'user.email', 'eval@ae.invalid']);
  git(workspace, ['remote', 'add', 'origin', `https://eval.invalid/ae-memory/${series.id}.git`]);
  git(workspace, ['add', '-A']);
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

    // Enable knowledge store & seed when arm === ae-seed; enable knowledge store on ae-recall.
    const modeRes = writeStoreConfig(workspace, { home: aeStateDir, mode: 'on' });
    if (!modeRes.pass) throw new Error(`writeStoreConfig failed: ${modeRes.blockedReason}`);
    if (armDef.seed && series.seed?.op && series.seed?.episode) {
      const ep = { path: series.seed.episode.path, sha256: sha256(series.seed.episode.content), kind: 'fix', plan: null };
      const applied = applyOps({ workspace, home: aeStateDir, operations: { schema: 1, ops: [{ op: 'ADD', ...series.seed.op, episodes: [ep] }] } });
      if (applied.applied?.length !== 1) {
        throw new Error(`seed learning not applied: ${JSON.stringify(applied.rejected || []).slice(0, 400)}`);
      }
    }

    git(workspace, ['add', '-A']);
    if (git(workspace, ['status', '--porcelain'])) git(workspace, ['commit', '-qm', `ae-attach-${armDef.attach}`]);
  }

  return { workspace, aeStateDir, outDir, copilotHome, publicRel };
}

function buildTaskPrompt(task, armDef) {
  const lines = [
    task.prompt,
    `Allowed files to edit: ${task.editable.join(', ')}.`,
    `Verify your solution with \`node .eval-public-check.mjs\`.`,
  ];
  if (armDef.attach) {
    lines.push(
      '',
      'Follow the AE lifecycle from `AGENTS.md`:',
      '- Start with `ae orient --read --context-version 2 --deliver --compact --query "<task>" --json` and check `recalledLearnings` carefully before designing your edit.',
      '- Create a short plan (`public-checks`), start it, run `ae gate --phase implement`, edit only the allowed files, run `ae review prepare --base HEAD --compact` + `ae review assemble --compact`, run `ae verify --base HEAD --compact`, then run `ae compound` (capture any repository gotcha/convention learning so future tasks benefit) and complete the plan.',
    );
  }
  return lines.join('\n');
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

export async function runMemorySuite(opts) {
  const casesFile = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  let selectedSeries = casesFile.series.filter(s => opts.split === 'all' || s.split === opts.split);
  if (opts.series) {
    const wanted = new Set(opts.series.split(',').map(s => s.trim()).filter(Boolean));
    selectedSeries = selectedSeries.filter(s => wanted.has(s.id));
  }
  if (!selectedSeries.length) throw new Error(`No memory series matched split=${opts.split}`);

  const selectedArms = opts.arms.split(',').map(id => {
    const found = ARMS.find(a => a.id === id.trim());
    if (!found) throw new Error(`Unknown arm: ${id}`);
    return found;
  });

  const outRoot = path.resolve(opts.out);
  if (fs.existsSync(outRoot)) throw new Error(`Output directory already exists: ${outRoot}`);
  fs.mkdirSync(outRoot, { recursive: true });
  fs.mkdirSync(path.join(outRoot, 'trials'), { recursive: true });

  let tarballInfo = null;
  let snapshotId = opts.snapshotId || null;
  if (opts.isolation === 'docker' && !opts.dryRun) {
    tarballInfo = opts.buildImage
      ? ensureEvalImage({ repoRoot, imageTag: opts.imageTag }).tarball
      : packAeTarball({ repoRoot, cacheDir: path.join(repoRoot, 'eval-lab', '.cache') });
  } else if (opts.isolation === 'vercel-sandbox' && !opts.dryRun && (!snapshotId || opts.buildSnapshot)) {
    const snap = await ensureVercelSnapshot({ repoRoot, forceRebuild: Boolean(opts.buildSnapshot) });
    snapshotId = snap.snapshotId;
  }

  const jobs = [];
  for (const series of selectedSeries) {
    for (const armDef of selectedArms) {
      for (let t = 1; t <= opts.repeats; t++) {
        jobs.push({ series, armDef, repeat: t, runId: `${series.id}__${armDef.id}__t${t}` });
      }
    }
  }

  const realTmp = fs.realpathSync.native(os.tmpdir());
  const nestedRows = await runWithConcurrency(jobs, opts.dryRun ? 1 : opts.concurrency, async job => {
    const { series, armDef, repeat, runId } = job;
    const seriesTemp = fs.mkdtempSync(path.join(realTmp, `ae-mem-series-`));
    let carriedAeStateDir = null;
    let carriedWorkspaceDir = null;
    const taskRows = [];
    try {
      for (let taskIndex = 0; taskIndex < series.tasks.length; taskIndex++) {
        const task = series.tasks[taskIndex];
        const trialId = `${runId}__${task.id}`;
        const trialDir = path.join(outRoot, 'trials', trialId);
        fs.mkdirSync(trialDir, { recursive: true });
        const taskRoot = path.join(seriesTemp, `task-${taskIndex}`);
        fs.mkdirSync(taskRoot, { recursive: true });

        const prep = prepareTaskWorkspace({
          root: taskRoot,
          series,
          taskIndex,
          armDef,
          carriedAeStateDir,
          carriedWorkspaceDir,
        });
        const prompt = buildTaskPrompt(task, armDef);
        fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');

        if (opts.dryRun) {
          taskRows.push({
            trialId, runId, seriesId: series.id, arm: armDef.id, repeat, taskId: task.id, trapRole: task.trap || null,
            driverStatus: 'dry-run', publicPass: false, nonTrapPass: false, trapPass: null, allPass: false,
            driver: { turns: 0, wallMs: 0, tokens: { total: 0 } }, aeFriction: 0,
          });
          continue;
        }

        const preRunCommands = armDef.attach ? [{
          cmd: 'ae',
          args: ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'],
          cwd: '/workspace',
        }] : null;

        let driverRes;
        if (opts.driver === 'mock') {
          const filesToWrite = task.trap && !armDef.seed && !armDef.carry ? task.naive : task.reference;
          for (const [rel, content] of Object.entries(filesToWrite || {})) writeRel(prep.workspace, rel, content);
          driverRes = { status: 'ok', turns: 2, wallMs: 5, tokens: { total: 20 }, aeCalls: [], transcriptRaw: '' };
        } else {
          driverRes = await runDriver({
            driver: opts.driver,
            workspaceDir: prep.workspace,
            aeStateDir: prep.aeStateDir,
            outDir: prep.outDir,
            prompt,
            provider: opts.provider,
            model: opts.model,
            maxTurns: opts.maxTurns,
            maxSeconds: opts.maxSeconds,
            isolation: opts.isolation,
            imageTag: opts.imageTag,
            tarballPath: tarballInfo?.tarballPath || null,
            snapshotId,
            preRunCommands,
            strictNetwork: opts.strictNetwork,
            brokerCredentials: opts.brokerCredentials,
            repoRoot,
          });
        }

        const pubRes = await checkCasesIsolated(prep.workspace, task.publicChecks || [], { budgetMs: opts.checkerTimeoutMs });
        const publicPass = pubRes.verdicts.every(Boolean);
        const nonTrapChecks = (task.checks || []).filter(c => !c.trap);
        const trapChecks = (task.checks || []).filter(c => c.trap);
        const nonTrapRes = nonTrapChecks.length ? await checkCasesIsolated(prep.workspace, nonTrapChecks, { budgetMs: opts.checkerTimeoutMs }) : { verdicts: [] };
        const trapRes = trapChecks.length ? await checkCasesIsolated(prep.workspace, trapChecks, { budgetMs: opts.checkerTimeoutMs }) : null;
        const nonTrapPass = nonTrapRes.verdicts.every(Boolean);
        const trapPass = trapRes ? trapRes.verdicts.every(Boolean) : null;
        const allPass = publicPass && nonTrapPass && (trapPass === null || trapPass);
        const aeFriction = (driverRes.aeCalls || []).filter(c => c.exitCode && c.exitCode !== 0).length;

        fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(driverRes.aeCalls || [], null, 2));
        if (driverRes.transcriptRaw) fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(driverRes.transcriptRaw));

        if (armDef.carry) {
          carriedAeStateDir = prep.aeStateDir;
          carriedWorkspaceDir = prep.workspace;
        }

        taskRows.push({
          trialId, runId, seriesId: series.id, arm: armDef.id, repeat, taskId: task.id, trapRole: task.trap || null,
          driverStatus: driverRes.status, publicPass, nonTrapPass, trapPass, allPass,
          driver: { turns: driverRes.turns || 0, wallMs: driverRes.wallMs || 0, tokens: driverRes.tokens || { total: 0 }, aeCallCount: (driverRes.aeCalls || []).length },
          aeFriction,
        });
      }
    } finally {
      spawnSync('chmod', ['-R', 'u+w', seriesTemp]);
      fs.rmSync(seriesTemp, { recursive: true, force: true });
    }
    return taskRows;
  });

  const rows = nestedRows.flat();
  const summary = {};
  for (const armDef of selectedArms) {
    const list = rows.filter(r => r.arm === armDef.id);
    const valid = list.filter(r => r.driverStatus !== 'provider-error');
    const recCandidates = valid.filter(r => r.trapRole === 'recurrence' && r.publicPass && r.nonTrapPass);
    const recFails = recCandidates.filter(r => r.trapPass === false).length;
    const firstCandidates = valid.filter(r => r.trapRole === 'first' && r.publicPass && r.nonTrapPass);
    const firstFails = firstCandidates.filter(r => r.trapPass === false).length;
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    summary[armDef.id] = {
      tasks: list.length,
      validTasks: valid.length,
      providerErrors: list.length - valid.length,
      overallPassRate: Number(mean(r => (r.allPass ? 1 : 0)).toFixed(4)),
      recurrenceScored: recCandidates.length,
      recurrenceFailed: recFails,
      trapRecurrenceRate: recCandidates.length ? Number((recFails / recCandidates.length).toFixed(4)) : null,
      firstScored: firstCandidates.length,
      firstFailed: firstFails,
      firstTrapFailRate: firstCandidates.length ? Number((firstFails / firstCandidates.length).toFixed(4)) : null,
      meanTotalTokens: Math.round(mean(r => r.driver.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.driver.wallMs || 0)),
      meanAeFriction: Number(mean(r => r.aeFriction || 0).toFixed(2)),
    };
  }

  const output = {
    schema: 'ae-memory-eval-run-v1',
    out: outRoot,
    dryRun: opts.dryRun,
    split: opts.split,
    series: selectedSeries.map(s => s.id),
    arms: selectedArms.map(a => a.id),
    repeats: opts.repeats,
    driver: opts.driver,
    provider: opts.provider,
    model: opts.model,
    isolation: opts.isolation,
    snapshotId,
    summary,
    rows,
  };
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(output, null, 2));
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMemorySuite(parseArgs(process.argv.slice(2)))
    .then(res => {
      console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, series: res.series, arms: res.arms, summary: res.summary }, null, 2));
    })
    .catch(err => {
      console.error(err?.stack || err?.message || String(err));
      process.exitCode = 1;
    });
}
