import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const SECRET_PATTERNS = [
  /\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bsk-or-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:ant|proj)?-?[A-Za-z0-9_-]{20,}\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{12,}/gi,
];

export function redactSecrets(input, extraSecrets = []) {
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    let out = input;
    for (const secret of extraSecrets) {
      if (typeof secret === 'string' && secret.length >= 6) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    for (const pattern of SECRET_PATTERNS) {
      out = out.replace(pattern, (match, prefix) => (typeof prefix === 'string' && /^bearer/i.test(prefix) ? `${prefix}[REDACTED]` : '[REDACTED]'));
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map(item => redactSecrets(item, extraSecrets));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (/^(?:authorization|api[_-]?key|token|secret|password|auth[_-]?header)$/i.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, extraSecrets);
      }
    }
    return out;
  }
  return input;
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function packAeTarball({ repoRoot, cacheDir }) {
  const packageDir = path.join(repoRoot, 'packages', 'ae');
  fs.mkdirSync(cacheDir, { recursive: true });
  const res = spawnSync('npm', ['pack', '--pack-destination', cacheDir, '--json'], {
    cwd: packageDir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`npm pack failed: ${res.error?.message || res.stderr || res.stdout}`);
  }
  const info = JSON.parse(res.stdout);
  const entry = Array.isArray(info) ? info[0] : info;
  const tgzPath = path.join(cacheDir, entry.filename);
  const files = Array.isArray(entry.files) ? entry.files.map(f => f.path) : [];
  const leaked = files.filter(p => /^eval(?:\/|$)|eval-lab(?:\/|$)/.test(p));
  if (leaked.length > 0) {
    fs.rmSync(tgzPath, { force: true });
    throw new Error(`Packed @clype/ae tarball leaked eval files: ${leaked.join(', ')}`);
  }
  return {
    tgzPath,
    filename: entry.filename,
    sha256: sha256File(tgzPath),
    fileCount: files.length,
  };
}

export function ensureEvalImage({ repoRoot, imageTag = 'ae-eval-lab:latest', piPackage = '@earendil-works/pi-coding-agent', cacheDir = path.join(repoRoot, 'eval-lab', '.cache') } = {}) {
  const packed = packAeTarball({ repoRoot, cacheDir });
  const dockerDir = path.join(repoRoot, 'eval-lab', 'docker');
  const buildCtx = fs.mkdtempSync(path.join(cacheDir, 'docker-ctx-'));
  try {
    fs.copyFileSync(path.join(dockerDir, 'Dockerfile'), path.join(buildCtx, 'Dockerfile'));
    fs.copyFileSync(packed.tgzPath, path.join(buildCtx, 'clype-ae.tgz'));
    const build = spawnSync('docker', [
      'build',
      '-t', imageTag,
      '--build-arg', `PI_PACKAGE=${piPackage}`,
      buildCtx,
    ], { encoding: 'utf8', timeout: 600_000 });
    if (build.error || build.status !== 0) {
      throw new Error(`docker build failed: ${build.error?.message || build.stderr || build.stdout}`);
    }
    return { imageTag, tarball: packed };
  } finally {
    fs.rmSync(buildCtx, { recursive: true, force: true });
  }
}

export function preparePerTrialAuthCopy(authMount) {
  if (!authMount || !fs.existsSync(authMount)) {
    return { copyPath: null, cleanup: () => {} };
  }
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmp, 'ae-docker-auth-'));
  const copyPath = path.join(tmpDir, 'auth.json');
  fs.copyFileSync(authMount, copyPath);
  fs.chmodSync(copyPath, 0o600);
  const cleanup = () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { copyPath, cleanup };
}

export function runInContainer({
  imageTag = 'ae-eval-lab:latest',
  workspaceDir,
  aeStateDir,
  outDir,
  command,
  env = {},
  timeoutMs = 360_000,
  authMount = null,
  network = 'bridge',
  maxBufferBytes = 32 * 1024 * 1024,
} = {}) {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('runInContainer requires a non-empty command array');
  }
  const containerName = `ae-eval-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const args = [
    'run', '--rm', '--init',
    '--name', containerName,
    '--network', network,
    '-v', `${path.resolve(workspaceDir)}:/workspace`,
    '-v', `${path.resolve(aeStateDir)}:/ae-state`,
    '-v', `${path.resolve(outDir)}:/eval-out`,
  ];
  const authCopy = preparePerTrialAuthCopy(authMount);
  if (authCopy.copyPath) {
    // Ephemeral writable copy lets Pi refresh short-lived Copilot tokens without mutating the host auth file.
    args.push('-v', `${authCopy.copyPath}:/home/agent/.pi/agent/auth.json`);
  }
  // Pass env names only (values inherited via spawn env) so secrets never appear in argv logs.
  const spawnEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && v !== null && String(v).length > 0) {
      args.push('-e', k);
      spawnEnv[k] = String(v);
    }
  }
  args.push(imageTag, ...command);

  return new Promise(resolve => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let killed = false;

    const child = spawn('docker', args, { env: spawnEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const stopContainer = () => {
      if (killed) return;
      killed = true;
      try { spawnSync('docker', ['kill', containerName], { stdio: 'ignore', timeout: 10_000 }); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    };
    const timer = setTimeout(() => { timedOut = true; stopContainer(); }, timeoutMs);
    const onSig = () => stopContainer();
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    const onChunk = target => chunk => {
      const text = chunk.toString('utf8');
      bytes += Buffer.byteLength(text);
      if (bytes <= maxBufferBytes) {
        if (target === 'stdout') stdout += text;
        else stderr += text;
      }
    };
    child.stdout.on('data', onChunk('stdout'));
    child.stderr.on('data', onChunk('stderr'));
    child.on('error', err => {
      clearTimeout(timer);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      authCopy.cleanup();
      resolve({ exitCode: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut, wallMs: Date.now() - startedAt, error: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      authCopy.cleanup();
      resolve({ exitCode: code, stdout, stderr, timedOut, wallMs: Date.now() - startedAt });
    });
  });
}
