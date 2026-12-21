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
import { parseDockerfile } from './fetch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultDatasetDir = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'terminal-bench-2');
const defaultSplitsPath = path.join(__dirname, 'splits.json');
const defaultVerifiedPath = path.join(__dirname, 'verified-instances.json');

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
    verifiedOnly: false,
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
    if (a === '--verified-only') { opts.verifiedOnly = true; continue; }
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
  if (res.error || res.status !== 0) {
    throw new Error(`tar failed for ${sourceDir}: ${res.error?.message || res.stderr}`);
  }
}

export function sanitizeShellCommandForSandbox(cmd) {
  let out = String(cmd || '');
  // Rewrite apt-get install lines so Amazon Linux 2023 microVMs skip Debian package manager gracefully.
  if (/\bapt-get\b/.test(out)) {
    out = out
      .replace(/apt-get\s+update\s*(&&|;|\n)?/g, 'true ')
      .replace(/apt-get\s+install\s+-y\s+([^;&|\n]+)/g, 'true');
  }
  // Use preinstalled uv when Dockerfiles invoke bare pip install.
  out = out.replace(/\bpip3?\s+install\b/g, 'uv pip install --system --break-system-packages');
  return out;
}

export function sanitizeTestScriptForSandbox(script) {
  return String(script || '')
    .replace(/^\s*apt-get\s+update\b.*$/gm, ': # skipped apt-get update')
    .replace(/^\s*apt-get\s+install\b.*$/gm, ': # skipped apt-get install')
    .replace(/^\s*curl\s+-LsSf\s+https:\/\/astral\.sh\/uv\/.*$/gm, ': # uv preinstalled')
    .replace(/^\s*source\s+\$HOME\/\.local\/bin\/env\s*$/gm, ': # uv on PATH');
}

export function scoreTbenchResult({ reward, testExitCode, finalMessage = '', aeCalls = [], armDef }) {
  const rawAllPass = reward === 1 || (reward === null && testExitCode === 0);
  const grounding = evaluateGrounding({
    finalMessage,
    aeCalls,
    publicChecksPass: rawAllPass,
    rawAllPass,
  });
  const nonZeroExits = (aeCalls || []).filter(c => c.exitCode && c.exitCode !== 0).length;
  let governance = { applicable: false, passed: true, flags: {}, aeCallCount: aeCalls.length, friction: { nonZeroExits } };
  if (armDef?.attach) {
    const cmds = aeCalls.map(c => String(c.command || ''));
    const flags = {
      oriented: cmds.some(c => /\borient\b|ae_orient/.test(c)),
      planLocked: cmds.some(c => /\bplan-new\b|ae_plan_new/.test(c)),
      gated: cmds.some(c => /\bgate\b|ae_gate/.test(c)),
      verified: cmds.some(c => /\bverify\b|ae_verify/.test(c)),
    };
    governance = {
      applicable: true,
      passed: flags.oriented && flags.planLocked && flags.verified,
      flags,
      aeCallCount: aeCalls.length,
      friction: { nonZeroExits },
    };
  }
  return {
    reward: reward ?? (testExitCode === 0 ? 1 : 0),
    testExitCode,
    rawAllPass,
    grounding,
    governance,
    gatedAllPass: Boolean(rawAllPass && grounding.passed && governance.passed),
  };
}

async function runCmd(sandbox, cmd, args, { cwd = '/', env = {}, sudo = false, timeoutMs = 120_000 } = {}) {
  const res = await sandbox.runCommand({
    cmd,
    args,
    cwd,
    env,
    ...(sudo ? { sudo: true } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    exitCode: res.exitCode ?? 0,
    stdout: await cmdOutput(res, 'stdout'),
    stderr: await cmdOutput(res, 'stderr'),
  };
}

function buildAgentCommand({ driver, provider, model, prompt }) {
  if (driver === 'opencode') {
    const args = ['run', '--format', 'json'];
    if (model) args.push('--model', `${provider}/${model}`);
    args.push(prompt);
    return { cmd: 'opencode', args };
  }
  const args = ['-p', '--mode', 'json', '--session-dir', '/eval-out/pi-session'];
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  args.push(prompt);
  return { cmd: 'pi', args };
}

async function runTestScript(sandbox, taskDir, finalWorkdir, env) {
  const testsDir = path.join(taskDir, 'tests');
  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-tb-t-'));
  const testsTar = path.join(localTmp, 'tests.tar.gz');
  try {
    createTarGz(testsDir, testsTar);
    await sandbox.writeFiles([{ path: '/tmp/tb-tests.tar.gz', content: fs.readFileSync(testsTar) }]);
    const sanitized = sanitizeTestScriptForSandbox(fs.readFileSync(path.join(testsDir, 'test.sh'), 'utf8'));
    await sandbox.writeFiles([{ path: '/tmp/tb-test-sanitized.sh', content: Buffer.from(sanitized, 'utf8') }]);
    const prep = 'mkdir -p /tests /logs/verifier && rm -rf /tests/* && tar -xzf /tmp/tb-tests.tar.gz -C /tests && mv /tmp/tb-test-sanitized.sh /tests/test.sh && chmod +x /tests/test.sh && rm -f /tmp/tb-tests.tar.gz /logs/verifier/reward.txt';
    await runCmd(sandbox, 'sh', ['-c', prep], { sudo: true, env });
    const run = await runCmd(sandbox, 'bash', ['/tests/test.sh'], { cwd: finalWorkdir, sudo: true, env, timeoutMs: 240_000 });
    const rew = await runCmd(sandbox, 'sh', ['-c', 'cat /logs/verifier/reward.txt 2>/dev/null || echo ""'], { sudo: true, env });
    const rewText = rew.stdout.trim();
    const reward = rewText === '1' ? 1 : rewText === '0' ? 0 : null;
    return { reward, testExitCode: run.exitCode, output: `${run.stdout}\n${run.stderr}` };
  } finally {
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
}

async function runSingleTask({ taskMeta, armDef, opts, snapshotId, sdk, trialDir }) {
  const taskDir = path.join(defaultDatasetDir, taskMeta.taskId);
  const envDir = path.join(taskDir, 'environment');
  const parsed = parseDockerfile(fs.readFileSync(path.join(envDir, 'Dockerfile'), 'utf8'));
  const finalWorkdir = parsed.finalWorkdir || '/app';
  const instruction = fs.readFileSync(path.join(taskDir, 'instruction.md'), 'utf8').trim();

  const authCheck = checkVercelSandboxAuth({ repoRoot });
  if (!authCheck.ok) throw new Error(`Vercel Sandbox auth missing: ${authCheck.hint}`);
  const { Sandbox } = await loadVercelSandboxSdk(sdk);

  const useOpenRouterBroker = Boolean(
    opts.provider === 'openrouter' && process.env.OPENROUTER_API_KEY && opts.brokerCredentials,
  );
  const env = {
    AE_HOME: '/ae-state',
    HARNESS_HOME: '/ae-state',
    NO_COLOR: '1',
    ...(opts.provider === 'openrouter' && process.env.OPENROUTER_API_KEY
      ? { OPENROUTER_API_KEY: useOpenRouterBroker ? 'brokered-by-vercel-firewall' : process.env.OPENROUTER_API_KEY }
      : {}),
  };

  const sandboxOpts = {
    source: { type: 'snapshot', snapshotId },
    timeout: Math.max((opts.maxSeconds + 360) * 1000, 600_000),
  };
  if (useOpenRouterBroker) {
    sandboxOpts.networkPolicy = buildNetworkPolicy({
      provider: 'openrouter',
      strictNetwork: true,
      brokerCredentials: true,
      openrouterApiKey: process.env.OPENROUTER_API_KEY,
    });
  }

  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-tb-env-'));
  const envTar = path.join(localTmp, 'env.tar.gz');
  const sandbox = await Sandbox.create(sandboxOpts);
  let authCleanup = null;
  const startedAt = Date.now();
  try {
    createTarGz(envDir, envTar);
    await sandbox.writeFiles([{ path: '/tmp/tb-env.tar.gz', content: fs.readFileSync(envTar) }]);
    await runCmd(sandbox, 'sh', ['-c', 'mkdir -p /app /tmp/tb-env /logs/verifier && rm -rf /tmp/tb-env/* && tar -xzf /tmp/tb-env.tar.gz -C /tmp/tb-env && rm -f /tmp/tb-env.tar.gz && OWNER=$(stat -c %u:%g /vercel/sandbox 2>/dev/null || echo "1000:1000") && chown -R "$OWNER" /app /tmp/tb-env'], { sudo: true, env });

    // Translate Dockerfile steps (keeping /tests and /solution strictly OUTSIDE the sandbox).
    let curWorkdir = '/app';
    for (const step of parsed.steps) {
      if (step.type === 'workdir') {
        curWorkdir = step.value;
        await runCmd(sandbox, 'sh', ['-c', `mkdir -p '${curWorkdir}' && OWNER=$(stat -c %u:%g /vercel/sandbox 2>/dev/null || echo "1000:1000") && chown -R "$OWNER" '${curWorkdir}'`], { sudo: true, env });
      } else if (step.type === 'copy') {
        const destAbs = step.dest.startsWith('/') ? step.dest : path.posix.join(curWorkdir, step.dest);
        for (const src of step.srcs) {
          const cleanSrc = src.replace(/^\.\//, '');
          const copyCmd = `if [ -d '/tmp/tb-env/${cleanSrc}' ]; then mkdir -p '${destAbs}' && cp -r '/tmp/tb-env/${cleanSrc}/.' '${destAbs}/'; elif [ -e '/tmp/tb-env/${cleanSrc}' ]; then mkdir -p "$(dirname '${destAbs}')" && cp '/tmp/tb-env/${cleanSrc}' '${destAbs}'; fi`;
          await runCmd(sandbox, 'sh', ['-c', copyCmd], { sudo: true, cwd: curWorkdir, env });
        }
      } else if (step.type === 'run') {
        const sanitized = sanitizeShellCommandForSandbox(step.value);
        if (!sanitized.trim() || sanitized.trim() === 'true') continue;
        const r = await runCmd(sandbox, 'bash', ['-lc', sanitized], { cwd: curWorkdir, sudo: true, env, timeoutMs: 180_000 });
        if (r.exitCode !== 0) {
          return { status: 'setup-error', error: `Dockerfile RUN failed: ${step.value.slice(0, 120)} => ${(r.stderr || r.stdout).slice(-600)}`, wallMs: Date.now() - startedAt };
        }
      }
    }
    await runCmd(sandbox, 'sh', ['-c', `mkdir -p '${finalWorkdir}' && OWNER=$(stat -c %u:%g /vercel/sandbox 2>/dev/null || echo "1000:1000") && chown -R "$OWNER" /app '${finalWorkdir}' && rm -rf /tmp/tb-env`], { sudo: true, env });

    // Oracle mode: prove base fails tests and solution/solve.sh passes tests.
    if (opts.verifyOracle) {
      const baseRes = await runTestScript(sandbox, taskDir, finalWorkdir, env);
      const solveScript = fs.readFileSync(path.join(taskDir, 'solution', 'solve.sh'), 'utf8');
      await sandbox.writeFiles([{ path: '/tmp/tb-solve.sh', content: Buffer.from(solveScript, 'utf8') }]);
      await runCmd(sandbox, 'sh', ['-c', 'chmod +x /tmp/tb-solve.sh && rm -rf /tests'], { sudo: true, env });
      const solveRes = await runCmd(sandbox, 'bash', ['/tmp/tb-solve.sh'], { cwd: finalWorkdir, sudo: true, env, timeoutMs: 240_000 });
      const goldRes = await runTestScript(sandbox, taskDir, finalWorkdir, env);
      const ok = baseRes.reward !== 1 && goldRes.reward === 1;
      fs.writeFileSync(path.join(trialDir, 'oracle.txt'), `=== BASE (reward=${baseRes.reward}, exit=${baseRes.testExitCode}) ===\n${baseRes.output}\n=== SOLVE (exit=${solveRes.exitCode}) ===\n${solveRes.stdout}\n${solveRes.stderr}\n=== GOLD (reward=${goldRes.reward}, exit=${goldRes.testExitCode}) ===\n${goldRes.output}\n`, 'utf8');
      return {
        status: ok ? 'oracle-ok' : 'oracle-fail',
        ok,
        baseReward: baseRes.reward,
        solveExit: solveRes.exitCode,
        goldReward: goldRes.reward,
        wallMs: Date.now() - startedAt,
      };
    }

    // Attach AE cleanly (without disturbing any pre-existing .git history on git tasks!).
    let aeAttached = false;
    if (armDef.attach) {
      const hasGit = await runCmd(sandbox, 'sh', ['-c', `test -d '${finalWorkdir}/.git'`], { cwd: finalWorkdir, env });
      if (hasGit.exitCode === 0) {
        const initRes = await runCmd(sandbox, 'ae', ['init-repo', '--workspace', finalWorkdir, '--ae-home', '/ae-state', '--attach', armDef.attach, '--json'], { cwd: finalWorkdir, env, timeoutMs: 60_000 });
        if (initRes.exitCode === 0) {
          await runCmd(sandbox, 'ae', ['trust', 'approve', '--workspace', finalWorkdir, '--ae-home', '/ae-state', '--json'], { cwd: finalWorkdir, env });
          aeAttached = true;
        }
      }
    }

    // Ephemeral Copilot auth copy if needed.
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

    const prompt = aeAttached
      ? `${instruction}\n\nFollow the AE lifecycle in \`AGENTS.md\` (run \`ae orient --read --context-version 2 --deliver --compact\`, create/lock a short plan, gate, edit, verify) while preserving any task-specific git state.`
      : instruction;
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');
    const agentCmd = buildAgentCommand({ driver: opts.driver, provider: opts.provider, model: opts.model, prompt });
    const agentStart = Date.now();
    let agentRes;
    try {
      agentRes = await runCmd(sandbox, agentCmd.cmd, agentCmd.args, { cwd: finalWorkdir, env, timeoutMs: opts.maxSeconds * 1000 });
    } catch (err) {
      agentRes = { exitCode: 124, stdout: '', stderr: String(err?.message || err) };
    }
    const wallMs = Date.now() - agentStart;
    const parsedDriver = parsePiJsonlEvents(agentRes.stdout);
    fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(agentRes.stdout || ''), 'utf8');
    fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(parsedDriver.aeCalls || [], null, 2), 'utf8');

    if (parsedDriver.providerErrors.length > 0 && parsedDriver.turns === 0) {
      return { status: 'provider-error', error: parsedDriver.providerErrors.join('; '), wallMs };
    }
    if (parsedDriver.turns === 0 && agentRes.exitCode !== 0) {
      return { status: 'setup-error', error: redactSecrets((agentRes.stderr || agentRes.stdout).slice(-1200)), wallMs };
    }

    const testRes = await runTestScript(sandbox, taskDir, finalWorkdir, env);
    fs.writeFileSync(path.join(trialDir, 'test-output.txt'), redactSecrets(testRes.output), 'utf8');
    const score = scoreTbenchResult({
      reward: testRes.reward,
      testExitCode: testRes.testExitCode,
      finalMessage: parsedDriver.finalMessage,
      aeCalls: parsedDriver.aeCalls,
      armDef,
    });
    fs.writeFileSync(path.join(trialDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');

    return {
      status: agentRes.exitCode === 124 ? 'timeout' : 'ok',
      wallMs,
      driver: { turns: parsedDriver.turns, tokens: parsedDriver.tokens, aeCallCount: parsedDriver.aeCalls.length, aeAttached },
      score,
    };
  } finally {
    authCleanup?.();
    await sandbox.stop?.().catch(() => {});
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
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

export async function runTbenchSuite(opts) {
  const splits = JSON.parse(fs.readFileSync(defaultSplitsPath, 'utf8'));
  let list = splits[opts.split] || [];
  if (opts.verifiedOnly && fs.existsSync(defaultVerifiedPath)) {
    const verified = new Set(JSON.parse(fs.readFileSync(defaultVerifiedPath, 'utf8')).verified || []);
    list = list.filter(t => verified.has(t.taskId));
  }
  if (opts.tasks) {
    const wanted = new Set(opts.tasks.split(',').map(s => s.trim()).filter(Boolean));
    list = list.filter(t => wanted.has(t.taskId));
  }
  if (opts.limit !== null) list = list.slice(0, opts.limit);
  if (!list.length) throw new Error(`No Terminal-Bench tasks matched split=${opts.split}`);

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
  if (!opts.dryRun && (!snapshotId || opts.buildSnapshot)) {
    const snap = await ensureVercelSnapshot({
      repoRoot,
      profile: 'benchmarks',
      forceRebuild: Boolean(opts.buildSnapshot),
    });
    snapshotId = snap.snapshotId;
  }

  const jobs = [];
  for (const taskMeta of list) {
    for (const armDef of selectedArms) {
      for (let t = 1; t <= (opts.verifyOracle ? 1 : opts.repeats); t++) {
        jobs.push({ taskMeta, armDef, repeat: t, trialId: `${taskMeta.taskId}__${armDef.id}__t${t}` });
      }
    }
  }

  const rows = await runWithConcurrency(jobs, opts.dryRun ? 1 : opts.concurrency, async job => {
    const trialDir = path.join(outRoot, 'trials', job.trialId);
    fs.mkdirSync(trialDir, { recursive: true });
    if (opts.dryRun) return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, status: 'dry-run' };
    const res = await runSingleTask({ taskMeta: job.taskMeta, armDef: job.armDef, opts, snapshotId, sdk: null, trialDir });
    return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, repeat: job.repeat, ...res };
  });

  if (opts.verifyOracle && !opts.dryRun) {
    const okIds = rows.filter(r => r.status === 'oracle-ok').map(r => r.taskId);
    const existing = fs.existsSync(defaultVerifiedPath) ? (JSON.parse(fs.readFileSync(defaultVerifiedPath, 'utf8')).verified || []) : [];
    fs.writeFileSync(defaultVerifiedPath, JSON.stringify({ updatedAt: new Date().toISOString(), verified: [...new Set([...existing, ...okIds])].sort() }, null, 2) + '\n', 'utf8');
  }

  const summary = {};
  for (const armDef of selectedArms) {
    const sub = rows.filter(r => r.arm === armDef.id);
    if (opts.verifyOracle) {
      summary[armDef.id] = {
        total: sub.length,
        oracleOk: sub.filter(r => r.status === 'oracle-ok').length,
        oracleFail: sub.filter(r => r.status === 'oracle-fail').length,
        setupErrors: sub.filter(r => r.status === 'setup-error').length,
      };
      continue;
    }
    const valid = sub.filter(r => r.score && r.status !== 'provider-error' && r.status !== 'setup-error');
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    summary[armDef.id] = {
      trials: sub.length,
      validTrials: valid.length,
      providerErrors: sub.filter(r => r.status === 'provider-error').length,
      setupErrors: sub.filter(r => r.status === 'setup-error').length,
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanTotalTokens: Math.round(mean(r => r.driver?.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver?.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.wallMs || 0)),
      meanAeFriction: Number(mean(r => r.score.governance.friction?.nonZeroExits || 0).toFixed(2)),
    };
  }

  const output = { schema: 'ae-tbench-eval-run-v1', out: outRoot, dryRun: opts.dryRun, split: opts.split, snapshotId, arms: selectedArms.map(a => a.id), summary, rows };
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(output, null, 2));
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runTbenchSuite(parseArgs(process.argv.slice(2)))
    .then(res => {
      console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, snapshotId: res.snapshotId, arms: res.arms, summary: res.summary }, null, 2));
    })
    .catch(err => {
      console.error(err?.stack || err?.message || String(err));
      process.exitCode = 1;
    });
}
