import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  ALL_COMPILER_HOSTS,
  HOST_COMPILER_VERSION,
  HOST_PROFILES,
  compileNativeAgent,
  compileNativeInstruction,
  detectHostEnvironment,
  getHostProfile,
} from '../lib/hosts/host-profiles.mjs';
import { compileHostCorpus } from '../lib/hosts/projection.mjs';
import { runHostSetup } from '../lib/hosts/setup.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t, prefix = 'ae-host-compiler-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('HOST_PROFILES dynamically compiles native agents and instructions across all five target hosts', () => {
  assert.deepEqual(ALL_COMPILER_HOSTS, ['claude-code', 'codex', 'cursor', 'terminal', 'copilot']);
  assert.equal(getHostProfile('codex').agentExt, '.toml');
  assert.throws(() => getHostProfile('unknown-host'), /Unsupported host profile/);

  const agentMeta = { description: 'Security audit specialist', tools: ['read', 'search', 'execute'] };
  const agentBody = 'Inspect auth paths and report concrete findings.';
  const instrMeta = { description: 'TypeScript rules', applyTo: '**/*.ts' };
  const instrBody = 'Always validate inputs at system boundaries.';

  const claudeAgent = compileNativeAgent({ host: 'claude-code', name: 'sec-audit', metadata: agentMeta, body: agentBody });
  assert.equal(claudeAgent.path, 'agents/sec-audit.md');
  assert.match(claudeAgent.content, /Read/);
  assert.match(claudeAgent.content, /Bash/);

  const codexAgent = compileNativeAgent({ host: 'codex', name: 'sec-audit', metadata: agentMeta, body: agentBody });
  assert.equal(codexAgent.path, 'agents/sec-audit.toml');
  assert.match(codexAgent.content, /^name = "sec-audit"/m);
  assert.match(codexAgent.content, /developer_instructions =/);

  const cursorAgent = compileNativeAgent({ host: 'cursor', name: 'sec-audit', metadata: agentMeta, body: agentBody });
  assert.equal(cursorAgent.path, 'agents/sec-audit.md');
  assert.match(cursorAgent.content, /readonly: true/);

  const copilotAgent = compileNativeAgent({ host: 'copilot', name: 'sec-audit', metadata: agentMeta, body: agentBody });
  assert.equal(copilotAgent.path, 'agents/sec-audit.agent.md');
  assert.match(copilotAgent.content, /tools:/);

  const cursorInstr = compileNativeInstruction({ host: 'cursor', name: 'ts', metadata: instrMeta, body: instrBody });
  assert.equal(cursorInstr.path, 'rules/ts.mdc');
  assert.match(cursorInstr.content, /alwaysApply: false/);

  const copilotInstr = compileNativeInstruction({ host: 'copilot', name: 'ts', metadata: instrMeta, body: instrBody });
  assert.equal(copilotInstr.path, 'instructions/ts.instructions.md');
  assert.match(copilotInstr.content, /applyTo:/);

  for (const host of ALL_COMPILER_HOSTS) {
    assert.ok(HOST_PROFILES[host]);
  }
});

test('compileHostCorpus attaches deterministic corpusDigest and read-only detectHostEnvironment without side effects', (t) => {
  const root = tempDir(t);
  const configHome = path.join(root, 'missing-config');
  const skillsHome = path.join(root, 'missing-skills');
  const home = path.join(root, 'ae-home');

  const compiled = compileHostCorpus({ packageRoot, host: 'claude-code', configHome, skillsHome, home, probe: false });
  assert.equal(compiled.compilerVersion, HOST_COMPILER_VERSION);
  assert.match(compiled.corpusDigest, /^[a-f0-9]{64}$/);
  assert.equal(compiled.profile.id, 'claude-code');
  assert.deepEqual(compiled.detected, {
    host: 'claude-code',
    compilerVersion: HOST_COMPILER_VERSION,
    configExists: false,
    skillsExists: false,
    cliDetected: false,
    cliVersion: null,
    probeStatus: 'skipped',
  });
  assert.deepEqual(fs.readdirSync(root), [], 'compileHostCorpus must not materialize directories on disk');

  const second = compileHostCorpus({ packageRoot, host: 'claude-code', configHome, skillsHome, home, probe: false });
  assert.equal(second.corpusDigest, compiled.corpusDigest);
  assert.equal(detectHostEnvironment({ host: 'terminal', configHome, skillsHome, probe: true }).probeStatus, 'probed');
});

test('runHostSetup detects live corpus content drift even when package version stays unchanged', (t) => {
  const root = tempDir(t);
  const source = path.join(root, 'pkg');
  const configHome = path.join(root, 'host-config');
  const skillsHome = path.join(root, 'host-skills');
  const home = path.join(root, 'ae-home');
  fs.mkdirSync(source, { recursive: true });
  fs.cpSync(path.join(packageRoot, 'corpus'), path.join(source, 'corpus'), { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), '{"version":"1.0.0"}\n');

  const setupRes = runHostSetup({ verb: 'setup', host: 'codex', packageRoot: source, configHome, skillsHome, home });
  assert.equal(setupRes.exitCode, 0, JSON.stringify(setupRes));
  assert.equal(setupRes.compilerVersion, HOST_COMPILER_VERSION);
  assert.match(setupRes.corpusDigest, /^[a-f0-9]{64}$/);
  assert.equal(setupRes.compileState, 'current');

  const currentStatus = runHostSetup({ verb: 'status', host: 'codex', packageRoot: source, configHome, skillsHome, home });
  assert.equal(currentStatus.assetState, 'current');
  assert.equal(currentStatus.compileState, 'current');

  // Edit a source corpus file WITHOUT bumping package.json version
  fs.appendFileSync(path.join(source, 'corpus/skills/engineer/references/contract.md'), '\n<!-- live corpus edit -->\n');
  const staleStatus = runHostSetup({ verb: 'status', host: 'codex', packageRoot: source, configHome, skillsHome, home });
  assert.equal(staleStatus.assetState, 'outdated');
  assert.equal(staleStatus.compileState, 'stale');

  // Re-running setup compiles the new corpus cleanly and restores current state
  const updated = runHostSetup({ verb: 'setup', host: 'codex', packageRoot: source, configHome, skillsHome, home });
  assert.equal(updated.exitCode, 0, JSON.stringify(updated));
  assert.notEqual(updated.corpusDigest, setupRes.corpusDigest);
  assert.equal(runHostSetup({ verb: 'status', host: 'codex', packageRoot: source, configHome, skillsHome, home }).compileState, 'current');
});

test('runHostSetup recovers from dead-PID stale locks while still blocking live-PID locks', (t) => {
  const root = tempDir(t);
  const configHome = path.join(root, 'host-config');
  const skillsHome = path.join(root, 'host-skills');
  const home = path.join(root, 'ae-home');
  const staleLock = path.join(configHome, `.ae-host.lock/owner-v1-99999999-${randomUUID()}`);
  fs.mkdirSync(staleLock, { recursive: true, mode: 0o700 });
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(configHome, '.ae-host.lock'), past, past);

  const recovered = runHostSetup({ verb: 'setup', host: 'terminal', packageRoot, configHome, skillsHome, home, lockWaitMs: 250, lockStaleMs: 10 });
  assert.equal(recovered.exitCode, 0, JSON.stringify(recovered));
  assert.equal(fs.existsSync(path.join(configHome, '.ae-host.lock')), false);

  const liveLock = path.join(configHome, `.ae-host.lock/owner-v1-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(liveLock, { recursive: true, mode: 0o700 });
  fs.utimesSync(path.join(configHome, '.ae-host.lock'), past, past);
  const blocked = runHostSetup({ verb: 'setup', host: 'terminal', packageRoot, configHome, skillsHome, home, lockWaitMs: 40, lockStaleMs: 10 });
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.reason, /already locked/i);
  fs.rmSync(path.join(configHome, '.ae-host.lock'), { recursive: true, force: true });
});
