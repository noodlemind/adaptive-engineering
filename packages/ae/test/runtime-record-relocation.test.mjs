import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readEvidence, writeEvidence } from '../lib/evidence.mjs';
import { allocateCheckArtifacts, captureCheckArtifacts } from '../lib/check-artifacts.mjs';
import { writeEvent } from '../lib/events.mjs';
import { startRun, finishRun } from '../lib/run-journal.mjs';
import { runTodo } from '../lib/todo-cmd.mjs';
import { runEdit } from '../lib/edit-cmd.mjs';
import { runOrient } from '../lib/orient.mjs';
import { writeCodebaseMap } from '../lib/repo-map/index.mjs';
import { inspectHostIntent, observeHostIntent } from '../lib/host-intent.mjs';
import { prepareConsolidationPacket } from '../lib/knowledge/packet-ops.mjs';
import { buildPromotionOps } from '../lib/knowledge/promote.mjs';
import { ensureBucket } from '../lib/knowledge/layer.mjs';
import { writeStoreFile } from '../lib/knowledge/store-io.mjs';
import { ensureStore } from '../lib/knowledge/store.mjs';
import { renderLearning } from '../lib/knowledge/apply.mjs';
import { recordExposure, readExposure } from '../lib/learning-feedback.mjs';
import { checkoutRuntimeDir, checkoutRuntimeId, ensureCheckoutRuntimeDir, projectStoreDir } from '../lib/project-layout.mjs';
import { assembleReview, prepareReview } from '../lib/review.mjs';
import { ensureHarnessDir, readSession, sessionPath } from '../lib/session.mjs';
import { addIsolatedWorktree } from '../lib/worktree.mjs';
import { runGate, publishGateSession } from '../lib/gate.mjs';
import { runInitRepo } from '../lib/init-repo.mjs';
import { loadPolicy } from '../lib/policy.mjs';
import { initGit, writeVersionedPlan } from './helpers/cli-fixtures.mjs';

function makeRepo(t, prefix = 'ae-reloc-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  initGit(workspace);
  const planPath = writeVersionedPlan(workspace, { required: [] });
  const git = args => {
    const r = spawnSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(['add', '.']);
  git(['commit', '-qm', 'baseline']);
  return { root, workspace, home, copilotHome, planPath, git };
}

test('record stores live under ~/.ae/checkouts/<checkout-id>/ with zero workspace .harness files', t => {
  const f = makeRepo(t);
  fs.rmSync(path.join(f.workspace, '.harness'), { recursive: true, force: true });

  const rel = writeEvidence(f.workspace, { plan: f.planPath, outcome: 'passed', checks: [], binding: {} }, false, { home: f.home });
  assert.equal(rel.startsWith('evidence/'), true);
  const rt = checkoutRuntimeDir(f.workspace, { home: f.home });
  assert.ok(fs.existsSync(path.join(rt, rel)));
  assert.equal(readEvidence(f.workspace, f.planPath, { home: f.home })?.outcome, 'passed');

  const packet = prepareReview({ workspace: f.workspace, plan: null, base: 'HEAD', copilotHome: f.copilotHome, home: f.home });
  const record = assembleReview({
    workspace: f.workspace,
    plan: null,
    packetId: packet.id,
    copilotHome: f.copilotHome,
    home: f.home,
    input: {
      packet: packet.id,
      results: packet.required.map(reviewer => ({
        reviewer,
        status: 'completed',
        findings: [],
        residual_risks: [],
        testing_gaps: [],
      })),
    },
  });
  assert.ok(fs.existsSync(path.join(rt, `reviews/packets/${packet.id}.json`)));
  assert.ok(fs.existsSync(path.join(rt, `reviews/records/${record.id}.json`)));

  observeHostIntent({ workspace: f.workspace, home: f.home, sessionId: 'reloc-session', prompt: 'Check API', eventId: 'evt-1', host: 'copilot' });
  const intent = inspectHostIntent({ workspace: f.workspace, home: f.home, sessionId: 'reloc-session' });
  assert.equal(intent.source, 'host-event');

  recordExposure({ recordRoot: f.workspace, workspace: f.workspace, home: f.home, planPath: f.planPath, delivered: [{ id: 'sql/sample' }] });
  assert.equal(readExposure(f.workspace, f.planPath, { home: f.home })?.entries[0]?.id, 'sql/sample');

  const episodeRel = 'docs/solutions/sql/lesson.md';
  const epFull = path.join(f.workspace, episodeRel);
  fs.mkdirSync(path.dirname(epFull), { recursive: true });
  fs.writeFileSync(epFull, '---\nkind: insight\ntitle: Sample\ndate: 2026-12-01\n---\nSample detail.\n');
  const cons = prepareConsolidationPacket({ workspace: f.workspace, copilotHome: f.copilotHome, home: f.home });
  assert.ok(fs.existsSync(path.join(rt, cons.packetPath)));

  f.git(['switch', '-c', 'feature/reloc']);
  const { dir } = ensureStore(f.workspace, { home: f.home });
  const branch = ensureBucket(dir, { key: 'feature-reloc', branch: 'feature/reloc' });
  writeStoreFile(path.join(branch, 'learnings/sql/claim.md'), renderLearning({
    trigger: 't',
    body: 'Body.',
    episodes: [{ path: episodeRel, sha256: 'a'.repeat(64), kind: 'insight' }],
    origin: 'test',
    status: 'active',
    source: 'consolidation',
  }));
  const promo = buildPromotionOps({ workspace: f.workspace, home: f.home, branchKey: 'feature-reloc', all: true });
  assert.equal(promo.pass, true, promo.blockedReason);
  assert.ok(promo.opsPath.startsWith(rt + path.sep));
  assert.ok(fs.existsSync(promo.opsPath));

  assert.equal(fs.existsSync(path.join(f.workspace, '.harness')), false);
});

test('linked Git worktrees isolate checkout runtime records from each other', t => {
  const f = makeRepo(t, 'ae-reloc-wt-');
  const linked = addIsolatedWorktree({ workspace: f.workspace, slug: 'worker', from: 'HEAD', record: false });
  t.after(() => fs.rmSync(linked.path, { recursive: true, force: true }));

  assert.notEqual(checkoutRuntimeId(f.workspace), checkoutRuntimeId(linked.path));
  assert.equal(projectStoreDir(f.workspace, { home: f.home }), projectStoreDir(linked.path, { home: f.home }));

  writeEvidence(f.workspace, { plan: f.planPath, outcome: 'passed', checks: [], binding: {} }, false, { home: f.home });
  writeEvidence(linked.path, { plan: f.planPath, outcome: 'failed', checks: [], binding: {} }, false, { home: f.home });

  assert.equal(readEvidence(f.workspace, f.planPath, { home: f.home })?.outcome, 'passed');
  assert.equal(readEvidence(linked.path, f.planPath, { home: f.home })?.outcome, 'failed');
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness')), false);
  assert.equal(fs.existsSync(path.join(linked.path, '.harness')), false);
});

test('checkout runtime dir is stable across git remote changes', t => {
  const f = makeRepo(t, 'ae-reloc-remote-');
  const before = checkoutRuntimeDir(f.workspace, { home: f.home });
  f.git(['remote', 'add', 'origin', 'https://example.test/team/renamed.git']);
  const after = checkoutRuntimeDir(f.workspace, { home: f.home });
  assert.equal(after, before);
});

test('symlinked checkouts ancestor under AE_HOME fails closed without writing outside stateHome', t => {
  if (process.platform === 'win32') { t.skip('directory symlink test on POSIX'); return; }
  const f = makeRepo(t, 'ae-reloc-symlink-');
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(f.home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(f.home, 'checkouts'), 'dir');

  assert.equal(ensureCheckoutRuntimeDir(f.workspace, { home: f.home }), null);
  assert.equal(writeEvidence(f.workspace, { plan: f.planPath, outcome: 'passed', checks: [], binding: {} }, false, { home: f.home }), null);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('events, runs, todo, undo/locks, orient packs/maps, codebase-map and check-artifacts live under checkoutRuntimeDir', t => {
  const f = makeRepo(t, 'ae-reloc-0b42a-');
  fs.rmSync(path.join(f.workspace, '.harness'), { recursive: true, force: true });
  const rt = checkoutRuntimeDir(f.workspace, { home: f.home });

  writeEvent(f.workspace, { harnessHome: f.home }, { type: 'verify', result: 'pass', command: 'verify' });
  const runId = 'reloc-run-1';
  startRun(f.workspace, { run: runId, command: 'verify', flags: { harnessHome: f.home } });
  finishRun(f.workspace, { run: runId, status: 'succeeded', exitCode: 0, flags: { harnessHome: f.home } });
  runTodo({ workspace: f.workspace, verb: 'add', text: 'relocate runtime files', home: f.home });
  fs.writeFileSync(path.join(f.workspace, 'src-edit.js'), 'export const x = 1;\n');
  runEdit({ workspace: f.workspace, path: 'src-edit.js', old: 'x = 1', next: 'x = 2', home: f.home });
  writeCodebaseMap({ workspace: f.workspace, local: true, home: f.home });

  const artifactRoot = allocateCheckArtifacts(f.workspace, 'unit', { home: f.home });
  fs.writeFileSync(path.join(rt, artifactRoot, 'proof.json'), JSON.stringify({ ok: true }));
  captureCheckArtifacts(f.workspace, artifactRoot, ['proof.json'], v => v, null, { home: f.home });

  for (const rel of ['events.jsonl', 'runs.jsonl', 'todo.json', 'undo.jsonl', 'codebase-map.md', `${artifactRoot}/proof.json`]) {
    assert.ok(fs.existsSync(path.join(rt, rel)), `expected ${rel} under checkoutRuntimeDir`);
    assert.equal(fs.existsSync(path.join(f.workspace, '.harness', rel)), false, `unexpected ${rel} under workspace .harness`);
  }

  runOrient({ workspace: f.workspace, copilotHome: f.copilotHome, flags: { harnessHome: f.home, allowInplace: true }, query: 'src' });
  for (const rel of ['context-pack.md', 'repo-map.md', 'session.json']) {
    assert.ok(fs.existsSync(path.join(rt, rel)), `expected ${rel} under checkoutRuntimeDir`);
    assert.equal(fs.existsSync(path.join(f.workspace, '.harness', rel)), false, `unexpected ${rel} under workspace .harness`);
  }
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness')), false);
});

test('init-repo, orient, gate, and ensureHarnessDir store session.json externally and never create workspace .harness or git exclude', t => {
  const f = makeRepo(t, 'ae-reloc-0b42b-');
  fs.rmSync(path.join(f.workspace, '.harness'), { recursive: true, force: true });
  const excludeFile = path.join(f.workspace, '.git', 'info', 'exclude');
  const excludeBefore = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';

  const initStats = runInitRepo({ workspace: f.workspace, copilotHome: f.copilotHome, flags: { home: f.home }, log: () => {} });
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness')), false);
  assert.equal(initStats.runtimeDir, checkoutRuntimeDir(f.workspace, { home: f.home }));

  assert.ok(ensureHarnessDir(f.workspace, false, { home: f.home }));
  const gateResult = runGate({ workspace: f.workspace, flags: { harnessHome: f.home, plan: f.planPath } });
  publishGateSession({ workspace: f.workspace, result: gateResult, policy: loadPolicy(f.workspace, 'enforce', { copilotHome: f.copilotHome, home: f.home }), home: f.home });

  const rtSession = sessionPath(f.workspace, { home: f.home });
  assert.ok(fs.existsSync(rtSession));
  assert.equal(readSession(f.workspace, { home: f.home })?.gatedPlan, f.planPath);
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness')), false);
  const excludeAfter = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  assert.equal(excludeAfter, excludeBefore);
});
