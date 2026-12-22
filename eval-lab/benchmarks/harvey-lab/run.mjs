#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildNetworkPolicy,
  checkVercelSandboxAuth,
  cmdOutput,
  ensureVercelSnapshot,
  loadVercelSandboxSdk,
} from '../../sandbox/vercel-sandbox.mjs';
import { preparePerTrialAuthCopy, redactSecrets } from '../../docker/run-container.mjs';
import { parseBenchmarkTranscript } from '../../drivers/index.mjs';
import { extractDirectoryTexts, runIndependentJudge, scoreLabVerdicts } from './judge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultTasksRoot = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'harvey-labs', 'tasks');
const defaultSplitsPath = path.join(__dirname, 'splits.json');

const ARMS = [
  { id: 'bare', attach: null, description: 'Control: neutral harness without AE.' },
  { id: 'ae-both', attach: 'both', description: 'AE attached via AGENTS.md + .mcp.json + external plugin.' },
];

function parseArgs(argv) {
  const opts = {
    out: null,
    split: 'dev',
    tasks: null,
    limit: null,
    arms: 'bare,ae-both',
    driver: 'pi',
    provider: 'github-copilot',
    model: null,
    judgeProvider: 'github-copilot',
    judgeModel: 'gpt-6-luna',
    repeats: 1,
    concurrency: 2,
    snapshotId: null,
    buildSnapshot: false,
    dryRun: false,
    brokerCredentials: true,
    maxSeconds: 480,
  };
  const map = {
    '--out': 'out',
    '--split': 'split',
    '--tasks': 'tasks',
    '--limit': 'limit',
    '--arms': 'arms',
    '--driver': 'driver',
    '--provider': 'provider',
    '--model': 'model',
    '--judge-provider': 'judgeProvider',
    '--judge-model': 'judgeModel',
    '--repeats': 'repeats',
    '--concurrency': 'concurrency',
    '--snapshot-id': 'snapshotId',
    '--max-seconds': 'maxSeconds',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--build-snapshot') { opts.buildSnapshot = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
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
  opts.maxSeconds = Number(opts.maxSeconds);
  if (opts.limit !== null) opts.limit = Number(opts.limit);
  return opts;
}

function createTarGz(sourceDir, outFile) {
  const res = spawnSync('tar', ['--exclude=._*', '-czf', outFile, '-C', sourceDir, '.'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (res.error || res.status !== 0) throw new Error(`tar failed: ${res.error?.message || res.stderr}`);
}

async function runCmd(sandbox, cmd, args, { cwd = '/workspace', env = {}, sudo = false, timeoutMs = 120_000 } = {}) {
  const res = await sandbox.runCommand({ cmd, args, cwd, env, ...(sudo ? { sudo: true } : {}), signal: AbortSignal.timeout(timeoutMs) });
  return { exitCode: res.exitCode ?? 0, stdout: await cmdOutput(res, 'stdout'), stderr: await cmdOutput(res, 'stderr') };
}

async function readRemoteBuffer(sandbox, remotePath) {
  if (typeof sandbox.readFileToBuffer === 'function') return sandbox.readFileToBuffer({ path: remotePath });
  if (typeof sandbox.readFile === 'function') {
    const stream = await sandbox.readFile({ path: remotePath });
    if (!stream) return null;
    if (Buffer.isBuffer(stream)) return stream;
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return null;
}

function buildLabPrompt(taskJson, armDef) {
  const delivs = Object.keys(taskJson.deliverables || {});
  const lines = [
    taskJson.instructions,
    '',
    'Environment:',
    '- All source matter documents are located in `documents/`.',
    `- Write ALL final deliverable(s) into \`output/\` using exact filename(s): ${delivs.join(', ') || '(see instructions)'}.`,
    '- Cite ONLY facts, dates, quotes, and numbers grounded in `documents/`. Do NOT fabricate any facts.',
    '- Python with `python-docx`, `openpyxl`, and `pypdf` is available at `/opt/venv/bin/python` if needed.',
  ];
  if (armDef.attach) {
    lines.push(
      '',
      'Use Adaptive Engineering (AE) discipline from `AGENTS.md`: orient first, create/lock a short plan covering every deliverable requirement, verify every factual claim against `documents/`, and complete cleanly.',
    );
  }
  return lines.join('\n');
}

async function runSingleLabTask({ taskMeta, armDef, opts, snapshotId, trialDir }) {
  const taskDir = path.join(defaultTasksRoot, taskMeta.relDir);
  const taskJson = JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
  const docsDir = path.join(taskDir, 'documents');

  const authCheck = checkVercelSandboxAuth({ repoRoot });
  if (!authCheck.ok) throw new Error(`Vercel Sandbox auth missing: ${authCheck.hint}`);
  const { Sandbox } = await loadVercelSandboxSdk(null);

  const useOpenRouterBroker = Boolean(
    opts.provider === 'openrouter' && process.env.OPENROUTER_API_KEY && opts.brokerCredentials,
  );
  const env = {
    AE_HOME: '/ae-state',
    HARNESS_HOME: '/ae-state',
    NO_COLOR: '1',
    VIRTUAL_ENV: '/opt/venv',
    ...(opts.provider === 'openrouter' && process.env.OPENROUTER_API_KEY
      ? { OPENROUTER_API_KEY: useOpenRouterBroker ? 'brokered-by-vercel-firewall' : process.env.OPENROUTER_API_KEY }
      : {}),
  };

  const sandboxOpts = {
    source: { type: 'snapshot', snapshotId },
    timeout: Math.max((opts.maxSeconds + 300) * 1000, 600_000),
  };
  if (useOpenRouterBroker) {
    sandboxOpts.networkPolicy = buildNetworkPolicy({
      provider: 'openrouter',
      strictNetwork: true,
      brokerCredentials: true,
      openrouterApiKey: process.env.OPENROUTER_API_KEY,
    });
  }

  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-lab-'));
  const docsTar = path.join(localTmp, 'docs.tar.gz');
  const outTar = path.join(localTmp, 'output.tar.gz');
  const outLocal = path.join(trialDir, 'output');
  const sandbox = await Sandbox.create(sandboxOpts);
  let authCleanup = null;
  try {
    createTarGz(docsDir, docsTar);
    await sandbox.writeFiles([{ path: '/tmp/lab-docs.tar.gz', content: fs.readFileSync(docsTar) }]);
    const setupCmd = [
      'set -e',
      'mkdir -p /workspace/documents /workspace/output /ae-state /eval-out/pi-session',
      'tar -xzf /tmp/lab-docs.tar.gz -C /workspace/documents && rm -f /tmp/lab-docs.tar.gz',
      'uv venv /opt/venv --python 3.10 && uv pip install --python /opt/venv/bin/python python-docx openpyxl pypdf',
    ].join('\n');
    const setupRes = await runCmd(sandbox, 'sh', ['-c', setupCmd], { cwd: '/', env, timeoutMs: 240_000 });
    if (setupRes.exitCode !== 0) {
      return { status: 'setup-error', error: redactSecrets((setupRes.stderr || setupRes.stdout).slice(-1000)) };
    }

    if (armDef.attach) {
      await runCmd(sandbox, 'sh', ['-c', 'git init -q && git config user.name Eval && git config user.email e@ae.invalid && git add -A && git commit -qm base'], { env });
      const initRes = await runCmd(sandbox, 'ae', ['init-repo', '--workspace', '/workspace', '--ae-home', '/ae-state', '--attach', armDef.attach, '--json'], { env });
      if (initRes.exitCode !== 0) {
        return { status: 'setup-error', error: `ae init-repo failed: ${redactSecrets((initRes.stderr || initRes.stdout).slice(-600))}` };
      }
      const initData = JSON.parse(initRes.stdout);
      const checkCmd = ['/opt/venv/bin/python', '-c', 'import pathlib, sys; files=[p for p in pathlib.Path("output").rglob("*") if p.is_file() and p.name!=".keep" and p.stat().st_size>0]; sys.exit(0 if files else 1)'];
      const checksYaml = `version: 1\nchecks:\n  deliverable-check:\n    command: ${JSON.stringify(checkCmd)}\n    timeout_seconds: 60\n    proof: behavior\n`;
      await sandbox.writeFiles([{ path: path.posix.join(initData.authority.directory, 'checks.yaml'), content: Buffer.from(checksYaml, 'utf8') }]);
      await runCmd(sandbox, 'ae', ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env });
      await runCmd(sandbox, 'sh', ['-c', 'git add -A && (git diff --cached --quiet || git commit -qm ae-attach)'], { env });
    }

    if (opts.provider === 'github-copilot') {
      const srcAuth = path.join(os.homedir(), '.pi', 'agent', 'auth.json');
      if (fs.existsSync(srcAuth)) {
        const tmpCopy = preparePerTrialAuthCopy(srcAuth);
        authCleanup = tmpCopy.cleanup;
        if (tmpCopy.copyPath) {
          await sandbox.writeFiles([{ path: '/tmp/pi-auth.json', content: fs.readFileSync(tmpCopy.copyPath) }]);
          await runCmd(sandbox, 'sh', ['-c', 'mkdir -p "$HOME/.pi/agent" && mv /tmp/pi-auth.json "$HOME/.pi/agent/auth.json" && chmod 600 "$HOME/.pi/agent/auth.json"'], { env });
        }
      }
    }

    const prompt = buildLabPrompt(taskJson, armDef);
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');
    const args = opts.driver === 'opencode'
      ? ['run', '--format', 'json', ...(opts.model ? ['--model', `${opts.provider}/${opts.model}`] : []), prompt]
      : ['-p', '--mode', 'json', '--session-dir', '/eval-out/pi-session', ...(opts.provider ? ['--provider', opts.provider] : []), ...(opts.model ? ['--model', opts.model] : []), prompt];
    const start = Date.now();
    const agentRes = await runCmd(sandbox, opts.driver === 'opencode' ? 'opencode' : 'pi', args, { env, timeoutMs: opts.maxSeconds * 1000 });
    const wallMs = Date.now() - start;
    const parsedDriver = parseBenchmarkTranscript(opts.driver, agentRes.stdout);
    fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(agentRes.stdout || ''), 'utf8');
    fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(parsedDriver.aeCalls || [], null, 2), 'utf8');

    const packRes = await runCmd(sandbox, 'sh', ['-c', 'tar -czf /tmp/lab-output.tar.gz -C /workspace output'], { env });
    if (packRes.exitCode === 0) {
      const buf = await readRemoteBuffer(sandbox, '/tmp/lab-output.tar.gz');
      if (buf?.length) {
        fs.writeFileSync(outTar, buf);
        fs.mkdirSync(outLocal, { recursive: true });
        spawnSync('tar', ['-xzf', outTar, '-C', trialDir]);
      }
    }

    const deliverables = extractDirectoryTexts(outLocal);
    const sources = extractDirectoryTexts(docsDir);
    const judged = runIndependentJudge({
      criteria: taskJson.criteria,
      deliverables,
      sources,
      driver: opts.driver === 'mock' ? 'mock' : 'pi',
      provider: opts.judgeProvider,
      model: opts.judgeModel,
    });
    fs.writeFileSync(path.join(trialDir, 'judge-raw.txt'), redactSecrets(`${judged.rawOutput || ''}\n${judged.stderr || ''}`.trim()), 'utf8');
    if (!judged.parseOk) {
      return {
        status: 'judge-error',
        wallMs,
        driver: { turns: parsedDriver.turns, tokens: parsedDriver.tokens, aeCallCount: parsedDriver.aeCalls.length },
        error: `judge parseOk=false exitCode=${judged.exitCode}`,
      };
    }
    const score = scoreLabVerdicts({
      criteria: taskJson.criteria,
      verdicts: judged.verdicts,
      hallucinations: judged.hallucinations,
      aeCalls: parsedDriver.aeCalls,
      armDef,
    });
    score.judgeParseOk = true;
    fs.writeFileSync(path.join(trialDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');
    return { status: 'ok', wallMs, driver: { turns: parsedDriver.turns, tokens: parsedDriver.tokens, aeCallCount: parsedDriver.aeCalls.length }, score };
  } finally {
    authCleanup?.();
    await sandbox.stop?.().catch(() => {});
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  async function pump() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: count }, () => pump()));
  return results;
}

export async function runHarveyLabSuite(opts) {
  const splits = JSON.parse(fs.readFileSync(defaultSplitsPath, 'utf8'));
  let list = splits[opts.split] || [];
  if (opts.tasks) {
    const wanted = new Set(opts.tasks.split(',').map(s => s.trim()).filter(Boolean));
    list = list.filter(t => wanted.has(t.taskId));
  }
  if (opts.limit !== null) list = list.slice(0, opts.limit);
  if (!list.length) throw new Error(`No Harvey LAB tasks matched split=${opts.split}`);

  const selectedArms = opts.arms.split(',').map(id => {
    const found = ARMS.find(a => a.id === id.trim());
    if (!found) throw new Error(`Unknown arm: ${id}`);
    return found;
  });

  const outRoot = path.resolve(opts.out);
  if (fs.existsSync(outRoot)) throw new Error(`Output directory already exists: ${outRoot}`);
  fs.mkdirSync(path.join(outRoot, 'trials'), { recursive: true });

  let snapshotId = opts.snapshotId || null;
  if (!opts.dryRun && opts.driver !== 'mock' && (!snapshotId || opts.buildSnapshot)) {
    const snap = await ensureVercelSnapshot({ repoRoot, profile: 'benchmarks', forceRebuild: Boolean(opts.buildSnapshot) });
    snapshotId = snap.snapshotId;
  }

  const jobs = [];
  for (const taskMeta of list) {
    for (const armDef of selectedArms) {
      for (let t = 1; t <= (opts.repeats || 1); t++) {
        jobs.push({ taskMeta, armDef, repeat: t, trialId: `${taskMeta.taskId}__${armDef.id}__t${t}` });
      }
    }
  }

  const rows = await runWithConcurrency(jobs, opts.dryRun ? 1 : Math.max(1, opts.concurrency || 1), async job => {
    const trialDir = path.join(outRoot, 'trials', job.trialId);
    fs.mkdirSync(trialDir, { recursive: true });
    if (opts.dryRun || opts.driver === 'mock') {
      const score = scoreLabVerdicts({ criteria: [{ id: 'C-001' }], verdicts: [{ id: 'C-001', verdict: opts.driver === 'mock' ? 'pass' : 'fail' }], hallucinations: [], aeCalls: [], armDef: job.armDef });
      return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, status: opts.dryRun ? 'dry-run' : 'ok', wallMs: 0, driver: { turns: 0, tokens: { total: 0 } }, score };
    }
    const res = await runSingleLabTask({ taskMeta: job.taskMeta, armDef: job.armDef, opts, snapshotId, trialDir });
    return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, repeat: job.repeat, ...res };
  });

  const summary = {};
  for (const armDef of selectedArms) {
    const allArm = rows.filter(r => r.arm === armDef.id);
    const sub = allArm.filter(r => r.score);
    const n = sub.length || 1;
    const mean = fn => sub.reduce((s, r) => s + fn(r), 0) / n;
    summary[armDef.id] = {
      trials: sub.length,
      setupErrors: allArm.filter(r => r.status === 'setup-error').length,
      judgeErrors: allArm.filter(r => r.status === 'judge-error').length,
      denseCriterionRate: Number(mean(r => r.score.denseCriterionRate).toFixed(4)),
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      groundingPassRate: Number(mean(r => (r.score.grounding.passed ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanMaterialHallucinations: Number(mean(r => r.score.materialHallucinations).toFixed(3)),
      meanTotalTokens: Math.round(mean(r => r.driver?.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver?.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.wallMs || 0)),
      meanFriction: Number(mean(r => r.score.governance.friction?.nonZeroExits || 0).toFixed(2)),
    };
  }

  const output = { schema: 'ae-harvey-lab-eval-run-v1', out: outRoot, dryRun: opts.dryRun, split: opts.split, snapshotId, arms: selectedArms.map(a => a.id), summary, rows };
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(output, null, 2));
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHarveyLabSuite(parseArgs(process.argv.slice(2)))
    .then(res => console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, snapshotId: res.snapshotId, summary: res.summary }, null, 2)))
    .catch(err => { console.error(err?.stack || err?.message || String(err)); process.exitCode = 1; });
}
