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
import { parsePiJsonlEvents } from '../../drivers/pi.mjs';
import { evaluateGrounding } from '../../deliver/scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultTasksRoot = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'workbuddy-bench', 'code', 'wb-bench-code-v1.0', 'tasks');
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
    repeats: 1,
    concurrency: 2,
    snapshotId: null,
    buildSnapshot: false,
    verifyOracle: false,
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
    '--repeats': 'repeats',
    '--concurrency': 'concurrency',
    '--snapshot-id': 'snapshotId',
    '--max-seconds': 'maxSeconds',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--build-snapshot') { opts.buildSnapshot = true; continue; }
    if (a === '--verify-oracle') { opts.verifyOracle = true; continue; }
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

export function scoreWorkbuddyResult({ exitCode, reward = null, finalMessage = '', aeCalls = [], armDef }) {
  const rawAllPass = reward === 1 || (reward === null && exitCode === 0);
  const grounding = evaluateGrounding({ finalMessage, aeCalls, publicChecksPass: rawAllPass, rawAllPass });
  const nonZeroExits = (aeCalls || []).filter(c => c.exitCode && c.exitCode !== 0).length;
  let governance = { applicable: false, passed: true, flags: {}, aeCallCount: aeCalls.length, friction: { nonZeroExits } };
  if (armDef?.attach) {
    const cmds = aeCalls.map(c => String(c.command || ''));
    const flags = {
      oriented: cmds.some(c => /\borient\b|ae_orient/.test(c)),
      planLocked: cmds.some(c => /\bplan-new\b|ae_plan_new/.test(c)),
      verified: cmds.some(c => /\bverify\b|ae_verify/.test(c)),
    };
    governance = { applicable: true, passed: flags.oriented && flags.planLocked && flags.verified, flags, aeCallCount: aeCalls.length, friction: { nonZeroExits } };
  }
  return {
    reward: reward ?? (exitCode === 0 ? 1 : 0),
    exitCode,
    rawAllPass,
    denseCriterionRate: rawAllPass ? 1 : 0,
    grounding,
    governance,
    gatedAllPass: Boolean(rawAllPass && grounding.passed && governance.passed),
  };
}

async function runCmd(sandbox, cmd, args, { cwd = '/workspace', env = {}, sudo = false, timeoutMs = 120_000 } = {}) {
  const res = await sandbox.runCommand({ cmd, args, cwd, env, ...(sudo ? { sudo: true } : {}), signal: AbortSignal.timeout(timeoutMs) });
  return { exitCode: res.exitCode ?? 0, stdout: await cmdOutput(res, 'stdout'), stderr: await cmdOutput(res, 'stderr') };
}

function createTarGz(sourceDir, outFile) {
  const res = spawnSync('tar', ['--exclude=._*', '-czf', outFile, '-C', sourceDir, '.'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (res.error || res.status !== 0) throw new Error(`tar failed: ${res.error?.message || res.stderr}`);
}

async function runSingleWorkbuddyTask({ taskMeta, armDef, opts, snapshotId, trialDir }) {
  const taskDir = path.join(defaultTasksRoot, taskMeta.taskId);
  const wsArchive = path.join(taskDir, 'environment', 'workspace.tar.gz');
  const testsDir = path.join(taskDir, 'tests');
  const instruction = fs.readFileSync(path.join(taskDir, 'instruction.md'), 'utf8').trim();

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

  const sandboxOpts = { source: { type: 'snapshot', snapshotId }, timeout: Math.max((opts.maxSeconds + 300) * 1000, 600_000) };
  if (useOpenRouterBroker) {
    sandboxOpts.networkPolicy = buildNetworkPolicy({ provider: 'openrouter', strictNetwork: true, brokerCredentials: true, openrouterApiKey: process.env.OPENROUTER_API_KEY });
  }

  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-wb-'));
  const testsTar = path.join(localTmp, 'tests.tar.gz');
  const sandbox = await Sandbox.create(sandboxOpts);
  let authCleanup = null;
  try {
    await sandbox.writeFiles([{ path: '/tmp/wb-ws.tar.gz', content: fs.readFileSync(wsArchive) }]);
    const setupRes = await runCmd(sandbox, 'sh', ['-c', 'set -e\nmkdir -p /workspace /tests /logs/verifier /ae-state /eval-out/pi-session\ntar -xzf /tmp/wb-ws.tar.gz -C /workspace && rm -f /tmp/wb-ws.tar.gz\nuv venv /opt/venv --python 3.10\nuv pip install --python /opt/venv/bin/python pytest\nif [ -f /workspace/pyproject.toml ] || [ -f /workspace/setup.py ]; then (cd /workspace && uv pip install --python /opt/venv/bin/python --no-deps -e . || true); fi\n'], { cwd: '/', env, timeoutMs: 240_000 });
    if (setupRes.exitCode !== 0) return { status: 'setup-error', error: redactSecrets((setupRes.stderr || setupRes.stdout).slice(-800)) };

    if (opts.verifyOracle) {
      createTarGz(testsDir, testsTar);
      await sandbox.writeFiles([{ path: '/tmp/wb-tests.tar.gz', content: fs.readFileSync(testsTar) }]);
      await runCmd(sandbox, 'sh', ['-c', 'tar -xzf /tmp/wb-tests.tar.gz -C /tests && rm -f /tmp/wb-tests.tar.gz && chmod +x /tests/test.sh'], { sudo: true, env });
      const baseRun = await runCmd(sandbox, 'bash', ['/tests/test.sh'], { cwd: '/workspace', sudo: true, env, timeoutMs: 180_000 });
      const goldPatch = path.join(testsDir, 'gold.patch');
      let goldRun = { exitCode: 1, stdout: '', stderr: 'no gold.patch' };
      if (fs.existsSync(goldPatch)) {
        await runCmd(sandbox, 'sh', ['-c', 'cd /workspace && git apply --whitespace=nowarn /tests/gold.patch'], { sudo: true, env });
        goldRun = await runCmd(sandbox, 'bash', ['/tests/test.sh'], { cwd: '/workspace', sudo: true, env, timeoutMs: 180_000 });
      }
      const ok = baseRun.exitCode !== 0 && goldRun.exitCode === 0;
      return { status: ok ? 'oracle-ok' : 'oracle-fail', ok, baseExit: baseRun.exitCode, goldExit: goldRun.exitCode };
    }

    if (armDef.attach) {
      await runCmd(sandbox, 'sh', ['-c', 'test -d .git || (git init -q && git config user.name Eval && git config user.email e@ae.invalid && git add -A && git commit -qm base)'], { env });
      await runCmd(sandbox, 'ae', ['init-repo', '--workspace', '/workspace', '--ae-home', '/ae-state', '--attach', armDef.attach, '--json'], { env });
      await runCmd(sandbox, 'ae', ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env });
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

    const prompt = armDef.attach
      ? `${instruction}\n\nFollow the AE lifecycle in \`AGENTS.md\` (orient -> plan -> gate -> edit -> review -> verify -> compound).`
      : instruction;
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');
    const args = opts.driver === 'opencode'
      ? ['run', '--format', 'json', ...(opts.model ? ['--model', `${opts.provider}/${opts.model}`] : []), prompt]
      : ['-p', '--mode', 'json', '--session-dir', '/eval-out/pi-session', ...(opts.provider ? ['--provider', opts.provider] : []), ...(opts.model ? ['--model', opts.model] : []), prompt];
    const start = Date.now();
    const agentRes = await runCmd(sandbox, opts.driver === 'opencode' ? 'opencode' : 'pi', args, { env, timeoutMs: opts.maxSeconds * 1000 });
    const wallMs = Date.now() - start;
    const parsedDriver = parsePiJsonlEvents(agentRes.stdout);
    fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(agentRes.stdout || ''), 'utf8');
    fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(parsedDriver.aeCalls || [], null, 2), 'utf8');

    createTarGz(testsDir, testsTar);
    await sandbox.writeFiles([{ path: '/tmp/wb-tests.tar.gz', content: fs.readFileSync(testsTar) }]);
    await runCmd(sandbox, 'sh', ['-c', 'tar -xzf /tmp/wb-tests.tar.gz -C /tests && rm -f /tmp/wb-tests.tar.gz && chmod +x /tests/test.sh'], { sudo: true, env });
    const testRun = await runCmd(sandbox, 'bash', ['/tests/test.sh'], { cwd: '/workspace', sudo: true, env, timeoutMs: 180_000 });
    const rew = await runCmd(sandbox, 'sh', ['-c', 'cat /logs/verifier/reward.txt 2>/dev/null || echo ""'], { sudo: true, env });
    const reward = rew.stdout.trim() === '1' ? 1 : rew.stdout.trim() === '0' ? 0 : null;
    const score = scoreWorkbuddyResult({ exitCode: testRun.exitCode, reward, finalMessage: parsedDriver.finalMessage, aeCalls: parsedDriver.aeCalls, armDef });
    fs.writeFileSync(path.join(trialDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');
    return { status: 'ok', wallMs, driver: { turns: parsedDriver.turns, tokens: parsedDriver.tokens, aeCallCount: parsedDriver.aeCalls.length }, score };
  } finally {
    authCleanup?.();
    await sandbox.stop?.().catch(() => {});
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
}

export async function runWorkbuddySuite(opts) {
  const splits = JSON.parse(fs.readFileSync(defaultSplitsPath, 'utf8'));
  let list = splits[opts.split] || [];
  if (opts.tasks) {
    const wanted = new Set(opts.tasks.split(',').map(s => s.trim()).filter(Boolean));
    list = list.filter(t => wanted.has(t.taskId));
  }
  if (opts.limit !== null) list = list.slice(0, opts.limit);
  if (!list.length) throw new Error(`No WorkBuddy tasks matched split=${opts.split}`);

  const selectedArms = opts.verifyOracle
    ? [{ id: 'oracle', attach: null }]
    : opts.arms.split(',').map(id => {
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

  const rows = [];
  for (const taskMeta of list) {
    for (const armDef of selectedArms) {
      for (let t = 1; t <= (opts.verifyOracle ? 1 : (opts.repeats || 1)); t++) {
        const trialId = `${taskMeta.taskId}__${armDef.id}__t${t}`;
        const trialDir = path.join(outRoot, 'trials', trialId);
        fs.mkdirSync(trialDir, { recursive: true });
        if (opts.dryRun || opts.driver === 'mock') {
          const score = scoreWorkbuddyResult({ exitCode: opts.driver === 'mock' ? 0 : 1, reward: opts.driver === 'mock' ? 1 : 0, aeCalls: [], armDef });
          rows.push({ trialId, taskId: taskMeta.taskId, arm: armDef.id, status: opts.dryRun ? 'dry-run' : 'ok', wallMs: 0, driver: { turns: 0, tokens: { total: 0 } }, score });
          continue;
        }
        const res = await runSingleWorkbuddyTask({ taskMeta, armDef, opts, snapshotId, trialDir });
        rows.push({ trialId, taskId: taskMeta.taskId, arm: armDef.id, repeat: t, ...res });
      }
    }
  }

  const summary = {};
  for (const armDef of selectedArms) {
    const sub = rows.filter(r => r.arm === armDef.id);
    if (opts.verifyOracle) {
      summary[armDef.id] = { total: sub.length, oracleOk: sub.filter(r => r.status === 'oracle-ok').length, oracleFail: sub.filter(r => r.status === 'oracle-fail').length, setupErrors: sub.filter(r => r.status === 'setup-error').length };
      continue;
    }
    const valid = sub.filter(r => r.score);
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    summary[armDef.id] = {
      trials: valid.length,
      denseCriterionRate: Number(mean(r => r.score.denseCriterionRate).toFixed(4)),
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanTotalTokens: Math.round(mean(r => r.driver?.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver?.turns || 0).toFixed(2)),
    };
  }

  const output = { schema: 'ae-workbuddy-eval-run-v1', out: outRoot, dryRun: opts.dryRun, split: opts.split, snapshotId, arms: selectedArms.map(a => a.id), summary, rows };
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(output, null, 2));
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWorkbuddySuite(parseArgs(process.argv.slice(2)))
    .then(res => console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, snapshotId: res.snapshotId, summary: res.summary }, null, 2)))
    .catch(err => { console.error(err?.stack || err?.message || String(err)); process.exitCode = 1; });
}
