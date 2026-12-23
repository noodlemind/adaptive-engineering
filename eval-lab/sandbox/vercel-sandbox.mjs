import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { packAeTarball, redactSecrets } from '../docker/run-container.mjs';

const DEFAULT_SNAPSHOT_CACHE = 'vercel-snapshot.json';

export async function loadVercelSandboxSdk(sdkOverride = null) {
  if (sdkOverride) return sdkOverride;
  try {
    return await import('@vercel/sandbox');
  } catch (err) {
    throw new Error(
      `Vercel Sandbox SDK (@vercel/sandbox) is not installed. Install it via: npm --prefix eval-lab install (${err.message})`,
    );
  }
}

export function loadLocalEnvFiles(paths = []) {
  const loaded = [];
  for (const filePath of paths) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (Object.hasOwn(process.env, key) && process.env[key]) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
      loaded.push(key);
    }
  }
  return loaded;
}

export function checkVercelSandboxAuth({ repoRoot = null } = {}) {
  if (repoRoot) {
    loadLocalEnvFiles([
      path.join(repoRoot, 'eval-lab', '.env.local'),
      path.join(repoRoot, '.env.local'),
    ]);
  }
  if (process.env.VERCEL_OIDC_TOKEN) {
    return { ok: true, mode: 'oidc', hint: null };
  }
  if (process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID && process.env.VERCEL_TEAM_ID) {
    return { ok: true, mode: 'token', hint: null };
  }
  return {
    ok: false,
    mode: 'missing',
    hint: 'Run `vercel link && vercel env pull eval-lab/.env.local` (sets VERCEL_OIDC_TOKEN), or export VERCEL_TOKEN, VERCEL_PROJECT_ID, and VERCEL_TEAM_ID.',
  };
}

export function buildNetworkPolicy({
  provider = 'github-copilot',
  strictNetwork = false,
  brokerCredentials = false,
  openrouterApiKey = null,
} = {}) {
  if (provider === 'openrouter' && brokerCredentials && openrouterApiKey) {
    return {
      allow: {
        'openrouter.ai': [
          {
            transform: [
              {
                headers: {
                  Authorization: `Bearer ${openrouterApiKey}`,
                },
              },
            ],
          },
        ],
      },
    };
  }
  if (!strictNetwork) return 'allow-all';
  if (provider === 'github-copilot') {
    return {
      allow: [
        'api.githubcopilot.com',
        '*.githubcopilot.com',
        'api.github.com',
        'github.com',
        'copilot-proxy.githubusercontent.com',
      ],
    };
  }
  if (provider === 'openrouter') {
    return { allow: ['openrouter.ai'] };
  }
  return 'allow-all';
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function cmdOutput(result, streamName) {
  const val = result?.[streamName];
  if (typeof val === 'function') return String((await val.call(result)) || '');
  return String(val || '');
}

// Keep the command handle when the blocking runCommand stream ends early.
// A second wait observes the same process under the original deadline.
export async function runSandboxSolver(sandbox, {
  cmd, args = [], cwd = '/workspace', env = {}, timeoutMs, signal = AbortSignal.timeout(timeoutMs),
}) {
  signal.throwIfAborted();
  const command = await sandbox.runCommand({ cmd, args, cwd, env, detached: true, signal });
  let result = command;
  let timedOut = false;
  if (!Number.isInteger(command.exitCode)) {
    for (let attempt = 0; ; attempt++) {
      try {
        result = await command.wait({ signal });
        break;
      } catch (err) {
        if (signal.aborted) {
          timedOut = true;
          const cleanup = AbortSignal.timeout(15_000);
          await command.kill('SIGKILL', { abortSignal: cleanup });
          result = await command.wait({ signal: cleanup });
          break;
        }
        if (attempt || !/stream ended before command finished|ECONNRESET|fetch failed|socket hang up/i.test(err.message)) throw err;
      }
    }
  }
  if (!Number.isInteger(result.exitCode)) throw new Error('Sandbox solver ended without an exit code');
  return {
    exitCode: timedOut ? 124 : result.exitCode,
    stdout: await cmdOutput(result, 'stdout'),
    stderr: await cmdOutput(result, 'stderr'),
    timedOut,
  };
}

async function readRemoteBuffer(sandbox, remotePath) {
  if (typeof sandbox.readFileToBuffer === 'function') {
    try {
      return await sandbox.readFileToBuffer({ path: remotePath });
    } catch {
      return await sandbox.readFileToBuffer(remotePath);
    }
  }
  if (typeof sandbox.fs?.readFile === 'function') {
    return Buffer.from(await sandbox.fs.readFile(remotePath));
  }
  throw new Error('Vercel Sandbox instance does not expose readFileToBuffer or fs.readFile');
}

function createTarGz(sourceDir, outFile) {
  const res = spawnSync('tar', ['--exclude=._*', '-czf', outFile, '-C', sourceDir, '.'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (res.error || res.status !== 0) {
    throw new Error(`tar create failed for ${sourceDir}: ${res.error?.message || res.stderr}`);
  }
}

function extractTarGz(archiveFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const res = spawnSync('tar', ['-xzf', archiveFile, '-C', destDir], { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`tar extract failed for ${archiveFile}: ${res.error?.message || res.stderr}`);
  }
}

export async function ensureVercelSnapshot({
  repoRoot,
  piPackage = '@earendil-works/pi-coding-agent',
  opencodePackage = 'opencode-ai',
  profile = 'default',
  cacheDir = path.join(repoRoot, 'eval-lab', '.cache'),
  runtime = 'node24',
  forceRebuild = false,
  sdk = null,
} = {}) {
  const tarball = packAeTarball({ repoRoot, cacheDir });
  const cacheName = profile === 'default' ? DEFAULT_SNAPSHOT_CACHE : `vercel-snapshot-${profile}.json`;
  const cachePath = path.join(cacheDir, cacheName);
  if (!forceRebuild) {
    const cached = readJsonIfExists(cachePath);
    if (
      cached?.snapshotId &&
      cached.tarballSha256 === tarball.sha256 &&
      cached.piPackage === piPackage &&
      cached.runtime === runtime &&
      (cached.profile || 'default') === profile
    ) {
      return { ...cached, cached: true, tarball };
    }
  }

  if (!sdk) {
    const authCheck = checkVercelSandboxAuth({ repoRoot });
    if (!authCheck.ok) {
      throw new Error(`Vercel Sandbox authentication missing: ${authCheck.hint}`);
    }
  }
  const { Sandbox } = await loadVercelSandboxSdk(sdk);
  const sandbox = await Sandbox.create({ runtime, timeout: 600_000 });
  let snapshotted = false;
  try {
    await sandbox.writeFiles([
      { path: '/tmp/clype-ae.tgz', content: fs.readFileSync(tarball.tgzPath) },
    ]);
    const setupSteps = [
      { cmd: 'npm', args: ['install', '-g', piPackage, '/tmp/clype-ae.tgz'], sudo: true, timeoutMs: 300_000 },
    ];
    if (profile === 'benchmarks') {
      setupSteps.push(
        {
          cmd: 'sh',
          args: ['-c', `command -v git >/dev/null && command -v patch >/dev/null && command -v tar >/dev/null && command -v curl >/dev/null || (command -v dnf >/dev/null && dnf install -y git patch tar gzip curl findutils || true)`],
          sudo: true,
          timeoutMs: 180_000,
        },
        {
          cmd: 'sh',
          args: ['-c', `npm install -g ${opencodePackage} || echo "WARN: opencode install failed (non-fatal)"`],
          sudo: true,
          timeoutMs: 180_000,
        },
        {
          cmd: 'sh',
          args: ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh && /usr/local/bin/uv --version'],
          sudo: true,
          timeoutMs: 180_000,
        },
        {
          cmd: 'sh',
          args: ['-c', 'if command -v uv >/dev/null; then uv python install 3.11 3.10 || true; fi && (command -v python3 >/dev/null || (command -v dnf >/dev/null && dnf install -y python3 || true))'],
          sudo: true,
          timeoutMs: 180_000,
        },
      );
    }
    setupSteps.push(
      { cmd: 'sh', args: ['-c', 'rm -f /tmp/clype-ae.tgz && mkdir -p /workspace /ae-state /eval-out && OWNER=$(stat -c %u:%g /vercel/sandbox 2>/dev/null || echo "${SUDO_UID:-1000}:${SUDO_GID:-1000}") && chown -R "$OWNER" /workspace /ae-state /eval-out'], sudo: true, timeoutMs: 60_000 },
      { cmd: 'ae', args: ['--version'], sudo: false, timeoutMs: 30_000 },
      { cmd: 'pi', args: ['--version'], sudo: false, timeoutMs: 30_000 },
    );
    if (profile === 'benchmarks') {
      setupSteps.push(
        { cmd: 'sh', args: ['-c', 'echo "uv=$(uv --version 2>/dev/null || echo missing) opencode=$(opencode --version 2>/dev/null || echo missing) python3=$(python3 --version 2>/dev/null || echo missing) git=$(git --version 2>/dev/null || echo missing)"'], sudo: false, timeoutMs: 30_000 },
      );
    }
    for (const step of setupSteps) {
      const res = await sandbox.runCommand({
        cmd: step.cmd,
        args: step.args,
        ...(step.sudo ? { sudo: true } : {}),
        signal: AbortSignal.timeout(step.timeoutMs),
      });
      if (res.exitCode !== 0) {
        const errOut = await cmdOutput(res, 'stderr');
        const stdOut = await cmdOutput(res, 'stdout');
        throw new Error(`Vercel Sandbox snapshot setup failed on "${step.cmd} ${step.args.join(' ')}": ${errOut || stdOut}`);
      }
    }
    const snap = await sandbox.snapshot();
    snapshotted = true;
    const record = {
      snapshotId: snap.snapshotId,
      tarballSha256: tarball.sha256,
      piPackage,
      profile,
      runtime,
      createdAt: new Date().toISOString(),
    };
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(record, null, 2), 'utf8');
    return { ...record, cached: false, tarball };
  } finally {
    if (!snapshotted) {
      await sandbox.stop?.().catch(() => {});
    }
  }
}

export async function runInVercelSandbox({
  snapshotId,
  workspaceDir,
  aeStateDir,
  outDir,
  command,
  phases = null,
  env = {},
  timeoutMs = 360_000,
  authFile = null,
  preRunCommands = null,
  provider = 'github-copilot',
  strictNetwork = false,
  brokerCredentials = undefined,
  repoRoot = null,
  runtime = 'node24',
  sdk = null,
} = {}) {
  const phaseList = Array.isArray(phases) && phases.length > 0
    ? phases
    : [{ command, timeoutMs, mutateFilesAfter: null }];
  for (const p of phaseList) {
    if (!Array.isArray(p.command) || p.command.length === 0) {
      throw new Error('runInVercelSandbox requires a non-empty command array');
    }
  }

  if (!sdk) {
    const authCheck = checkVercelSandboxAuth({ repoRoot });
    if (!authCheck.ok) {
      throw new Error(`Vercel Sandbox authentication missing: ${authCheck.hint}`);
    }
  }
  const useOpenRouterBroker = Boolean(
    provider === 'openrouter' &&
    env.OPENROUTER_API_KEY &&
    (brokerCredentials ?? true),
  );
  const secretValues = Object.values(env).filter(v => typeof v === 'string' && v.length > 0);
  const { Sandbox } = await loadVercelSandboxSdk(sdk);
  const createOpts = snapshotId
    ? { source: { type: 'snapshot', snapshotId }, timeout: Math.max(timeoutMs + 120_000, 300_000) }
    : { runtime, timeout: Math.max(timeoutMs + 120_000, 300_000) };
  if (useOpenRouterBroker || strictNetwork) {
    createOpts.networkPolicy = buildNetworkPolicy({
      provider,
      strictNetwork: true,
      brokerCredentials: useOpenRouterBroker,
      openrouterApiKey: env.OPENROUTER_API_KEY || null,
    });
  }

  const localTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-vsb-'));
  const wsArchive = path.join(localTmp, 'workspace.tar.gz');
  const aeArchive = path.join(localTmp, 'ae-state.tar.gz');
  const returnArchive = path.join(localTmp, 'eval-return.tar.gz');

  const startedAt = Date.now();
  const sandbox = await Sandbox.create(createOpts);
  const sandboxId = sandbox.sandboxId || sandbox.name || null;

  let stdoutCombined = '';
  let stderrCombined = '';
  let exitCode = 0;
  let timedOut = false;

  try {
    createTarGz(workspaceDir, wsArchive);
    createTarGz(aeStateDir, aeArchive);

    const uploads = [
      { path: '/tmp/workspace.tar.gz', content: fs.readFileSync(wsArchive) },
      { path: '/tmp/ae-state.tar.gz', content: fs.readFileSync(aeArchive) },
    ];
    if (authFile && fs.existsSync(authFile)) {
      uploads.push({ path: '/tmp/pi-auth.json', content: fs.readFileSync(authFile) });
    }
    await sandbox.writeFiles(uploads);

    const unpackScript = [
      'mkdir -p /workspace /ae-state /eval-out/pi-session',
      'tar -xzf /tmp/workspace.tar.gz -C /workspace',
      'tar -xzf /tmp/ae-state.tar.gz -C /ae-state',
      'if [ -f /tmp/pi-auth.json ]; then mkdir -p "$HOME/.pi/agent" && mv /tmp/pi-auth.json "$HOME/.pi/agent/auth.json" && chmod 600 "$HOME/.pi/agent/auth.json"; fi',
      'rm -f /tmp/workspace.tar.gz /tmp/ae-state.tar.gz',
    ].join(' && ');
    const unpackRes = await sandbox.runCommand({ cmd: 'sh', args: ['-c', unpackScript], signal: AbortSignal.timeout(60_000) });
    if (unpackRes.exitCode !== 0) {
      throw new Error(`Sandbox unpack failed: ${await cmdOutput(unpackRes, 'stderr')}`);
    }

    // Secrets are supplied exclusively via env (never args). When firewall credential
    // brokering is active for OpenRouter, the real key stays outside the microVM.
    const safeEnv = {
      ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== null && String(v).length > 0).map(([k, v]) => [k, String(v)])),
      ...(useOpenRouterBroker ? { OPENROUTER_API_KEY: 'brokered-by-vercel-firewall' } : {}),
      AE_HOME: '/ae-state',
      HARNESS_HOME: '/ae-state',
      NO_COLOR: '1',
    };

    if (Array.isArray(preRunCommands) && preRunCommands.length > 0) {
      for (const pre of preRunCommands) {
        const preRes = await sandbox.runCommand({
          cmd: pre.cmd,
          args: pre.args || [],
          cwd: pre.cwd || '/workspace',
          env: safeEnv,
          signal: AbortSignal.timeout(pre.timeoutMs || 30_000),
        });
        if (preRes.exitCode !== 0 && !pre.allowFailure) {
          throw new Error(`Sandbox pre-run command failed (${pre.cmd} ${(pre.args || []).join(' ')}): ${await cmdOutput(preRes, 'stderr') || await cmdOutput(preRes, 'stdout')}`);
        }
      }
    }

    for (let i = 0; i < phaseList.length; i++) {
      const phase = phaseList[i];
      const phaseTimeout = phase.timeoutMs ?? timeoutMs;
      let res;
      try {
        res = await runSandboxSolver(sandbox, {
          cmd: phase.command[0],
          args: phase.command.slice(1),
          cwd: '/workspace',
          env: safeEnv,
          timeoutMs: phaseTimeout,
        });
      } catch (err) {
        if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(err.message)) {
          timedOut = true;
          exitCode = 124;
          stderrCombined += `\n${err.message}`;
          break;
        }
        throw err;
      }
      const { stdout: pOut, stderr: pErr } = res;
      stdoutCombined += (stdoutCombined ? '\n' : '') + pOut;
      stderrCombined += (stderrCombined ? '\n' : '') + pErr;
      exitCode = res.exitCode;
      if (res.timedOut) {
        timedOut = true;
        break;
      }

      if (phase.mutateFilesAfter && Object.keys(phase.mutateFilesAfter).length > 0) {
        const mutations = Object.entries(phase.mutateFilesAfter).map(([rel, content]) => ({
          path: path.posix.join('/workspace', rel.replace(/\\/g, '/')),
          content: Buffer.from(content, 'utf8'),
        }));
        await sandbox.writeFiles(mutations);
      }
    }

    // Pack updated workspace, ae-state, and eval-out to return to host for private local grading.
    const packReturnScript = 'tar --exclude="._*" -czf /tmp/eval-return.tar.gz -C / workspace ae-state eval-out';
    const packRes = await sandbox.runCommand({ cmd: 'sh', args: ['-c', packReturnScript], signal: AbortSignal.timeout(60_000) });
    if (packRes.exitCode === 0) {
      const buf = await readRemoteBuffer(sandbox, '/tmp/eval-return.tar.gz');
      if (buf && buf.length > 0) {
        fs.writeFileSync(returnArchive, buf);
        const extracted = path.join(localTmp, 'returned');
        extractTarGz(returnArchive, extracted);
        const retWs = path.join(extracted, 'workspace');
        const retAe = path.join(extracted, 'ae-state');
        const retOut = path.join(extracted, 'eval-out');
        const makeWritable = dir => {
          if (fs.existsSync(dir)) spawnSync('chmod', ['-R', 'u+w', dir]);
        };
        if (fs.existsSync(retWs)) {
          makeWritable(workspaceDir);
          fs.cpSync(retWs, workspaceDir, { recursive: true, force: true });
        }
        if (fs.existsSync(retAe)) {
          makeWritable(aeStateDir);
          fs.cpSync(retAe, aeStateDir, { recursive: true, force: true });
        }
        if (fs.existsSync(retOut)) {
          makeWritable(outDir);
          fs.cpSync(retOut, outDir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    await sandbox.stop?.().catch(() => {});
    fs.rmSync(localTmp, { recursive: true, force: true });
  }

  return {
    exitCode,
    stdout: redactSecrets(stdoutCombined, secretValues),
    stderr: redactSecrets(stderrCombined, secretValues),
    timedOut,
    wallMs: Date.now() - startedAt,
    sandboxId,
  };
}
