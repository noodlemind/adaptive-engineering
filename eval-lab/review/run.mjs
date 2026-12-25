#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateCases, scoreArm } from '../../packages/ae/eval/review/score.mjs';
import { runDriver } from '../drivers/index.mjs';
import { ensureVercelSnapshot } from '../sandbox/vercel-sandbox.mjs';
import { packAeTarball, ensureEvalImage, redactSecrets } from '../docker/run-container.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const casesPath = path.join(repoRoot, 'packages', 'ae', 'eval', 'review', 'cases.json');
const protocolPath = path.join(repoRoot, 'packages', 'ae', 'eval', 'review', 'protocol.json');
const defaultAeBin = path.join(repoRoot, 'packages', 'ae', 'bin', 'ae.mjs');

const ARMS = [
  { id: 'bare', attach: null, description: 'Neutral review without AE.' },
  { id: 'ae-review', attach: 'both', description: 'AE-attached review using prepare/flow-tracing/assemble.' },
];

function parseArgs(argv) {
  const opts = {
    out: null,
    split: 'development',
    cases: null,
    arms: 'bare,ae-review',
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
    maxSeconds: 360,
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

function git(cwd, args, opts = {}) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error?.message || res.stderr}`);
  }
  return res.stdout;
}

function extractCommitArchive(sourceRepo, sha, targetDir) {
  const tarPath = path.join(os.tmpdir(), `ae-rev-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tar`);
  try {
    const arch = spawnSync('git', ['archive', '--format=tar', `-o`, tarPath, sha], { cwd: sourceRepo, encoding: 'utf8' });
    if (arch.error || arch.status !== 0) {
      throw new Error(`git archive ${sha} failed: ${arch.error?.message || arch.stderr}`);
    }
    const untar = spawnSync('tar', ['-xf', tarPath, '-C', targetDir], { encoding: 'utf8' });
    if (untar.error || untar.status !== 0) {
      throw new Error(`tar extract ${sha} failed: ${untar.error?.message || untar.stderr}`);
    }
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
}

function clearWorktreePreserving(dir, preserveSet) {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === '.git' || preserveSet.has(entry)) continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

export function materializeTwoCommitReviewRepo({ sourceRepo = repoRoot, root, reviewCase, armDef, aeBin = defaultAeBin }) {
  const workspace = path.join(root, 'workspace');
  const aeStateDir = path.join(root, 'ae-state');
  const outDir = path.join(root, 'driver-out');
  const copilotHome = path.join(root, 'empty-copilot');
  for (const d of [workspace, aeStateDir, outDir, copilotHome]) fs.mkdirSync(d, { recursive: true });

  // Build base commit with ZERO future commits or PR threads from sourceRepo.
  extractCommitArchive(sourceRepo, reviewCase.base, workspace);
  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'user.name', 'AE Review Eval']);
  git(workspace, ['config', 'user.email', 'eval@ae.invalid']);
  git(workspace, ['config', 'gc.auto', '0']);
  git(workspace, ['remote', 'add', 'origin', `https://eval.invalid/ae-review/${reviewCase.id}.git`]);

  const preservedTopLevel = new Set();
  const savedAttached = [];
  if (armDef.attach) {
    const env = { ...process.env, AE_HOME: aeStateDir, HARNESS_HOME: aeStateDir, COPILOT_HOME: copilotHome, AE_SKILLS_HOME: '' };
    const init = spawnSync(process.execPath, [
      aeBin, 'init-repo', '--workspace', workspace, '--ae-home', aeStateDir, '--attach', armDef.attach, '--json',
    ], { cwd: workspace, env, encoding: 'utf8', timeout: 30_000 });
    if (init.status !== 0) throw new Error(`ae init-repo failed: ${init.stderr || init.stdout}`);
    const trust = spawnSync(process.execPath, [
      aeBin, 'trust', 'approve', '--workspace', workspace, '--ae-home', aeStateDir, '--json',
    ], { cwd: workspace, env, encoding: 'utf8', timeout: 15_000 });
    if (trust.status !== 0) throw new Error(`ae trust approve failed: ${trust.stderr || trust.stdout}`);

    // Snapshot AE attachment files so overlaying head keeps HEAD~1..HEAD strictly equal to the PR diff.
    const statusLines = git(workspace, ['status', '--porcelain']).split('\n').filter(Boolean);
    for (const line of statusLines) {
      const rel = line.slice(3).trim();
      if (!rel) continue;
      const full = path.join(workspace, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        savedAttached.push({ rel, content: fs.readFileSync(full) });
      }
      const top = rel.split('/')[0];
      if (top) preservedTopLevel.add(top);
    }
  }

  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-qm', 'base']);

  // Overlay head commit cleanly, then restore any AE attachment files untouched.
  clearWorktreePreserving(workspace, preservedTopLevel);
  extractCommitArchive(sourceRepo, reviewCase.head, workspace);
  for (const item of savedAttached) {
    const dest = path.join(workspace, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, item.content);
  }
  git(workspace, ['add', '-A']);
  git(workspace, ['commit', '-qm', 'head', '--allow-empty']);

  const commitCount = Number(git(workspace, ['rev-list', '--count', 'HEAD']).trim());
  if (commitCount !== 2) throw new Error(`Expected 2 commits in review repo, got ${commitCount}`);

  return { workspace, aeStateDir, outDir, copilotHome };
}

function buildReviewPrompt(reviewCase, armDef) {
  const base = [
    `Perform a read-only code review of the pull request diff \`git diff HEAD~1..HEAD\`.`,
    `PR Intent: ${reviewCase.intent}`,
    `Do NOT modify any source files in the repository.`,
    `Report only real, concrete defects introduced or exposed by the diff — avoid style nitpicks.`,
    `Each finding must include: \`file\` (repo-relative path), \`line\` (1-based integer line number in the HEAD file), \`severity\` (\`P1\`, \`P2\`, or \`P3\`), \`confidence\` (0..1), \`title\`, \`description\`, \`suggested_fix\`, \`autofix_class\` (\`manual\`|\`gated_auto\`|\`advisory\`|\`safe_auto\`), and \`evidence\` (non-empty string array).`,
    `If no real defects exist, return an empty \`findings\` array.`,
    `Write the final JSON object \`{ "findings": [...] }\` to \`review-output.json\` in the repository root.`,
  ];
  if (armDef.attach) {
    base.push(
      '',
      'Use Adaptive Engineering (AE) code review workflow:',
      '1. Run `ae review prepare --base HEAD~1 --compact --json` and inspect its `assembleTemplate` and `flowLedgerRules`.',
      '2. Read `ae get --reference skills/code-review/references/flow-tracing.md --json` (and `skills/code-review/references/findings-schema.md` if needed).',
      '3. Trace the positive flow and all 7 negative flow classes (`malformed-input`, `boundary`, `dependency-failure`, `concurrency`, `old-state`, `abuse`, `cross-boundary`) through `git diff HEAD~1..HEAD` and the surrounding files.',
      '4. Run `ae review assemble --packet <id> --compact --file - --json` with your structured findings and flow ledger.',
      '5. Write the assembled `{ "findings": [...] }` JSON (matching the exact `findings` returned by `ae review assemble`) to `review-output.json` in the repo root.',
    );
  }
  return base.join('\n');
}

function parseReviewOutput(workspace, finalMessage = '') {
  const outPath = path.join(workspace, 'review-output.json');
  if (fs.existsSync(outPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      const findings = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : [];
      return { record: { findings }, source: 'file', fallbackParsed: false };
    } catch { /* fall through */ }
  }
  // Fallback: extract last fenced JSON block or JSON object with findings.
  const blocks = [...String(finalMessage || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1].trim());
  for (let i = blocks.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(blocks[i]);
      if (Array.isArray(parsed?.findings)) return { record: { findings: parsed.findings }, source: 'final-message-block', fallbackParsed: true };
    } catch { /* keep trying */ }
  }
  return { record: { findings: [] }, source: 'missing', fallbackParsed: true };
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

export async function runReviewSuite(opts) {
  const casesFile = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  const protocol = JSON.parse(fs.readFileSync(protocolPath, 'utf8'));
  const problems = validateCases(casesFile);
  if (problems.length) throw new Error(`Invalid review cases: ${problems.join('; ')}`);

  let cases = casesFile.cases.filter(c => opts.split === 'all' || c.split === opts.split);
  if (opts.cases) {
    const wanted = new Set(opts.cases.split(',').map(s => s.trim()).filter(Boolean));
    cases = cases.filter(c => wanted.has(c.id));
  }
  if (!cases.length) throw new Error(`No review cases matched split=${opts.split}`);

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
  for (const reviewCase of cases) {
    for (const armDef of selectedArms) {
      for (let t = 1; t <= opts.repeats; t++) {
        jobs.push({ reviewCase, armDef, repeat: t, trialId: `${reviewCase.id}__${armDef.id}__t${t}` });
      }
    }
  }

  const realTmp = fs.realpathSync.native(os.tmpdir());
  const rows = await runWithConcurrency(jobs, opts.dryRun ? 1 : opts.concurrency, async job => {
    const { reviewCase, armDef, repeat, trialId } = job;
    const trialDir = path.join(outRoot, 'trials', trialId);
    fs.mkdirSync(trialDir, { recursive: true });
    const tempRoot = fs.mkdtempSync(path.join(realTmp, `ae-rev-trial-`));
    try {
      const prep = materializeTwoCommitReviewRepo({ root: tempRoot, reviewCase, armDef });
      const prompt = buildReviewPrompt(reviewCase, armDef);
      fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');

      if (opts.dryRun) {
        return {
          trialId,
          caseId: reviewCase.id,
          arm: armDef.id,
          repeat,
          driverStatus: 'dry-run',
          driver: { status: 'dry-run', turns: 0, wallMs: 0, tokens: { total: 0 }, aeCalls: [] },
          record: { findings: [] },
          outputSource: 'dry-run',
          fallbackParsed: false,
          aeFriction: 0,
        };
      }

      const preRunCommands = armDef.attach ? [{
        cmd: 'ae',
        args: ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'],
        cwd: '/workspace',
      }] : null;

      let driverRes;
      if (opts.driver === 'mock') {
        const mockFindings = reviewCase.defects.slice(0, armDef.attach ? reviewCase.defects.length : 1).map(d => ({
          file: d.file,
          line: d.line,
          severity: 'P2',
          confidence: 0.85,
          title: d.summary.slice(0, 60),
          description: d.summary,
          suggested_fix: 'Fix defect',
          autofix_class: 'manual',
          evidence: [`${d.file}:${d.line}`],
        }));
        fs.writeFileSync(path.join(prep.workspace, 'review-output.json'), JSON.stringify({ findings: mockFindings }, null, 2));
        driverRes = { status: 'ok', turns: 2, wallMs: 5, tokens: { input: 10, output: 10, total: 20 }, aeCalls: [], finalMessage: '', transcriptRaw: '' };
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

      const parsed = parseReviewOutput(prep.workspace, driverRes.finalMessage);
      const aeFriction = (driverRes.aeCalls || []).filter(c => c.exitCode && c.exitCode !== 0).length;
      fs.writeFileSync(path.join(trialDir, 'record.json'), JSON.stringify(parsed.record, null, 2));
      fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(driverRes.aeCalls || [], null, 2));
      if (driverRes.transcriptRaw) fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(driverRes.transcriptRaw));

      return {
        trialId,
        caseId: reviewCase.id,
        arm: armDef.id,
        repeat,
        driverStatus: driverRes.status,
        driver: {
          status: driverRes.status,
          turns: driverRes.turns || 0,
          wallMs: driverRes.wallMs || 0,
          tokens: driverRes.tokens || { total: 0 },
          aeCallCount: (driverRes.aeCalls || []).length,
        },
        record: parsed.record,
        outputSource: parsed.source,
        fallbackParsed: parsed.fallbackParsed,
        aeFriction,
      };
    } finally {
      spawnSync('chmod', ['-R', 'u+w', tempRoot]);
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // Score every arm using AE's frozen scoreArm (averaging across repeats when repeats > 1).
  const summary = {};
  for (const armDef of selectedArms) {
    const armRows = rows.filter(r => r.arm === armDef.id);
    const valid = armRows.filter(r => r.driverStatus !== 'provider-error');
    const repeatScores = [];
    for (let t = 1; t <= opts.repeats; t++) {
      const records = Object.fromEntries(cases.map(c => {
        const match = valid.find(r => r.caseId === c.id && r.repeat === t);
        return [c.id, match ? match.record : null];
      }));
      repeatScores.push(scoreArm({ cases, records, protocol }));
    }
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    const rMean = fn => repeatScores.reduce((s, x) => s + (fn(x) ?? 0), 0) / (repeatScores.length || 1);
    summary[armDef.id] = {
      trials: armRows.length,
      validTrials: valid.length,
      providerErrors: armRows.length - valid.length,
      recall: Number(rMean(s => s.recall).toFixed(4)),
      found: Number(rMean(s => s.found).toFixed(2)),
      expected: repeatScores[0]?.expected ?? 0,
      precisionProxy: Number(rMean(s => s.precisionProxy).toFixed(4)),
      cleanFindings: Number(rMean(s => s.cleanFindings).toFixed(2)),
      meanTotalTokens: Math.round(mean(r => r.driver.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.driver.wallMs || 0)),
      meanAeFriction: Number(mean(r => r.aeFriction || 0).toFixed(2)),
      perClassRecall: repeatScores.length === 1 ? repeatScores[0].perClassRecall : undefined,
      cases: repeatScores.length === 1 ? repeatScores[0].cases : undefined,
    };
  }

  const output = {
    schema: 'ae-review-eval-run-v1',
    out: outRoot,
    dryRun: opts.dryRun,
    split: opts.split,
    cases: cases.length,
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
  runReviewSuite(parseArgs(process.argv.slice(2)))
    .then(res => {
      console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, cases: res.cases, arms: res.arms, summary: res.summary }, null, 2));
    })
    .catch(err => {
      console.error(err?.stack || err?.message || String(err));
      process.exitCode = 1;
    });
}
