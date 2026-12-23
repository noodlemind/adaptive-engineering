#!/usr/bin/env node
import { benchmarkArms, connectSandboxPi } from '../arms.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildNetworkPolicy,
  checkVercelSandboxAuth,
  cmdOutput,
  runSandboxSolver,
  ensureVercelSnapshot,
  loadVercelSandboxSdk,
} from '../../sandbox/vercel-sandbox.mjs';
import { preparePerTrialAuthCopy, redactSecrets } from '../../docker/run-container.mjs';
import { parseBenchmarkTranscript } from '../../drivers/index.mjs';
import { evaluateGovernance, evaluateGrounding } from '../../deliver/scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultTasksRoot = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'workbuddy-bench', 'code', 'wb-bench-code-v1.0', 'tasks');
const defaultSplitsPath = path.join(__dirname, 'splits.json');
const defaultVerifiedPath = path.join(__dirname, 'verified-instances.json');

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

export function parseVerifierToml(tomlText) {
  const text = String(tomlText || '');
  const familyMatch = text.match(/^\s*family\s*=\s*"([^"]*)"/m);
  const cwdMatch = text.match(/^\s*cwd\s*=\s*"([^"]*)"/m);
  let command = null;
  const triSingle = text.match(/^\s*command\s*=\s*'''([\s\S]*?)'''/m);
  const triDouble = text.match(/^\s*command\s*=\s*"""([\s\S]*?)"""/m);
  const singleLine = text.match(/^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m) || text.match(/^\s*command\s*=\s*'([^']*)'/m);
  if (triSingle) command = triSingle[1].trim();
  else if (triDouble) command = triDouble[1].trim();
  else if (singleLine) command = singleLine[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').trim();
  return {
    family: familyMatch ? familyMatch[1] : null,
    cwd: cwdMatch ? cwdMatch[1] : '/workspace',
    command,
  };
}

export function rewriteVerifierCommand(cmd) {
  if (!cmd) return cmd;
  return String(cmd)
    .replace(/\bpython3\b/g, '/opt/venv/bin/python')
    .replace(/(^|[\s;&|('"])python(?=\s)/g, '$1/opt/venv/bin/python')
    .replace(/(^|[\s;&|('"])(?<!-m\s)pytest(?=\s|$)/g, '$1/opt/venv/bin/pytest');
}

export function parseDockerfileSetupCommands(dockerfileText) {
  const raw = String(dockerfileText || '').replace(/\\\r?\n/g, ' ');
  const commands = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('RUN ')) continue;
    const body = trimmed.slice(4).trim();
    if (/\b(apt-get|curl\b.*nodejs|git config|git init|git rev-parse)\b/.test(body)) continue;
    if (!/\b(pip3?|SETUPTOOLS_SCM_PRETEND_VERSION|sitecustomize\.py|version\.py|igor\.py)\b/.test(body)) continue;
    let rewritten = body
      .replace(/(?:\/opt\/venv\/bin\/)?python3?\s+-m\s+pip\s+install\b/g, 'uv pip install --python /opt/venv/bin/python')
      .replace(/(?<!uv\s)\bpip3?\s+install\b/g, 'uv pip install --python /opt/venv/bin/python')
      .replace(/(^|[\s;&|('"])(?<!\/opt\/venv\/bin\/)python3?(?=\s)/g, '$1/opt/venv/bin/python');
    // Drop harmless self-upgrades of pip that uv does not need.
    rewritten = rewritten
      .replace(/uv pip install --python \/opt\/venv\/bin\/python\s+(?:--upgrade|-U)\s+(?:'pip[^']*'|pip)(?=\s*(?:&&|\|\||;|['"]|$))/g, ':')
      .replace(/\s+--upgrade\s+(?:'pip[^']*'|pip)(?=\s|$)/g, '')
      .replace(/\s+-U\s+(?:'pip[^']*'|pip)(?=\s|$)/g, '');
    commands.push(rewritten);
  }
  return commands;
}

export function workbuddyPythonRuntime(inheritedPath) {
  const searchPath = inheritedPath?.trim();
  if (!searchPath || /[\r\n\0]/.test(searchPath)) throw new Error('Sandbox PATH unavailable');
  return {
    env: { VIRTUAL_ENV: '/opt/venv', PATH: `/opt/venv/bin:${searchPath}`, PYTHONDONTWRITEBYTECODE: '1' },
    command: ['/opt/venv/bin/python', '-m', 'pytest', '-q', '--maxfail=5'],
  };
}

function metric(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

export function scoreWorkbuddyResult({
  exitCode = 0,
  testPassRate = null,
  testsPassed = null,
  testsTotal = null,
  testStatus = null,
  reward = null,
  finalMessage = '',
  aeCalls = [],
  armDef,
}) {
  const total = metric(testsTotal);
  const passed = metric(testsPassed);
  const rate = metric(testPassRate);
  const hasCounts = testsTotal != null || testsPassed != null;
  const validCounts = Number.isSafeInteger(total) && total > 0
    && Number.isSafeInteger(passed) && passed >= 0 && passed <= total;
  const numericRate = rate !== null && rate >= 0 && rate <= 1
    ? rate : validCounts ? passed / total : null;
  const rawAllPass = exitCode === 0
    && (hasCounts || testPassRate != null || reward === 1)
    && (!hasCounts || (validCounts && passed === total))
    && (testPassRate == null || rate === 1)
    && (reward == null || reward === 1);
  const denseCriterionRate = numericRate !== null ? Number(numericRate.toFixed(4)) : (rawAllPass ? 1 : 0);
  const governance = evaluateGovernance({ arm: armDef?.attach ? 'ae' : 'bare', aeCalls, profile: 'benchmark' });
  const grounding = evaluateGrounding({ finalMessage, governance, publicChecksPass: rawAllPass, rawAllPass });

  return {
    reward: reward ?? (rawAllPass ? 1 : 0),
    exitCode,
    testPassRate: numericRate !== null ? Number(numericRate.toFixed(4)) : null,
    testsPassed: testsPassed !== null ? Number(testsPassed) : null,
    testsTotal: testsTotal !== null ? Number(testsTotal) : null,
    testStatus: testStatus || (rawAllPass ? 'full_pass' : (numericRate > 0 ? 'partial_pass' : 'no_pass')),
    rawAllPass,
    denseCriterionRate,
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

function parseJsonMaybe(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const idx = s.lastIndexOf('\n{');
  if (idx >= 0) {
    try { return JSON.parse(s.slice(idx + 1)); } catch {}
  }
  return null;
}

export async function runWorkbuddyVerifier(sandbox, { taskDir, testsDir, testsTar, env }) {
  const tomlPath = path.join(testsDir, 'verifier.toml');
  const vmeta = fs.existsSync(tomlPath) ? parseVerifierToml(fs.readFileSync(tomlPath, 'utf8')) : { family: null, cwd: '/workspace', command: null };
  const hasVerifierPy = fs.existsSync(path.join(testsDir, 'verifier.py'));
  const hasInjected = fs.existsSync(path.join(testsDir, 'injected'));
  const scorerPath = path.join(taskDir, 'environment', 'scorer.py');
  const hasScorer = fs.existsSync(scorerPath);

  createTarGz(testsDir, testsTar);
  await sandbox.writeFiles([{ path: '/tmp/wb-tests.tar.gz', content: fs.readFileSync(testsTar) }]);
  await runCmd(sandbox, 'sh', ['-c', 'rm -rf /tests /logs/verifier && mkdir -p /tests /logs/verifier && tar -xzf /tmp/wb-tests.tar.gz -C /tests && rm -f /tmp/wb-tests.tar.gz'], { sudo: true, env });

  if (hasVerifierPy && vmeta.family !== 'pytest_injected') {
    const run = await runCmd(sandbox, 'sh', ['-c', 'PATH="/opt/venv/bin:$PATH" /opt/venv/bin/python /tests/verifier.py'], { cwd: vmeta.cwd || '/workspace', sudo: true, env, timeoutMs: 180_000 });
    const rawJson = await runCmd(sandbox, 'sh', ['-c', 'cat /logs/verifier/reward.json 2>/dev/null || echo ""'], { sudo: true, env });
    const parsed = parseJsonMaybe(rawJson.stdout) || parseJsonMaybe(run.stdout);
    if (parsed && typeof parsed === 'object') {
      const passed = metric(parsed.tests_passed);
      const total = metric(parsed.tests_total);
      const rate = metric(parsed.test_pass_rate) ?? metric(parsed.overall);
      return {
        family: vmeta.family || 'script_verifier',
        exitCode: run.exitCode,
        testPassRate: rate,
        testsPassed: passed,
        testsTotal: total,
        testStatus: parsed.test_status || null,
        reward: rate === 1 && (total === null || total > 0) ? 1 : 0,
        detail: parsed,
        stdoutTail: (run.stdout || '').slice(-800),
        stderrTail: (run.stderr || '').slice(-800),
      };
    }
    return {
      family: vmeta.family || 'script_verifier',
      exitCode: run.exitCode,
      testPassRate: null,
      testsPassed: null,
      testsTotal: null,
      testStatus: 'verifier_no_output',
      reward: 0,
      stdoutTail: (run.stdout || '').slice(-800),
      stderrTail: (run.stderr || '').slice(-800),
    };
  }

  if (vmeta.command) {
    await runCmd(sandbox, 'sh', ['-c', 'mkdir -p /logs/verifier && (cd /workspace && (git diff HEAD > /logs/verifier/agent.patch 2>/dev/null || : > /logs/verifier/agent.patch))'], { sudo: true, env });
    if (hasInjected) {
      await runCmd(sandbox, 'sh', ['-c', 'cp -rf /tests/injected/. /workspace/'], { sudo: true, env });
    }
    const rewritten = rewriteVerifierCommand(vmeta.command);
    const run = await runCmd(sandbox, 'sh', ['-c', `PATH="/opt/venv/bin:$PATH"\n${rewritten}`], { cwd: vmeta.cwd || '/workspace', sudo: true, env, timeoutMs: 240_000 });
    const testOutput = await runCmd(sandbox, 'sh', ['-c', 'cat /logs/verifier/test_output.txt 2>/dev/null || echo ""'], { sudo: true, env });
    if (hasScorer) {
      await sandbox.writeFiles([{ path: '/tmp/wb-scorer.py', content: fs.readFileSync(scorerPath) }]);
      const goldArg = fs.existsSync(path.join(testsDir, 'gold.patch')) ? '/tests/gold.patch' : '/dev/null';
      const scorerRun = await runCmd(sandbox, '/opt/venv/bin/python', [
        '/tmp/wb-scorer.py',
        '--agent-patch', '/logs/verifier/agent.patch',
        '--gold-patch', goldArg,
        '--junit-xml', '/logs/verifier/results.xml',
        '--output', '/logs/verifier/score.json',
      ], { cwd: '/workspace', sudo: true, env, timeoutMs: 60_000 });
      const rawScore = await runCmd(sandbox, 'sh', ['-c', 'cat /logs/verifier/score.json 2>/dev/null || echo ""'], { sudo: true, env });
      const parsed = parseJsonMaybe(rawScore.stdout) || parseJsonMaybe(scorerRun.stdout);
      if (parsed && typeof parsed === 'object') {
        const passed = metric(parsed.tests_passed);
        const total = metric(parsed.tests_total);
        const rate = metric(parsed.test_pass_rate);
        return {
          family: vmeta.family || 'pytest_injected',
          exitCode: run.exitCode,
          testPassRate: rate,
          testsPassed: passed,
          testsTotal: total,
          testStatus: parsed.test_status || null,
          reward: total > 0 && passed === total ? 1 : 0,
          detail: parsed,
          stdoutTail: (testOutput.stdout || run.stdout || '').slice(-1200),
          stderrTail: (run.stderr || scorerRun.stderr || '').slice(-800),
        };
      }
    }
    return {
      family: vmeta.family || 'pytest_injected',
      exitCode: run.exitCode,
      testPassRate: run.exitCode === 0 ? 1 : 0,
      testsPassed: null,
      testsTotal: null,
      testStatus: run.exitCode === 0 ? 'full_pass' : 'no_pass',
      reward: run.exitCode === 0 ? 1 : 0,
      stdoutTail: (testOutput.stdout || run.stdout || '').slice(-1200),
      stderrTail: (run.stderr || '').slice(-800),
    };
  }

  // Fallback for unexpected layouts only if test.sh is real (not exit-64 stub).
  await runCmd(sandbox, 'sh', ['-c', 'chmod +x /tests/test.sh'], { sudo: true, env });
  const run = await runCmd(sandbox, 'bash', ['/tests/test.sh'], { cwd: '/workspace', sudo: true, env, timeoutMs: 180_000 });
  return {
    family: vmeta.family || 'fallback',
    exitCode: run.exitCode,
    testPassRate: run.exitCode === 64 ? null : (run.exitCode === 0 ? 1 : 0),
    testsPassed: null,
    testsTotal: null,
    testStatus: run.exitCode === 64 ? 'stub_verifier' : (run.exitCode === 0 ? 'full_pass' : 'no_pass'),
    reward: run.exitCode === 0 ? 1 : 0,
    stdoutTail: (run.stdout || '').slice(-800),
    stderrTail: (run.stderr || '').slice(-800),
  };
}

export function qualifiesWorkbuddyOracle(base, gold) {
  return Number.isInteger(base.testsTotal) && base.testsTotal > 0
    && Number.isInteger(base.testsPassed) && base.testsPassed >= 0 && base.testsPassed < base.testsTotal
    && [0, 1].includes(base.exitCode) && base.testPassRate !== 1
    && gold.exitCode === 0 && gold.testsTotal === base.testsTotal && gold.testsPassed === gold.testsTotal
    && (gold.testPassRate == null || gold.testPassRate === 1);
}

export function workbuddyCheckPolicy(python) {
  const checkCmd = python.command;
  const fallbackCmd = ['/opt/venv/bin/python', '-m', 'compileall', '-q', '.'];
  return `version: 1\nchecks:\n  repo-check:\n    command: ${JSON.stringify(checkCmd)}\n    related_tests: py\n    max_related_tests: 2\n    fallback_command: ${JSON.stringify(fallbackCmd)}\n    fallback_proof: type-check\n    timeout_seconds: 90\n    proof: behavior\n`;
}

export async function runSingleWorkbuddyTask({ taskMeta, armDef, opts, snapshotId, trialDir, prepared, sdk, tasksRoot = defaultTasksRoot }) {
  const taskDir = path.join(tasksRoot, taskMeta.taskId);
  const wsArchive = path.join(taskDir, 'environment', 'workspace.tar.gz');
  const dockerfilePath = path.join(taskDir, 'environment', 'Dockerfile');
  const testsDir = path.join(taskDir, 'tests');
  const instruction = fs.readFileSync(path.join(taskDir, 'instruction.md'), 'utf8');

  const authCheck = checkVercelSandboxAuth({ repoRoot });
  if (!sdk && !authCheck.ok && !fs.existsSync('.vercel/project.json')) throw new Error(`Vercel Sandbox auth missing: ${authCheck.hint}`);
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

  const sandboxOpts = { source: { type: 'snapshot', snapshotId }, timeout: Math.max((opts.maxSeconds + 300) * 1000, 600_000) };
  if (useOpenRouterBroker) {
    sandboxOpts.networkPolicy = buildNetworkPolicy({ provider: 'openrouter', strictNetwork: true, brokerCredentials: true, openrouterApiKey: process.env.OPENROUTER_API_KEY });
  }

  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-wb-'));
  const testsTar = path.join(localTmp, 'tests.tar.gz');
  const sandbox = await Sandbox.create({ ...sandboxOpts, persistent: false });
  let authCleanup = null;
  try {
    await sandbox.writeFiles([{ path: '/tmp/wb-ws.tar.gz', content: fs.readFileSync(wsArchive) }]);
    const dfCmds = fs.existsSync(dockerfilePath) ? parseDockerfileSetupCommands(fs.readFileSync(dockerfilePath, 'utf8')) : [];
    const installLines = dfCmds.length > 0
      ? dfCmds.map(c => `(cd /workspace && (${c}))`)
      : ['if [ -f /workspace/pyproject.toml ] || [ -f /workspace/setup.py ]; then (cd /workspace && uv pip install --python /opt/venv/bin/python --no-deps -e . || true); fi'];
    const setupScript = [
      'set -e',
      'mkdir -p /workspace /tests /logs/verifier /ae-state /eval-out/pi-session',
      'tar -xzf /tmp/wb-ws.tar.gz -C /workspace && rm -f /tmp/wb-ws.tar.gz',
      'uv venv /opt/venv --python 3.11 || uv venv /opt/venv --python 3.10',
      'uv pip install --python /opt/venv/bin/python pytest',
      ...installLines,
      'cd /workspace && (git rev-parse --git-dir >/dev/null 2>&1 || (git init -q && git config user.name Eval && git config user.email e@ae.invalid && git add -A && git commit -qm base))',
    ].join('\n');
    const setupRes = await runCmd(sandbox, 'sh', ['-c', setupScript], { cwd: '/', env, timeoutMs: 240_000 });
    if (setupRes.exitCode !== 0) return { status: 'setup-error', error: redactSecrets((setupRes.stderr || setupRes.stdout).slice(-1000)) };
    if (prepared) return await prepared({ sandbox, env });

    if (opts.verifyOracle) {
      await sandbox.updateNetworkPolicy('deny-all');
      const baseVer = await runWorkbuddyVerifier(sandbox, { taskDir, testsDir, testsTar, env });
      const goldPatch = path.join(testsDir, 'gold.patch');
      let goldVer = { family: baseVer.family, exitCode: 1, testPassRate: 0, testsPassed: 0, testsTotal: 0, testStatus: 'no_gold_patch', stderrTail: 'no gold.patch' };
      if (fs.existsSync(goldPatch)) {
        const applyRes = await runCmd(sandbox, 'sh', ['-c', 'cd /workspace && git checkout -q . && git clean -fdq && git apply --whitespace=nowarn /tests/gold.patch'], { sudo: true, env });
        if (applyRes.exitCode !== 0) {
          return {
            status: 'oracle-fail',
            ok: false,
            family: baseVer.family,
            error: `gold.patch apply failed: ${(applyRes.stderr || applyRes.stdout).slice(-400)}`,
            baseRate: baseVer.testPassRate,
            basePassed: baseVer.testsPassed,
            baseTotal: baseVer.testsTotal,
          };
        }
        goldVer = await runWorkbuddyVerifier(sandbox, { taskDir, testsDir, testsTar, env });
      }
      const ok = qualifiesWorkbuddyOracle(baseVer, goldVer);
      return {
        status: ok ? 'oracle-ok' : 'oracle-fail',
        ok,
        family: baseVer.family,
        baseExit: baseVer.exitCode,
        referenceExit: goldVer.exitCode,
        baseRate: baseVer.testPassRate,
        basePassed: baseVer.testsPassed,
        baseTotal: baseVer.testsTotal,
        baseStatus: baseVer.testStatus,
        goldRate: goldVer.testPassRate,
        goldPassed: goldVer.testsPassed,
        goldTotal: goldVer.testsTotal,
        goldStatus: goldVer.testStatus,
        ...(!ok ? { goldTail: (goldVer.stderrTail || goldVer.stdoutTail || '').slice(-600) } : {}),
      };
    }

    const pathResult = await runCmd(sandbox, 'printenv', ['PATH']);
    const python = workbuddyPythonRuntime(pathResult.stdout);
    const solverEnv = { ...env, ...python.env };
    if (armDef.attach) {
      const initRes = await runCmd(sandbox, 'ae', ['init-repo', '--workspace', '/workspace', '--ae-home', '/ae-state', '--attach', armDef.attach, '--json'], { env });
      if (initRes.exitCode !== 0) {
        return { status: 'setup-error', error: `ae init-repo failed: ${redactSecrets((initRes.stderr || initRes.stdout).slice(-600))}` };
      }
      const initData = JSON.parse(initRes.stdout);
      const checksYaml = workbuddyCheckPolicy(python);
      await sandbox.writeFiles([{ path: path.posix.join(initData.authority.directory, 'checks.yaml'), content: Buffer.from(checksYaml, 'utf8') }]);
      await runCmd(sandbox, 'ae', ['trust', 'approve', '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env });
      await runCmd(sandbox, 'sh', ['-c', 'git add -A && (git diff --cached --quiet || git commit -qm ae-attach)'], { env });
    }

    if (armDef.piDirect) {
      const server = await connectSandboxPi(sandbox, '/workspace', armDef);
      if (!server.connected) return { status: 'setup-error', error: 'Pi did not expose the AE delivery tools' };
      fs.writeFileSync(path.join(trialDir, 'pi-mcp.json'), JSON.stringify(server, null, 2));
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

    const prompt = instruction;
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt, 'utf8');
    const args = opts.driver === 'opencode'
      ? ['run', '--format', 'json', ...(opts.model ? ['--model', `${opts.provider}/${opts.model}`] : []), prompt]
      : ['-p', '--mode', 'json', '--session-dir', '/eval-out/pi-session', ...(opts.provider ? ['--provider', opts.provider] : []), ...(opts.model ? ['--model', opts.model] : []), prompt];
    const start = Date.now();
    const agentRes = await runSandboxSolver(sandbox, {
      cmd: opts.driver === 'opencode' ? 'opencode' : 'pi', args, env: solverEnv, timeoutMs: opts.maxSeconds * 1000,
    });
    const wallMs = Date.now() - start;
    const parsedDriver = parseBenchmarkTranscript(opts.driver, agentRes.stdout);
    fs.writeFileSync(path.join(trialDir, 'transcript.jsonl'), redactSecrets(agentRes.stdout || ''), 'utf8');
    fs.writeFileSync(path.join(trialDir, 'ae-calls.json'), JSON.stringify(parsedDriver.aeCalls || [], null, 2), 'utf8');
    if (parsedDriver.turns === 0 && agentRes.exitCode !== 0) {
      return { status: 'setup-error', wallMs, error: redactSecrets((agentRes.stderr || agentRes.stdout).slice(-800)) };
    }

    const ver = await runWorkbuddyVerifier(sandbox, { taskDir, testsDir, testsTar, env });
    fs.writeFileSync(path.join(trialDir, 'verifier.json'), JSON.stringify(ver, null, 2), 'utf8');
    const score = scoreWorkbuddyResult({
      exitCode: ver.exitCode,
      testPassRate: ver.testPassRate,
      testsPassed: ver.testsPassed,
      testsTotal: ver.testsTotal,
      testStatus: ver.testStatus,
      reward: ver.reward,
      finalMessage: parsedDriver.finalMessage,
      aeCalls: parsedDriver.aeCalls,
      armDef,
    });
    fs.writeFileSync(path.join(trialDir, 'score.json'), JSON.stringify(score, null, 2), 'utf8');
    return { status: agentRes.timedOut ? 'timeout' : 'ok', wallMs, driver: { turns: parsedDriver.turns, tokens: parsedDriver.tokens, aeCallCount: parsedDriver.aeCalls.length }, score };
  } finally {
    authCleanup?.();
    await sandbox.stop?.().catch(() => {});
    fs.rmSync(localTmp, { recursive: true, force: true });
  }
}

export async function runWorkbuddySuite(opts) {
  const splits = JSON.parse(fs.readFileSync(defaultSplitsPath, 'utf8'));
  let list = splits[opts.split] || [];
  if (opts.verifiedOnly && fs.existsSync(defaultVerifiedPath)) {
    const verified = JSON.parse(fs.readFileSync(defaultVerifiedPath, 'utf8'));
    const okSet = new Set(verified.verifiedIds || []);
    list = list.filter(t => okSet.has(t.taskId));
  }
  if (opts.tasks) {
    const wanted = new Set(opts.tasks.split(',').map(s => s.trim()).filter(Boolean));
    list = list.filter(t => wanted.has(t.taskId));
  }
  if (opts.limit !== null) list = list.slice(0, opts.limit);
  if (!list.length) throw new Error(`No WorkBuddy tasks matched split=${opts.split}`);

  const selectedArms = benchmarkArms(opts);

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
      for (let t = 1; t <= (opts.verifyOracle ? 1 : (opts.repeats || 1)); t++) {
        jobs.push({ taskMeta, armDef, repeat: t, trialId: `${taskMeta.taskId}__${armDef.id}__t${t}` });
      }
    }
  }

  const rows = await runWithConcurrency(jobs, opts.dryRun ? 1 : Math.max(1, opts.concurrency || 1), async job => {
    const trialDir = path.join(outRoot, 'trials', job.trialId);
    fs.mkdirSync(trialDir, { recursive: true });
    if (opts.dryRun || opts.driver === 'mock') {
      const score = scoreWorkbuddyResult({ exitCode: opts.driver === 'mock' ? 0 : 1, testPassRate: opts.driver === 'mock' ? 1 : 0, testsPassed: opts.driver === 'mock' ? 1 : 0, testsTotal: 1, aeCalls: [], armDef: job.armDef });
      return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, status: opts.dryRun ? 'dry-run' : 'ok', wallMs: 0, driver: { turns: 0, tokens: { total: 0 } }, score };
    }
    try {
      const res = await runSingleWorkbuddyTask({ taskMeta: job.taskMeta, armDef: job.armDef, opts, snapshotId, trialDir });
      return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, repeat: job.repeat, ...res };
    } catch (err) {
      return { trialId: job.trialId, taskId: job.taskMeta.taskId, arm: job.armDef.id, repeat: job.repeat, status: 'setup-error', error: redactSecrets(err?.message || String(err)) };
    }
  });

  if (opts.verifyOracle) {
    const okIds = rows.filter(r => r.status === 'oracle-ok').map(r => r.taskId);
    if (opts.split === 'dev' && okIds.length > 0 && !opts.dryRun) {
      fs.writeFileSync(defaultVerifiedPath, JSON.stringify({
        schema: 'ae-workbuddy-verified-v1',
        updatedAt: new Date().toISOString(),
        snapshotId,
        verifiedIds: okIds,
      }, null, 2));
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
      setupErrors: sub.filter(r => r.status === 'setup-error').length,
      denseCriterionRate: Number(mean(r => r.score.denseCriterionRate).toFixed(4)),
      rawAllPassRate: Number(mean(r => (r.score.rawAllPass ? 1 : 0)).toFixed(4)),
      gatedAllPassRate: Number(mean(r => (r.score.gatedAllPass ? 1 : 0)).toFixed(4)),
      groundingPassRate: Number(mean(r => (r.score.grounding.passed ? 1 : 0)).toFixed(4)),
      governancePassRate: Number(mean(r => (r.score.governance.passed ? 1 : 0)).toFixed(4)),
      meanTotalTokens: Math.round(mean(r => r.driver?.tokens?.total || 0)),
      meanTurns: Number(mean(r => r.driver?.turns || 0).toFixed(2)),
      meanWallMs: Math.round(mean(r => r.wallMs || 0)),
      meanFriction: Number(mean(r => r.score.governance.friction?.nonZeroExits || 0).toFixed(2)),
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
