import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  BLINK_BATCH_OPS,
  BLINK_EXIT_CODES,
  BlinkClientError,
  createBlinkClient,
} from '../lib/blink-client.mjs';
import {
  coerceValue,
  resolveConfig,
  setConfigValue,
  validateBlinkNotebookName,
} from '../lib/config.mjs';
import { LEARNINGS_DATA_PREAMBLE } from '../lib/context-pack.mjs';
import { blinkWorkspaceChecks } from '../lib/doctor.mjs';
import { blinkProjectNotebook, configuredBlinkHome, knowledgeStoreMode } from '../lib/knowledge/blink-store.mjs';
import { createWorkspacePort, resolveBlinkSettings } from '../lib/workspace-port.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBlink(t) {
  const dir = makeTempDir(t, 'ae-fake-blink-');
  const logFile = path.join(dir, 'calls.ndjson');
  const scriptFile = path.join(dir, 'blink.mjs');
  fs.writeFileSync(
    scriptFile,
    `#!/usr/bin/env node
import fs from 'node:fs';
const logFile = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(logFile, JSON.stringify({ argv: args, stdin, blinkHome: process.env.BLINK_HOME || null }) + '\\n');
const isBatch = args.includes('--batch');
const nbIdx = args.indexOf('--notebook');
const notebook = nbIdx >= 0 ? args[nbIdx + 1] : null;
if (isBatch) {
  const lines = stdin.split('\\n').filter(Boolean).map((line) => JSON.parse(line));
  for (const item of lines) {
    process.stdout.write(JSON.stringify({
      schema_version: 1,
      id: item.id,
      ok: true,
      op: item.op,
      data: { rel_path: item.args?.target || 'learnings/a.md', rev: 'rev-1', body: 'Mock body', frontmatter: {} },
    }) + '\\n');
  }
  process.exit(0);
}
const data = args.includes('notebooks')
  ? { notebooks: [{ name: notebook || 'active' }] }
  : args.includes('links')
    ? { edges: [{ src_path: 'plans/a.md', dst_path: 'learnings/a.md', kind: 'fm:related' }] }
    : args.includes('graph')
      ? { nodes: [{ rel_path: 'learnings/a.md', resolved: true, status: 'active' }, { rel_path: 'learnings/retired.md', resolved: true, status: 'retired' }], edges: [], orphans: [], dangling: [], cycles: [] }
      : args.includes('path')
        ? { found: true, from: 'plans/a.md', to: 'learnings/a.md', hops: 1, nodes: ['plans/a.md', 'learnings/a.md'], edges: [] }
        : args.includes('get')
          ? { rel_path: args.at(-1), rev: 'r1', title: 'Mock', frontmatter: { sealed: true }, body: '---\\nsealed: true\\n---\\n\\nBody\\n' }
          : args.includes('trail') && args.includes('show')
            ? { events: [{ op: 'note', note: 'hello\\nworld' }] }
            : { rel_path: args.at(-1), rev: 'r-new', stable_id: 'mock/1', prev_rev: null };
process.stdout.write(JSON.stringify({
  schema_version: 1,
  ok: true,
  command: args.join(' '),
  notebook,
  content_trust: 'untrusted',
  data,
}) + '\\n');
`,
    { encoding: 'utf8', mode: 0o755 }
  );
  const { spawnSync } = childProcess;
  t.mock.method(childProcess, 'spawnSync', (bin, args, options) => {
    if (bin !== scriptFile) return spawnSync(bin, args, options);
    assert.equal(options.shell, false);
    return spawnSync(process.execPath, [scriptFile, ...args], options);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return {
    blinkBin: scriptFile,
    logFile,
    readCalls() {
      if (!fs.existsSync(logFile)) return [];
      return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
  };
}

test('blink-client emits full Blink v0.11.0 CLI flags, JSON stdin put, graph/path/links, and validates batch ops', (t) => {
  const fake = makeFakeBlink(t);
  const client = createBlinkClient({ blinkBin: fake.blinkBin, blinkHome: '/tmp/blink-root', notebook: 'project/demo' });

  assert.equal(BLINK_EXIT_CODES.E_CONFLICT, 4);
  assert.equal(BLINK_BATCH_OPS.length, 13);

  const nbs = client.listNotebooks();
  assert.equal(nbs.notebooks[0].name, 'project/demo');

  client.putPage({ path: 'plans/p1.md', content: '# Plan', createOnly: true, useJsonStdin: true });
  client.getLinks({ target: 'plan/p1', depth: 2, direction: 'in', kinds: ['fm:supersedes', 'fm:related'] });
  client.getGraph({ target: 'learn/1', depth: 2, direction: 'both', kinds: ['wikilink', 'fm:*'], prefix: 'learnings/', orphans: true, dangling: true, cycles: true, limit: 100 });
  client.getPath({ from: 'plan/p1', to: 'learn/1', depth: 6, direction: 'both', kinds: 'fm:*' });
  client.batch([{ id: 'b1', op: 'get', args: { target: 'learnings/a.md' } }]);

  const calls = fake.readCalls();
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[0].argv, ['--notebook', 'project/demo', '--json', 'doc', 'notebooks']);
  assert.deepEqual(calls[1].argv, ['--notebook', 'project/demo', '--json', 'doc', 'put', '--stdin', '--', 'plans/p1.md']);
  assert.deepEqual(JSON.parse(calls[1].stdin), { content: '# Plan', create_only: true });
  assert.deepEqual(calls[2].argv, ['--notebook', 'project/demo', '--json', 'doc', 'links', '--depth', '2', '--direction', 'in', '--kind', 'fm:supersedes', '--kind', 'fm:related', '--', 'plan/p1']);
  assert.deepEqual(calls[3].argv, ['--notebook', 'project/demo', '--json', 'doc', 'graph', '--depth', '2', '--direction', 'both', '--kind', 'wikilink', '--kind', 'fm:*', '--prefix', 'learnings/', '--format', 'json', '--orphans', '--dangling', '--cycles', '--limit', '100', '--', 'learn/1']);
  assert.deepEqual(calls[4].argv, ['--notebook', 'project/demo', '--json', 'doc', 'path', '--depth', '6', '--direction', 'both', '--kind', 'fm:*', '--', 'plan/p1', 'learn/1']);
  assert.deepEqual(calls[5].argv, ['--notebook', 'project/demo', '--batch']);

  assert.throws(
    () => client.batch([{ id: 'bad', op: 'ext_mcp', args: {} }]),
    (err) => err instanceof BlinkClientError && err.code === 'E_USAGE' && err.exitCode === 2
  );
});

test('centralized blink config keys enforce user scope and notebook validation while reserving active', (t) => {
  const root = makeTempDir(t, 'ae-blink-cfg-');
  const copilotHome = path.join(root, 'copilot');
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  setConfigValue({ scope: 'user', key: 'blink.home', value: '~/my-blink', copilotHome, workspace, home });
  setConfigValue({ scope: 'user', key: 'blink.mode', value: 'dual', copilotHome, workspace, home });
  setConfigValue({ scope: 'user', key: 'blink.notebook', value: 'team/platform', copilotHome, workspace, home });

  // Untrusted repo project config cannot override user-scoped blink.home or blink.mode.
  assert.throws(() => setConfigValue({ scope: 'project', key: 'blink.home', value: '/tmp/evil', copilotHome, workspace, home }), /user-scoped/i);
  assert.throws(() => setConfigValue({ scope: 'project', key: 'blink.mode', value: 'blink', copilotHome, workspace, home }), /user-scoped/i);

  // Notebook validation rejects active, traversal, and >4 segments.
  for (const bad of ['active', 'ACTIVE', '../escape', 'a\\b', '/leading', 'trailing/', 'a/b/c/d/e']) {
    assert.throws(() => validateBlinkNotebookName(bad));
    assert.throws(() => coerceValue('blink.notebook', bad));
  }
  assert.equal(validateBlinkNotebookName('project/ae-demo'), 'project/ae-demo');

  const resolved = resolveConfig({ copilotHome, workspace, projectTrusted: false, home });
  assert.equal(resolved.values['blink.home'], '~/my-blink');
  assert.equal(resolved.values['blink.mode'], 'dual');
  assert.equal(configuredBlinkHome(null, resolved.values), path.join(os.homedir(), 'my-blink'));
  assert.equal(knowledgeStoreMode(resolved.values), 'dual');

  // Untrusted project notebook override is ignored unless workspace is trusted.
  const nbUntrusted = blinkProjectNotebook(workspace, { configValues: { 'blink.notebook': '' } });
  assert.match(nbUntrusted, /^project\/[a-zA-Z0-9._-]+$/);
  assert.notEqual(nbUntrusted, 'active');
});

test('WorkspacePort enforces secret scans across all mutations, sealed plan lifecycle, batch bundle loading, and doctor checks', (t) => {
  const fake = makeFakeBlink(t);
  const root = makeTempDir(t, 'ae-ws-port-');
  const copilotHome = path.join(root, 'copilot');
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const blinkHome = path.join(root, 'blink-store');
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Without Blink configured, doctor emits no Blink checks.
  assert.deepEqual(blinkWorkspaceChecks({ workspace, copilotHome, home }), []);

  setConfigValue({ scope: 'user', key: 'blink.home', value: blinkHome, copilotHome, workspace, home });
  const settings = resolveBlinkSettings({ workspace, copilotHome, home, blinkBin: fake.blinkBin });
  assert.equal(settings.configured, true);
  assert.equal(settings.blinkHome, blinkHome);
  assert.match(settings.notebook, /^project\//);

  const port = createWorkspacePort({ workspace, copilotHome, home, blinkBin: fake.blinkBin });
  const awsToken = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const ghToken = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('');

  // Secret scans block BEFORE calling blink binary.
  const secretPut = port.putDocument({ relPath: 'notes/a.md', content: `token=${awsToken}` });
  assert.equal(secretPut.ok, false);
  assert.equal(secretPut.code, 'E_SECRET');

  const secretAmend = port.amendDocument({
    target: 'notes/a.md',
    expectRev: 'r1',
    propOps: [{ op: 'set', key: 'token', value: ghToken }],
  });
  assert.equal(secretAmend.ok, false);
  assert.equal(secretAmend.code, 'E_SECRET');

  const secretBatch = port.batch([
    { id: '1', op: 'get', args: { target: 'ok.md' } },
    { id: '2', op: 'trail_append', args: { target: 'ok.md', op: 'note', note: `leak=${awsToken}` } },
  ]);
  assert.equal(secretBatch.ok, false);
  assert.equal(secretBatch.code, 'E_SECRET');
  assert.equal(fake.readCalls().length, 0, 'blocked secrets must never invoke blink');

  // Sealed plan checks + trail
  const unsealed = port.sealPlan({
    relPath: 'plans/p1.md',
    planText: '---\nid: p1\n---\n\nUnsealed\n',
    expectedDigest: crypto.createHash('sha256').update('---\nid: p1\n---\n\nUnsealed\n').digest('hex'),
  });
  assert.equal(unsealed.ok, false);
  assert.equal(unsealed.code, 'E_PLAN_UNSEALED');

  const validPlan = '---\nid: plan/1\nsealed: true\n---\n\nStep 1\n';
  const digest = crypto.createHash('sha256').update(validPlan).digest('hex');
  const sealedRes = port.sealPlan({ relPath: 'plans/p1.md', planText: validPlan, expectedDigest: `sha256:${digest}`, createOnly: true });
  assert.equal(sealedRes.ok, true);

  // supersedeSealedPlan always sets update_old: false
  const supRes = port.supersedeSealedPlan({
    oldTarget: 'plans/p1.md',
    expectRev: 'r-new',
    newPath: 'plans/p2.md',
    newContent: '---\nid: plan/2\n---\n\nUpdated\n',
    reason: 'follow-up',
  });
  assert.equal(supRes.ok, true);
  const callsAfterSup = fake.readCalls();
  assert.equal(JSON.parse(callsAfterSup.at(-1).stdin).update_old, false);

  // Context bundle: 1 graph call + 1 batch call, skipping retired nodes, with untrusted preamble
  const bundle = port.loadContextBundle({ target: 'learn/1', depth: 2 });
  assert.equal(bundle.contentTrust, 'untrusted');
  assert.equal(bundle.docs.length, 1);
  assert.equal(bundle.docs[0].rel_path, 'learnings/a.md');
  assert.ok(bundle.framedText.startsWith(LEARNINGS_DATA_PREAMBLE));

  // Lineage, provenance, hygiene, and doctor checks
  assert.equal(port.checkImpactLineage({ target: 'learn/1' }).edges.length, 1);
  assert.equal(port.traceProvenance({ from: 'plans/a.md', to: 'learnings/a.md' }).found, true);
  const hygiene = port.auditKnowledgeHygiene();
  assert.equal(hygiene.ok, true);

  const docChecks = blinkWorkspaceChecks({ workspace, copilotHome, home, client: createBlinkClient({ blinkBin: fake.blinkBin, blinkHome, notebook: port.notebook }) });
  assert.deepEqual(docChecks.map((c) => c.id), ['B1', 'B2']);
  assert.equal(docChecks[0].pass, true);
  assert.equal(docChecks[1].pass, true);
});
