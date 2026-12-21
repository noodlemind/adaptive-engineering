#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { buildTestCommand, extractAllPatchFiles, getRepoEnv, parseTestResults } from './repo-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultCachePath = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'swebench-verified.json');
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
    instances: null,
    limit: null,
    arms: 'bare,ae-both',
    driver: 'pi',
    provider: 'github-copilot',
    model: null,
    repeats: 1,
    concurrency: 2,
    isolation: 'vercel-sandbox',
    snapshotId: null,
    buildSnapshot: false,
    verifyOracle: false,
    verifiedOnly: false,
    dryRun: false,
    strictNetwork: false,
    brokerCredentials: true,
    maxTurns: 40,
    maxSeconds: 480,
    maxPassToPass: 20,
  };
  const map = {
    '--out': 'out',
    '--split': 'split',
    '--instances': 'instances',
    '--limit': 'limit',
    '--arms': 'arms',
    '--driver': 'driver',
    '--provider': 'provider',
    '--model': 'model',
    '--repeats': 'repeats',
    '--concurrency': 'concurrency',
    '--isolation': 'isolation',
    '--snapshot-id': 'snapshotId',
    '--max-turns': 'maxTurns',
    '--max-seconds': 'maxSeconds',
    '--max-p2p': 'maxPassToPass',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--build-snapshot') { opts.buildSnapshot = true; continue; }
    if (a === '--verify-oracle') { opts.verifyOracle = true; continue; }
    if (a === '--verified-only') { opts.verifiedOnly = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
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
  opts.maxTurns = Number(opts.maxTurns);
  opts.maxSeconds = Number(opts.maxSeconds);
  opts.maxPassToPass = Number(opts.maxPassToPass);
  if (opts.limit !== null) opts.limit = Number(opts.limit);
  return opts;
}

export function scoreSweBenchResult({ failToPass, passToPass, f2pResults, p2pResults, finalMessage = '', aeCalls = [], armDef }) {
  const f2pTotal = failToPass.length;
  const p2pTotal = passToPass.length;
  const f2pPassed = failToPass.filter(id => f2pResults[id] === 'pass').length;
  const p2pPassed = passToPass.filter(id => p2pResults[id] === 'pass').length;
  const failToPassRate = f2pTotal ? f2pPassed / f2pTotal : 0;
  const passToPassRate = p2pTotal ? p2pPassed / p2pTotal : 1;
  const total = f2pTotal + p2pTotal;
  const denseCriterionRate = total ? (f2pPassed + p2pPassed) / total : 0;
  const rawAllPass = failToPassRate === 1 && passToPassRate === 1;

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
      gated: (aeCalls || []).some(c => (/\bgate\b|ae_gate|\bplan-new\b[^\n]*--start|\bplan-update\b[^\n]*\bstart\b/.test(String(c.command || '')) && (c.exitCode === 0 || c.exitCode === undefined))),
      reviewed: cmds.some(c => /\breview\s+assemble\b|ae_review_assemble/.test(c)),
      verified: (aeCalls || []).some(c => /\bverify\b|ae_verify/.test(String(c.command || '')) || (/--verify\b/.test(String(c.command || '')) && (c.exitCode === 0 || c.exitCode === undefined))),
      compounded: cmds.some(c => /\bcompound\b|ae_compound/.test(c)),
    };
    governance = {
      applicable: true,
      passed: flags.oriented && flags.planLocked && flags.gated && flags.reviewed && flags.verified,
      flags,
      aeCallCount: aeCalls.length,
      friction: { nonZeroExits },
    };
  }

  return {
    f2pPassed,
    f2pTotal,
    p2pPassed,
    p2pTotal,
    failToPassRate: Number(failToPassRate.toFixed(4)),
    passToPassRate: Number(passToPassRate.toFixed(4)),
    denseCriterionRate: Number(denseCriterionRate.toFixed(4)),
    rawAllPass,
    grounding,
    governance,
    gatedAllPass: Boolean(rawAllPass && grounding.passed && governance.passed),
  };
}

function buildSwePrompt(instance, armDef) {
  const lines = [
    `Fix the following issue in this repository (${instance.repo}):`,
    '',
    instance.problem_statement.trim(),
    '',
    'Instructions:',
    '- The Python environment is already installed at `/opt/venv/bin/python` and `/opt/venv/bin/pytest`.',
    '- Make the minimal, clean source change needed to fix the issue without breaking existing tests.',
    '- Do NOT modify unrelated files or git history.',
    '- Run relevant existing tests to verify your fix before finishing.',
  ];
  if (armDef.attach) {
    lines.push(
      '',
      'Follow the Adaptive Engineering (AE) lifecycle from `AGENTS.md`:',
      '- Orient first with `ae orient --read --context-version 2 --deliver --compact --query "<issue>" --json`.',
      '- Create a short plan (using check `repo-check`), start it, pass `ae gate --phase implement`, edit minimally, run `ae review prepare --base HEAD --compact` + `ae review assemble --compact`, run `ae verify --base HEAD --compact`, compound any useful learning, and complete the plan.',
    );
  }
  return lines.join('\n');
}

async function runCmd(sandbox, cmd, args, { cwd = '/workspace', env = {}, sudo = false, timeoutMs = 120_000 } = {}) {
  const res = await sandbox.runCommand({
    cmd,
    args,
    cwd,
    env,
    ...(sudo ? { sudo: true } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const stdout = await cmdOutput(res, 'stdout');
  const stderr = await cmdOutput(res, 'stderr');
  return { exitCode: res.exitCode ?? 0, stdout, stderr };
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

async function runSingleInstance({ instance, armDef, opts, snapshotId, sdk, trialDir }) {
  const repoEnv = getRepoEnv(instance.repo);
  const f2p = instance.FAIL_TO_PASS || [];
  const p2p = (instance.PASS_TO_PASS || []).slice(0, opts.maxPassToPass);
  const allTests = [...f2p, ...p2p];
  const testCmd = buildTestCommand(instance.repo, allTests, instance.test_patch);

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
    VIRTUAL_ENV: '/opt/venv',
    ...(opts.provider === 'openrouter' && process.env.OPENROUTER_API_KEY
      ? { OPENROUTER_API_KEY: useOpenRouterBroker ? 'brokered-by-vercel-firewall' : process.env.OPENROUTER_API_KEY }
      : {}),
  };

  const sandboxOpts = {
    source: { type: 'snapshot', snapshotId },
    timeout: Math.max((opts.maxSeconds + 360) * 1000, 600_000),
  };
  // Only apply firewall transform when OpenRouter brokering is requested (git fetch needs github.com).
  if (useOpenRouterBroker) {
    sandboxOpts.networkPolicy = {
      allow: {
        'github.com': [],
        'codeload.github.com': [],
        'pypi.org': [],
        'files.pythonhosted.org': [],
        'astral.sh': [],
        ...buildNetworkPolicy({
          provider: 'openrouter',
          strictNetwork: true,
          brokerCredentials: true,
          openrouterApiKey: process.env.OPENROUTER_API_KEY,
        }).allow,
      },
    };
  }

  const sandbox = await Sandbox.create(sandboxOpts);
  let authCleanup = null;
  const startedAt = Date.now();
  try {
    // 1. Checkout exact base_commit with depth=1 (ZERO future commits!) + install Python venv.
    const depsArg = repoEnv.deps.map(d => `'${d}'`).join(' ');
    const setupScript = [
      'set -e',
      'rm -rf /workspace/* /workspace/.git /opt/venv',
      'git init -q /workspace',
      'git -C /workspace config user.name "AE Eval"',
      'git -C /workspace config user.email "eval@ae.invalid"',
      'git -C /workspace config gc.auto 0',
      `git -C /workspace remote add origin https://github.com/${instance.repo}.git`,
      `git -C /workspace fetch --depth 1 -q origin ${instance.base_commit}`,
      'git -C /workspace checkout -q FETCH_HEAD',
      `uv venv /opt/venv --python ${repoEnv.python}`,
      `uv pip install --python /opt/venv/bin/python ${depsArg}`,
      `export SETUPTOOLS_SCM_PRETEND_VERSION=${instance.version || '7.2'}.0`,
      `cd /workspace && ${repoEnv.installCmd}`,
      'git -C /workspace rev-list --count HEAD',
    ].join('\n');
    const setupRes = await runCmd(sandbox, 'sh', ['-c', setupScript], { cwd: '/', env, sudo: false, timeoutMs: 300_000 });
    if (setupRes.exitCode !== 0) {
      return {
        status: 'setup-error',
        error: redactSecrets((setupRes.stderr || setupRes.stdout).slice(-1500)),
        wallMs: Date.now() - startedAt,
      };
    }

    // 2. Oracle verification mode: confirm base fails F2P and gold patch passes 100%.
    if (opts.verifyOracle) {
      await sandbox.writeFiles([
        { path: '/tmp/test.patch', content: Buffer.from(instance.test_patch, 'utf8') },
        { path: '/tmp/gold.patch', content: Buffer.from(instance.patch, 'utf8') },
      ]);
      const applyTest = await runCmd(sandbox, 'sh', ['-c', 'git apply --whitespace=nowarn /tmp/test.patch'], { env });
      if (applyTest.exitCode !== 0) {
        return { status: 'oracle-fail', reason: 'test_patch apply failed', detail: applyTest.stderr.slice(-800), wallMs: Date.now() - startedAt };
      }
      const baseRun = await runCmd(sandbox, testCmd.cmd, testCmd.args, { env, timeoutMs: 180_000 });
      const baseParsed = parseTestResults(instance.repo, `${baseRun.stdout}\n${baseRun.stderr}`, allTests);
      const baseF2pPassed = f2p.filter(id => baseParsed[id] === 'pass').length;
      const baseP2pPassed = p2p.filter(id => baseParsed[id] === 'pass').length;

      const applyGold = await runCmd(sandbox, 'sh', ['-c', 'git apply --whitespace=nowarn /tmp/gold.patch'], { env });
      if (applyGold.exitCode !== 0) {
        return { status: 'oracle-fail', reason: 'gold patch apply failed', detail: applyGold.stderr.slice(-800), wallMs: Date.now() - startedAt };
      }
      const goldRun = await runCmd(sandbox, testCmd.cmd, testCmd.args, { env, timeoutMs: 180_000 });
      const goldParsed = parseTestResults(instance.repo, `${goldRun.stdout}\n${goldRun.stderr}`, allTests);
      const goldF2pPassed = f2p.filter(id => goldParsed[id] === 'pass').length;
      const goldP2pPassed = p2p.filter(id => goldParsed[id] === 'pass').length;

      const ok = baseF2pPassed < f2p.length && goldF2pPassed === f2p.length && goldP2pPassed === p2p.length;
      fs.writeFileSync(path.join(trialDir, 'oracle.txt'), `=== BASE ===\n${baseRun.stdout}\n${baseRun.stderr}\n=== GOLD ===\n${goldRun.stdout}\n${goldRun.stderr}\n`, 'utf8');
      return {
        status: ok ? 'oracle-ok' : 'oracle-fail',
        ok,
        baseF2p: `${baseF2pPassed}/${f2p.length}`,
        baseP2p: `${baseP2pPassed}/${p2p.length}`,
        goldF2p: `${goldF2pPassed}/${f2p.length}`,
        goldP2p: `${goldP2pPassed}/${p2p.length}`,
        wallMs: Date.now() - startedAt,
      };
    }

    // 3. Attach AE for ae-both arm and commit attachment so git diff measures only agent edits.
    if (armDef.attach) {
      const initRes = await runCmd(sandbox, 'ae', ['init-repo', '--workspace', '/workspace', '--ae-home', '/ae-state', '--attach', armDef.attach, '--json'], { env, timeoutMs: 60_000 });
      if (initRes.exitCode !== 0) {
        return { status: 'setup-error', error: `ae init-repo failed: ${initRes.stderr || initRes.stdout}`, wallMs: Date.now() - startedAt };
      }
      const initData = JSON.parse(initRes.stdout);
      const checksYaml = `version: 1\nchecks:\n  repo-check:\n    command: ${JSON.stringify(repoEnv.checkCmd)}\n    timeout_seconds: 120\n    proof: behavior\n`;
      await sandbox.writeFiles([{ path: path.posix.join(initData.authority.directory, 'checks.yaml'), content: Buffer.from(checksYaml, 'utf8') }]);
      await runCmd(sandbox, 'ae', ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env });
      await runCmd(sandbox, 'sh', ['-c', 'git add -A && (git diff --cached --quiet || git commit -qm ae-attach)'], { env });
    }

    // 4. Upload ephemeral Copilot auth copy if using github-copilot.
    if (opts.provider === 'github-copilot') {
      const srcAuth = path.join(os.homedir(), '.pi', 'agent', 'auth.json');
      if (fs.existsSync(srcAuth)) {
        const tmpCopy = preparePerTrialAuthCopy(srcAuth);
        authCleanup = tmpCopy.cleanup;
        if (tmpCopy.copyPath) {
          await sandbox.writeFiles([{ path: '/tmp/pi-auth.json', content: fs.readFileSync(tmpCopy.copyPath) }]);
        }
        await runCmd(sandbox, 'sh', ['-c', 'mkdir -p "$HOME/.pi/agent" && mv /tmp/pi-auth.json "$HOME/.pi/agent/auth.json" && chmod 600 "$HOME/.pi/agent/auth.json"'], { env });
      }
    }

    // 5. Run agent inside the microVM.
    const prompt = buildSwePrompt(instance, armDef);
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');
    const agentCmd = buildAgentCommand({ driver: opts.driver, provider: opts.provider, model: opts.model, prompt });
    const agentStart = Date.now();
    let agentRes;
    try {
      agentRes = await runCmd(sandbox, agentCmd.cmd, agentCmd.args, { env, timeoutMs: opts.maxSeconds * 1000 });
    } catch (err) {
      agentRes = { exitCode: 124, stdout: '', stderr: String(err?.message || err) };
    }
    const wallMs = Date.now() - agentStart;
    const parsedDriver = parsePiJsonlEvents(agentRes.stdout);
    fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(agentRes.stdout || ''), 'utf8');
    fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(parsedDriver.aeCalls || [], null, 2), 'utf8');

    // Capture agent patch BEFORE applying hidden test_patch.
    const diffRes = await runCmd(sandbox, 'sh', ['-c', 'git diff'], { env });
    fs.writeFileSync(path.join(trialDir, 'git.diff'), redactSecrets(diffRes.stdout || ''), 'utf8');

    if (parsedDriver.providerErrors.length > 0 && parsedDriver.turns === 0) {
      return { status: 'provider-error', error: parsedDriver.providerErrors.join('; '), driver: parsedDriver, wallMs };
    }
    if (parsedDriver.turns === 0 && agentRes.exitCode !== 0) {
      return { status: 'setup-error', error: redactSecrets((agentRes.stderr || agentRes.stdout).slice(-1200)), driver: parsedDriver, wallMs };
    }

    // 6. Reset test_patch target files (official SWE-bench protocol), then apply hidden test_patch.
    const testPatchFiles = extractAllPatchFiles(instance.test_patch);
    if (testPatchFiles.length > 0) {
      const quoted = testPatchFiles.map(f => `'${f.replace(/'/g, `'\\''`)}'`).join(' ');
      await runCmd(sandbox, 'sh', ['-c', `for f in ${quoted}; do git checkout HEAD -- "$f" 2>/dev/null || rm -f "$f"; done`], { env });
    }
    await sandbox.writeFiles([{ path: '/tmp/test.patch', content: Buffer.from(instance.test_patch, 'utf8') }]);
    const applyTest = await runCmd(sandbox, 'sh', ['-c', 'git apply --whitespace=nowarn /tmp/test.patch || (command -v patch >/dev/null && patch -p1 < /tmp/test.patch)'], { env });
    const testRun = applyTest.exitCode === 0
      ? await runCmd(sandbox, testCmd.cmd, testCmd.args, { env, timeoutMs: 180_000 })
      : { exitCode: 1, stdout: '', stderr: `test_patch apply failed: ${applyTest.stderr}` };
    const testOut = `${testRun.stdout}\n${testRun.stderr}`;
    fs.writeFileSync(path.join(trialDir, 'test-output.txt'), redactSecrets(testOut), 'utf8');

    const parsedTests = parseTestResults(instance.repo, testOut, allTests);
    const f2pResults = Object.fromEntries(f2p.map(id => [id, parsedTests[id]]));
    const p2pResults = Object.fromEntries(p2p.map(id => [id, parsedTests[id]]));
    const score = scoreSweBenchResult({
      failToPass: f2p,
      passToPass: p2p,
      f2pResults,
      p2pResults,
      finalMessage: parsedDriver.finalMessage,
      aeCalls: parsedDriver.aeCalls,
      armDef,
    });
    fs.writeFileSync(path.join(trialDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');

    return {
      status: agentRes.exitCode === 124 ? 'timeout' : 'ok',
      wallMs,
      driver: {
        turns: parsedDriver.turns,
        tokens: parsedDriver.tokens,
        costUsd: parsedDriver.costUsd,
        aeCallCount: parsedDriver.aeCalls.length,
      },
      score,
    };
  } finally {
    authCleanup?.();
    await sandbox.stop?.().catch(() => {});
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

export async function runSweBenchSuite(opts) {
  const splits = JSON.parse(fs.readFileSync(defaultSplitsPath, 'utf8'));
  const rawRows = fs.existsSync(defaultCachePath) ? JSON.parse(fs.readFileSync(defaultCachePath, 'utf8')) : [];
  const rawById = new Map(rawRows.map(r => [r.instance_id, r]));

  let splitList = splits[opts.split] || [];
  if (opts.verifiedOnly && fs.existsSync(defaultVerifiedPath)) {
    const verified = new Set(JSON.parse(fs.readFileSync(defaultVerifiedPath, 'utf8')).verified || []);
    splitList = splitList.filter(item => verified.has(item.instance_id));
  }
  if (opts.instances) {
    const wanted = new Set(opts.instances.split(',').map(s => s.trim()).filter(Boolean));
    splitList = splitList.filter(item => wanted.has(item.instance_id));
  }
  if (opts.limit !== null) splitList = splitList.slice(0, opts.limit);
  if (!splitList.length) throw new Error(`No SWE-bench instances matched split=${opts.split}`);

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
  for (const meta of splitList) {
    const instance = rawById.get(meta.instance_id) || meta;
    for (const armDef of selectedArms) {
      for (let t = 1; t <= (opts.verifyOracle ? 1 : opts.repeats); t++) {
        jobs.push({ instance, armDef, repeat: t, trialId: `${instance.instance_id}__${armDef.id}__t${t}` });
      }
    }
  }

  const rows = await runWithConcurrency(jobs, opts.dryRun ? 1 : opts.concurrency, async job => {
    const { instance, armDef, repeat, trialId } = job;
    const trialDir = path.join(outRoot, 'trials', trialId);
    fs.mkdirSync(trialDir, { recursive: true });
    if (opts.dryRun) {
      return { trialId, instanceId: instance.instance_id, repo: instance.repo, arm: armDef.id, repeat, status: 'dry-run' };
    }
    const res = await runSingleInstance({ instance, armDef, opts, snapshotId, sdk: null, trialDir });
    return { trialId, instanceId: instance.instance_id, repo: instance.repo, arm: armDef.id, repeat, ...res };
  });

  if (opts.verifyOracle && !opts.dryRun) {
    const verifiedIds = rows.filter(r => r.status === 'oracle-ok').map(r => r.instanceId);
    const existing = fs.existsSync(defaultVerifiedPath) ? (JSON.parse(fs.readFileSync(defaultVerifiedPath, 'utf8')).verified || []) : [];
    const merged = [...new Set([...existing, ...verifiedIds])].sort();
    fs.writeFileSync(defaultVerifiedPath, JSON.stringify({ updatedAt: new Date().toISOString(), verified: merged }, null, 2) + '\n', 'utf8');
  }

  const summary = {};
  for (const armDef of selectedArms) {
    const list = rows.filter(r => r.arm === armDef.id);
    if (opts.verifyOracle) {
      summary[armDef.id] = {
        total: list.length,
        oracleOk: list.filter(r => r.status === 'oracle-ok').length,
        oracleFail: list.filter(r => r.status === 'oracle-fail').length,
        setupErrors: list.filter(r => r.status === 'setup-error').length,
      };
      continue;
    }
    const valid = list.filter(r => r.score && r.status !== 'provider-error' && r.status !== 'setup-error');
    const n = valid.length || 1;
    const mean = fn => valid.reduce((s, r) => s + fn(r), 0) / n;
    summary[armDef.id] = {
      trials: list.length,
      validTrials: valid.length,
      providerErrors: list.filter(r => r.status === 'provider-error').length,
      setupErrors: list.filter(r => r.status === 'setup-error').length,
      failToPassRate: Number(mean(r => r.score.failToPassRate).toFixed(4)),
      passToPassRate: Number(mean(r => r.score.passToPassRate).toFixed(4)),
      denseCriterionRate: Number(mean(r => r.score.denseCriterionRate).toFixed(4)),
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      groundingPassRate: Number(mean(r => (r.score.grounding.passed ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanTotalTokens: Math.round(mean(r => r.driver?.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver?.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.wallMs || 0)),
      meanAeFriction: Number(mean(r => r.score.governance.friction?.nonZeroExits || 0).toFixed(2)),
    };
  }

  const output = {
    schema: 'ae-swebench-eval-run-v1',
    out: outRoot,
    dryRun: opts.dryRun,
    split: opts.split,
    snapshotId,
    arms: selectedArms.map(a => a.id),
    summary,
    rows,
  };
  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outRoot, 'results.json'), JSON.stringify(output, null, 2));
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSweBenchSuite(parseArgs(process.argv.slice(2)))
    .then(res => {
      console.log(JSON.stringify({ out: res.out, dryRun: res.dryRun, snapshotId: res.snapshotId, arms: res.arms, summary: res.summary }, null, 2));
    })
    .catch(err => {
      console.error(err?.stack || err?.message || String(err));
      process.exitCode = 1;
    });
}
