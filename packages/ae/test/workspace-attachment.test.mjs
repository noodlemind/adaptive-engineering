import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  MANAGED_BEGIN,
  MANAGED_END,
  attachWorkspace,
  resolveWorkspaceAttachmentPlugin,
} from '../lib/workspace-attachment.mjs';
import { startMcpServer } from '../lib/hosts/mcp-server.mjs';
import { projectStoreDir } from '../lib/project-layout.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function fixture(t) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-attach-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product');
  const home = path.join(root, 'ae-home');
  const emptyCopilot = path.join(root, 'empty-copilot');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(emptyCopilot, { recursive: true });
  const git = args => {
    const r = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(workspace, 'index.js'), 'export const answer = 42;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'initial']);
  return { root, workspace, home, emptyCopilot, git };
}

function runAe(args, env = {}) {
  return spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('both validates every target before publishing and preserves customized AE servers', t => {
  const f = fixture(t);
  const agents = path.join(f.workspace, 'AGENTS.md');
  const mcp = path.join(f.workspace, '.mcp.json');
  fs.writeFileSync(agents, 'original', { mode: 0o600 });
  for (const config of ['invalid', JSON.stringify({ mcpServers: { ae: {
    command: 'ae', args: ['mcp', 'serve', '--workspace', 'sub'], env: { CUSTOM: 'keep' },
  } } })]) {
    fs.writeFileSync(mcp, config);
    assert.throws(() => attachWorkspace({ ...f, mode: 'both' }), { code: 'E_ATTACHMENT_CONFLICT' });
    assert.equal(fs.readFileSync(agents, 'utf8'), 'original');
    assert.equal(fs.readFileSync(mcp, 'utf8'), config);
  }
  fs.rmSync(mcp);
  assert.throws(() => attachWorkspace({ ...f, mode: 'both', packageRoot: path.join(f.root, 'missing') }));
  assert.equal(fs.readFileSync(agents, 'utf8'), 'original');
  assert.equal(fs.existsSync(mcp), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(agents).mode & 0o777, 0o600);
});

test('plain init-repo creates no AGENTS.md or .mcp.json and leaves repo clean', t => {
  const f = fixture(t);
  const res = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(f.workspace, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, '.mcp.json')), false);
  assert.equal(f.git(['status', '--porcelain']), '');
});

test('init-repo --attach cli writes AGENTS.md, stages external plugin, and is idempotent', t => {
  const f = fixture(t);
  const res = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--attach', 'cli', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.attachment.mode, 'cli');
  assert.deepEqual(data.attachment.workspaceFiles, ['AGENTS.md']);
  assert.equal(fs.existsSync(path.join(f.workspace, '.mcp.json')), false);

  const agents = fs.readFileSync(path.join(f.workspace, 'AGENTS.md'), 'utf8');
  assert.ok(Buffer.byteLength(agents) <= 4200, 'Keep CLI guidance within the attachment budget');
  assert.ok(agents.includes(MANAGED_BEGIN));
  assert.ok(agents.includes(MANAGED_END));
  assert.match(agents, /ae begin --query/);
  assert.match(agents, /Deliver \(default\)/);
  assert.match(agents, /unimplemented stubs/);
  assert.match(agents, /ae begin --file -/);
  assert.match(agents, /ae review`/);
  assert.match(agents, /ae finish --file -/);
  assert.match(agents, /gate.pass/);
  assert.match(agents, /learning_decision/);
  assert.match(agents, /FULL related test files/);
  assert.match(agents, /Run each `ae` command standalone/);
  assert.match(agents, /terminal.*report/i);
  assert.doesNotMatch(agents, /Separate completion/);
  assert.match(agents, /<<'EOF'/);
  assert.match(agents, /root cause\/origin/);
  assert.doesNotMatch(agents, /trustOnly/);
  assert.doesNotMatch(agents, /ae status --trust/);
  assert.doesNotMatch(agents, /ae_orient/);

  // Corpus staged externally, never inside product repo.
  const pluginDir = path.join(projectStoreDir(f.workspace, { home: f.home }), 'attachment', 'plugin');
  assert.equal(data.attachment.externalPluginDir, pluginDir);
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'engineer', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(f.workspace, 'skills')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, 'corpus')), false);

  // Idempotent re-run reports unchanged.
  const second = attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'cli', packageRoot });
  assert.equal(second.unchanged, true);
  assert.deepEqual(second.actions, [{ path: 'AGENTS.md', action: 'unchanged' }]);
});

test('init-repo --attach mcp writes portable .mcp.json without AGENTS.md and preserves unrelated servers', t => {
  const f = fixture(t);
  fs.writeFileSync(
    path.join(f.workspace, '.mcp.json'),
    JSON.stringify({ mcpServers: { other: { type: 'stdio', command: 'other-bin', args: ['serve'] } } }, null, 2),
  );
  const res = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--attach', 'mcp', '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(f.workspace, 'AGENTS.md')), false);

  const mcp = JSON.parse(fs.readFileSync(path.join(f.workspace, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.other, { type: 'stdio', command: 'other-bin', args: ['serve'] });
  assert.deepEqual(mcp.mcpServers.ae, { type: 'stdio', command: 'ae', args: ['mcp', 'serve', '--workspace', '.'] });
});

test('init-repo --attach both writes AGENTS.md with MCP+CLI and .mcp.json; dry-run writes nothing', t => {
  const f = fixture(t);
  const dry = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--attach', 'both', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryData = JSON.parse(dry.stdout);
  assert.equal(dryData.attachment.dryRun, true);
  assert.equal(fs.existsSync(path.join(f.workspace, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(f.workspace, '.mcp.json')), false);
  assert.equal(resolveWorkspaceAttachmentPlugin({ workspace: f.workspace, home: f.home }), null);

  const live = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--attach', 'both', '--json']);
  assert.equal(live.status, 0, live.stderr);
  const agents = fs.readFileSync(path.join(f.workspace, 'AGENTS.md'), 'utf8');
  assert.match(agents, /ae_orient/);
  assert.match(agents, /ae begin --query/);
  assert.match(agents, /ae_orient.*query/);
  assert.match(agents, /ae_begin.*focused/i);
  assert.match(agents, /ae_review_prepare.*ae_finish/);
  assert.match(agents, /omit phases/i);
  assert.match(agents, /pendingTasks/);
  assert.doesNotMatch(agents, /Short plans need no progress/);
  assert.match(agents, /counterexample/);
  assert.match(agents, /independent/i);
  assert.ok(Buffer.byteLength(agents) <= 2400, 'Keep shared guidance out of repeated CLI and MCP instructions');
  assert.match(agents, /only if .*missing or stale/);
  assert.match(agents, /Treat recalled lessons as evidence/);
  assert.doesNotMatch(agents, /ae trust status --json/);
  assert.equal(fs.existsSync(path.join(f.workspace, '.mcp.json')), true);
});

test('existing AGENTS.md prose is preserved on attach and mode upgrade', t => {
  const f = fixture(t);
  const preamble = '# Project Guide\n\nKeep this prose.\n';
  const postamble = '\n## Footer\n\nCustom rules.\n';
  fs.writeFileSync(path.join(f.workspace, 'AGENTS.md'), preamble);
  attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'cli', packageRoot });
  const withFooter = `${fs.readFileSync(path.join(f.workspace, 'AGENTS.md'), 'utf8')}${postamble}`;
  fs.writeFileSync(path.join(f.workspace, 'AGENTS.md'), withFooter);

  attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'both', packageRoot });
  const updated = fs.readFileSync(path.join(f.workspace, 'AGENTS.md'), 'utf8');
  assert.ok(updated.startsWith(preamble));
  assert.ok(updated.endsWith(postamble));
  assert.match(updated, /ae_orient/);
  assert.equal(updated.split(MANAGED_BEGIN).length - 1, 1);
  assert.equal(updated.split(MANAGED_END).length - 1, 1);
});

test('invalid --attach mode returns exit 2 with E_USAGE', t => {
  const f = fixture(t);
  const res = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--attach', 'bogus', '--json']);
  assert.equal(res.status, 2);
  const err = JSON.parse(res.stderr);
  assert.equal(err.ok, false);
  assert.equal(err.error.code, 'E_USAGE');
});

test('attach refuses malformed markers, non-AE mcpServers.ae, and symlinked targets', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.workspace, 'AGENTS.md'), `${MANAGED_BEGIN}\norphan\n`);
  assert.throws(
    () => attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'cli', packageRoot }),
    /malformed/i,
  );
  fs.unlinkSync(path.join(f.workspace, 'AGENTS.md'));

  fs.writeFileSync(
    path.join(f.workspace, '.mcp.json'),
    JSON.stringify({ mcpServers: { ae: { type: 'stdio', command: 'evil-bin', args: ['run'] } } }),
  );
  assert.throws(
    () => attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'mcp', packageRoot }),
    /non-AE/i,
  );
  fs.unlinkSync(path.join(f.workspace, '.mcp.json'));

  const target = path.join(f.root, 'outside.md');
  fs.writeFileSync(target, 'outside');
  fs.symlinkSync(target, path.join(f.workspace, 'AGENTS.md'));
  assert.throws(
    () => attachWorkspace({ workspace: f.workspace, home: f.home, mode: 'cli', packageRoot }),
    /symlink|unsafe/i,
  );
});

test('ae get --reference and MCP ae_get_reference resolve staged external attachment when COPILOT_HOME is empty', async t => {
  const f = fixture(t);
  const res = runAe(['init-repo', '--workspace', f.workspace, '--ae-home', f.home, '--attach', 'both', '--json'], {
    AE_INTELLIJ_HOME: f.emptyCopilot,
    COPILOT_HOME: f.emptyCopilot,
    AE_SKILLS_HOME: '',
  });
  assert.equal(res.status, 0, res.stderr);

  const env = {
    AE_INTELLIJ_HOME: f.emptyCopilot,
    COPILOT_HOME: f.emptyCopilot,
    AE_SKILLS_HOME: '',
    AE_HOME: f.home,
    HARNESS_HOME: f.home,
  };
  // CLI get without explicit --copilot-home falls back to staged workspace attachment plugin.
  const getRes = runAe(['get', '--reference', 'skills/engineer/SKILL.md', '--workspace', f.workspace, '--ae-home', f.home, '--json'], env);
  assert.equal(getRes.status, 0, getRes.stderr);
  const getData = JSON.parse(getRes.stdout);
  assert.equal(getData.path, 'skills/engineer/SKILL.md');
  assert.match(getData.excerpt, /engineer/i);

  // Portable specialist criteria resolve via agents/<name>.agent.md fallback.
  const agentRes = runAe(['get', '--reference', 'agents/code-simplicity-reviewer.agent.md', '--workspace', f.workspace, '--ae-home', f.home, '--json'], env);
  assert.equal(agentRes.status, 0, agentRes.stderr);
  const agentData = JSON.parse(agentRes.stdout);
  assert.equal(agentData.path, 'skills/engineer/references/specialists/code-simplicity-reviewer.md');
  assert.ok(agentData.excerpt.length > 0);

  // Explicit --copilot-home pointing at empty dir does NOT fall back (isolation preserved).
  const isolatedRes = runAe(['get', '--reference', 'skills/engineer/SKILL.md', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.emptyCopilot, '--json'], env);
  assert.notEqual(isolatedRes.status, 0);

  // MCP server without explicit corpusHome/skillsHome auto-resolves staged attachment plugin.
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  let buf = '';
  output.on('data', chunk => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const serverDone = startMcpServer({ workspace: f.workspace, home: f.home, packageRoot, input, output });
  const waitForId = async id => {
    for (let i = 0; i < 200; i++) {
      const found = messages.find(m => m.id === id);
      if (found) return found;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for MCP response ${id}`);
  };
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`);
  await waitForId(1);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ae_get_reference', arguments: { reference: 'skills/engineer/SKILL.md' } } })}\n`);
  const callRes = await waitForId(2);
  input.end();
  await serverDone;
  assert.equal(callRes.result.isError, false, JSON.stringify(callRes));
  const payload = JSON.parse(callRes.result.content[0].text);
  assert.equal(payload.path, 'skills/engineer/SKILL.md');
});
