import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  buildNetworkPolicy,
  checkVercelSandboxAuth,
  ensureVercelSnapshot,
  loadLocalEnvFiles,
  loadVercelSandboxSdk,
  runInVercelSandbox,
  runSandboxSolver,
} from '../sandbox/vercel-sandbox.mjs';
import { preparePerTrialAuthCopy } from '../docker/run-container.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function tempDir(t, prefix) {
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(realTmp, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeSdk({ throwOnCmd = null } = {}) {
  const calls = {
    create: [],
    writeFiles: [],
    runCommand: [],
    snapshot: 0,
    stop: 0,
    readFileToBuffer: [],
  };
  let nextId = 1;
  const fakeReturnTar = (workDir) => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ae-fake-ret-'));
    try {
      fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'ae-state'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'eval-out'), { recursive: true });
      if (workDir && fs.existsSync(workDir)) {
        fs.cpSync(workDir, path.join(tmp, 'workspace'), { recursive: true });
      }
      fs.writeFileSync(path.join(tmp, 'workspace', 'from-sandbox.txt'), 'ok', 'utf8');
      const archive = path.join(tmp, 'ret.tar.gz');
      const res = spawnSync('tar', ['-czf', archive, '-C', tmp, 'workspace', 'ae-state', 'eval-out'], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return fs.readFileSync(archive);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  let lastSourceWs = null;
  class Sandbox {
    constructor(opts) {
      this.sandboxId = `sbx_fake_${nextId++}`;
      this.opts = opts;
    }
    static async create(opts) {
      calls.create.push(opts);
      return new Sandbox(opts);
    }
    async writeFiles(files) {
      calls.writeFiles.push(files.map(f => ({ path: f.path, bytes: f.content.length, text: Buffer.from(f.content).toString('utf8').slice(0, 120) })));
    }
    async runCommand(params) {
      calls.runCommand.push(params);
      if (throwOnCmd && params.cmd === throwOnCmd) {
        throw new Error(`boom on ${throwOnCmd}`);
      }
      const leaked = params.env?.OPENROUTER_API_KEY || params.env?.COPILOT_GITHUB_TOKEN || '';
      return {
        exitCode: 0,
        stdout: async () => (params.cmd === 'pi' ? JSON.stringify({ type: 'ok', echo: leaked }) : 'ok'),
        stderr: async () => '',
      };
    }
    async readFileToBuffer({ path: remotePath }) {
      calls.readFileToBuffer.push(remotePath);
      return fakeReturnTar(lastSourceWs);
    }
    async snapshot() {
      calls.snapshot += 1;
      return { snapshotId: `snap_fake_${calls.snapshot}` };
    }
    async stop() {
      calls.stop += 1;
    }
  }
  return { sdk: { Sandbox }, calls, setSourceWs: dir => { lastSourceWs = dir; } };
}

test('buildNetworkPolicy supports allow-all, Copilot wildcards, and OpenRouter firewall brokering', () => {
  assert.equal(buildNetworkPolicy({ provider: 'github-copilot', strictNetwork: false }), 'allow-all');
  const gh = buildNetworkPolicy({ provider: 'github-copilot', strictNetwork: true });
  assert.ok(gh.allow.includes('api.githubcopilot.com'));
  assert.ok(gh.allow.includes('*.githubcopilot.com'));
  const or = buildNetworkPolicy({ provider: 'openrouter', strictNetwork: true });
  assert.deepEqual(or.allow, ['openrouter.ai']);
  const brokered = buildNetworkPolicy({
    provider: 'openrouter',
    strictNetwork: true,
    brokerCredentials: true,
    openrouterApiKey: 'sk-or-v1-testkey123456',
  });
  assert.equal(
    brokered.allow['openrouter.ai'][0].transform[0].headers.Authorization,
    'Bearer sk-or-v1-testkey123456',
  );
});

test('loadLocalEnvFiles and checkVercelSandboxAuth detect OIDC and token modes without overwriting existing env', t => {
  const root = tempDir(t, 'ae-vsb-env-');
  const envFile = path.join(root, '.env.local');
  fs.writeFileSync(envFile, '# comment\nAE_TEST_ENV_ONE="from-file"\nAE_TEST_ENV_TWO=second\n', 'utf8');
  const prevOne = process.env.AE_TEST_ENV_ONE;
  const prevTwo = process.env.AE_TEST_ENV_TWO;
  const prevOidc = process.env.VERCEL_OIDC_TOKEN;
  const prevTok = process.env.VERCEL_TOKEN;
  const prevProj = process.env.VERCEL_PROJECT_ID;
  const prevTeam = process.env.VERCEL_TEAM_ID;
  try {
    process.env.AE_TEST_ENV_ONE = 'already-set';
    delete process.env.AE_TEST_ENV_TWO;
    loadLocalEnvFiles([envFile]);
    assert.equal(process.env.AE_TEST_ENV_ONE, 'already-set');
    assert.equal(process.env.AE_TEST_ENV_TWO, 'second');

    delete process.env.VERCEL_OIDC_TOKEN;
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_PROJECT_ID;
    delete process.env.VERCEL_TEAM_ID;
    assert.equal(checkVercelSandboxAuth().ok, false);

    process.env.VERCEL_OIDC_TOKEN = 'oidc-dummy';
    assert.deepEqual(checkVercelSandboxAuth(), { ok: true, mode: 'oidc', hint: null });

    delete process.env.VERCEL_OIDC_TOKEN;
    process.env.VERCEL_TOKEN = 't';
    process.env.VERCEL_PROJECT_ID = 'p';
    process.env.VERCEL_TEAM_ID = 'team';
    assert.deepEqual(checkVercelSandboxAuth(), { ok: true, mode: 'token', hint: null });
  } finally {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('AE_TEST_ENV_ONE', prevOne);
    restore('AE_TEST_ENV_TWO', prevTwo);
    restore('VERCEL_OIDC_TOKEN', prevOidc);
    restore('VERCEL_TOKEN', prevTok);
    restore('VERCEL_PROJECT_ID', prevProj);
    restore('VERCEL_TEAM_ID', prevTeam);
  }
});

test('preparePerTrialAuthCopy creates a 0600 writable copy, preserves source, and cleans up', t => {
  const root = tempDir(t, 'ae-auth-copy-');
  const source = path.join(root, 'auth.json');
  fs.writeFileSync(source, JSON.stringify({ 'github-copilot': { access: 'orig' } }), 'utf8');
  const copy = preparePerTrialAuthCopy(source);
  assert.ok(copy.copyPath);
  assert.equal(fs.statSync(copy.copyPath).mode & 0o777, 0o600);
  fs.writeFileSync(copy.copyPath, JSON.stringify({ 'github-copilot': { access: 'refreshed' } }), 'utf8');
  assert.match(fs.readFileSync(source, 'utf8'), /orig/);
  copy.cleanup();
  assert.equal(fs.existsSync(copy.copyPath), false);

  const missing = preparePerTrialAuthCopy(path.join(root, 'nope.json'));
  assert.equal(missing.copyPath, null);
});

test('loadVercelSandboxSdk returns override or loads installed @vercel/sandbox SDK', async () => {
  const dummy = { Sandbox: {} };
  assert.equal(await loadVercelSandboxSdk(dummy), dummy);
  const loaded = await loadVercelSandboxSdk(null);
  assert.equal(typeof loaded.Sandbox, 'function');
});

test('ensureVercelSnapshot packs @clype/ae, runs setup, snapshots, and caches result', async t => {
  const cacheDir = tempDir(t, 'ae-vsb-cache-');
  const fake = createFakeSdk();
  const first = await ensureVercelSnapshot({ repoRoot, cacheDir, sdk: fake.sdk });
  assert.equal(first.cached, false);
  assert.equal(first.snapshotId, 'snap_fake_1');
  assert.equal(fake.calls.create.length, 1);
  assert.equal(fake.calls.snapshot, 1);
  assert.ok(fake.calls.writeFiles.some(batch => batch.some(f => f.path === '/tmp/clype-ae.tgz')));
  assert.ok(fake.calls.runCommand.some(c => c.cmd === 'npm' && c.args.includes('/tmp/clype-ae.tgz')));
  assert.equal(fs.existsSync(path.join(cacheDir, 'vercel-snapshot.json')), true);

  // Second call hits cache and creates no new sandbox.
  const second = await ensureVercelSnapshot({ repoRoot, cacheDir, sdk: fake.sdk });
  assert.equal(second.cached, true);
  assert.equal(second.snapshotId, 'snap_fake_1');
  assert.equal(fake.calls.create.length, 1);
});

test('runInVercelSandbox brokers OpenRouter key via firewall, supports two-phase mutation, and returns files', async t => {
  const root = tempDir(t, 'ae-vsb-run-');
  const workspaceDir = path.join(root, 'ws');
  const aeStateDir = path.join(root, 'ae');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(aeStateDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'app.js'), 'export const x = 1;\n', 'utf8');

  const fake = createFakeSdk();
  fake.setSourceWs(workspaceDir);

  const fakeSecret = 'sk-or-v1-supersecretvalue123456';
  const res = await runInVercelSandbox({
    snapshotId: 'snap_fake_1',
    workspaceDir,
    aeStateDir,
    outDir,
    env: { OPENROUTER_API_KEY: fakeSecret, COPILOT_GITHUB_TOKEN: 'gho_secretvalue123456789' },
    provider: 'openrouter',
    strictNetwork: true,
    brokerCredentials: true,
    phases: [
      { command: ['pi', '-p', 'phase1'], timeoutMs: 10_000, mutateFilesAfter: { 'docs/specs/policy.md': 'v2 spec\n' } },
      { command: ['pi', '--continue', '-p', 'phase2'], timeoutMs: 10_000 },
    ],
    sdk: fake.sdk,
  });

  assert.equal(res.exitCode, 0);
  assert.equal(res.sandboxId, 'sbx_fake_1');
  // Secrets must NOT appear in args or returned stdout.
  for (const call of fake.calls.runCommand) {
    assert.ok(!JSON.stringify(call.args).includes(fakeSecret));
    assert.ok(!JSON.stringify(call.args).includes('gho_secretvalue123456789'));
  }
  const piCalls = fake.calls.runCommand.filter(c => c.cmd === 'pi');
  assert.equal(piCalls.length, 2);
  // Real OpenRouter key stays in firewall transform, never enters microVM env.
  assert.equal(piCalls[0].env.OPENROUTER_API_KEY, 'brokered-by-vercel-firewall');
  assert.equal(piCalls[0].env.AE_HOME, '/ae-state');
  assert.equal(
    fake.calls.create[0].networkPolicy.allow['openrouter.ai'][0].transform[0].headers.Authorization,
    `Bearer ${fakeSecret}`,
  );
  assert.doesNotMatch(res.stdout, /supersecretvalue123456/);
  // Mutation file was uploaded between phases.
  assert.ok(fake.calls.writeFiles.some(batch => batch.some(f => f.path === '/workspace/docs/specs/policy.md')));
  // Returned workspace extracted from sandbox archive.
  assert.equal(fs.readFileSync(path.join(workspaceDir, 'from-sandbox.txt'), 'utf8'), 'ok');
  // Sandbox was stopped.
  assert.equal(fake.calls.stop, 1);
});

test('runInVercelSandbox always stops sandbox when runCommand throws', async t => {
  const root = tempDir(t, 'ae-vsb-err-');
  const workspaceDir = path.join(root, 'ws');
  const aeStateDir = path.join(root, 'ae');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(aeStateDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const fake = createFakeSdk({ throwOnCmd: 'pi' });
  await assert.rejects(
    () => runInVercelSandbox({
      snapshotId: 'snap_fake_1',
      workspaceDir,
      aeStateDir,
      outDir,
      command: ['pi', '-p', 'hi'],
      sdk: fake.sdk,
    }),
    /boom on pi/,
  );
  assert.equal(fake.calls.stop, 1);
});

test('the solver waits for the same process across a dropped connection and preserves output and exit status', async () => {
  let launches = 0, waits = 0;
  const sandbox = {
    async runCommand(opts) {
      launches++;
      assert.equal(opts.detached, true);
      assert.deepEqual(opts.args, ['-p', 'original']);
      return {
        cmdId: 'one', exitCode: null,
        async wait({ signal }) {
          assert.equal(signal, opts.signal);
          if (++waits === 1) throw new Error('Stream ended before command finished');
          return { stdout: async () => 'complete', stderr: async () => 'details', exitCode: 9 };
        },
      };
    },
  };
  const result = await runSandboxSolver(sandbox, { cmd: 'pi', args: ['-p', 'original'], timeoutMs: 5000 });
  assert.deepEqual(result, { exitCode: 9, stdout: 'complete', stderr: 'details', timedOut: false });
  assert.equal(launches, 1);
  assert.equal(waits, 2);
});

test('a solver deadline stops the command and retains partial usage without starting another attempt', async () => {
  const calls = [];
  const controller = new AbortController();
  const sandbox = {
    async runCommand() {
      calls.push('start');
      return {
        exitCode: null,
        async wait({ signal }) {
          if (!signal.aborted && calls.includes('SIGKILL')) return { exitCode: 137, stdout: 'partial', stderr: '' };
          controller.abort();
          signal.throwIfAborted();
        },
        async kill(sig) { calls.push(sig); },
      };
    },
  };
  const result = await runSandboxSolver(sandbox, { cmd: 'pi', signal: controller.signal });
  assert.deepEqual(calls, ['start', 'SIGKILL']);
  assert.equal(result.exitCode, 124);
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, 'partial');
});

test('a missing exit or permanent wait failure is not successful completion', async () => {
  for (const cause of [null, 'permission denied', 'Stream ended before command finished']) {
    let waits = 0;
    const sandbox = { runCommand: async () => ({
      exitCode: null,
      async wait() {
        waits++;
        if (cause) throw new Error(cause);
        return { exitCode: null };
      },
    }) };
    await assert.rejects(runSandboxSolver(sandbox, { cmd: 'pi', timeoutMs: 5000 }), new RegExp(cause || 'exit code'));
    assert.equal(waits, cause?.startsWith('Stream') ? 2 : 1);
  }
});
