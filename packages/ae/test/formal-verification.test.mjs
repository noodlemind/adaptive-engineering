import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateCommand, runNamedCheck } from '../lib/checks.mjs';
import { configureCheckConfiguration, inspectCheckConfiguration } from '../lib/check-configuration.mjs';
import { behavioralProof } from '../lib/verify.mjs';
import { detectFormalTools } from '../lib/formal/detect.mjs';
import { scanFormalAntiCheat, validateFormalConfig } from '../lib/formal/anti-cheat.mjs';
import { inspectFormalChecks } from '../lib/formal/status.mjs';
import { buildMermaidStatechart, parseTlcDot, parseTlcOutput } from '../lib/formal/statechart.mjs';
import { inspectCheckReadiness } from '../lib/check-readiness.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function makeTempGitRepo(t, files = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-formal-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const copilot = path.join(root, 'copilot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(copilot, { recursive: true });

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AE_HOME: home,
    HARNESS_HOME: home,
    COPILOT_HOME: copilot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Formal Test',
    GIT_AUTHOR_EMAIL: 'formal@example.test',
    GIT_COMMITTER_NAME: 'Formal Test',
    GIT_COMMITTER_EMAIL: 'formal@example.test',
  };

  const git = (...args) => {
    const res = spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };

  git('init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  git('add', '.');
  git('commit', '-q', '-m', 'seed');
  const head = git('rev-parse', 'HEAD');
  return { root, ws, home, copilot, env, git, head };
}

test('validateCommand, validateFormalConfig, and configureCheckConfiguration support proof: formal safely', (t) => {
  const { ws, home, copilot, head } = makeTempGitRepo(t, {
    '.ae-project/policy.yaml': 'version: 1\nenforcement: enforce\n',
    'specs/gate.tla': '---- MODULE gate ----\n====\n',
  });

  const valid = {
    command: ['node', '-e', 'process.exit(0)'],
    proof: 'formal',
    formal: {
      tool: 'tlc',
      spec: 'specs/gate.tla',
      covered_files: ['src/gate.js'],
      sync_commit: head,
      bounds: 'MaxSteps = 3',
      negative_control: 'Removed lock guard fails invariant',
    },
  };
  assert.equal(validateCommand('gate-model', valid), null);
  assert.equal(validateFormalConfig('gate-model', { proof: 'behavior', formal: { tool: 'tlc' } }), 'gate-model.formal requires gate-model.proof to be formal');
  assert.match(validateFormalConfig('gate-model', { proof: 'formal', formal: { spec: '../escape.tla' } }), /repo-relative/);
  assert.match(validateFormalConfig('gate-model', { proof: 'formal', formal: { sync_commit: 'not-a-sha' } }), /hex commit SHA/);

  const initial = inspectCheckConfiguration({ workspace: ws, home });
  configureCheckConfiguration({
    workspace: ws,
    home,
    copilotHome: copilot,
    input: {
      schema: 1,
      expectedDigest: initial.sourceDigest,
      rationale: 'Add formal invariant check for gate transitions',
      checks: { 'gate-model': valid },
    },
  });
  const afterConfig = inspectCheckConfiguration({ workspace: ws, home });
  assert.equal(afterConfig.checks['gate-model'].proof, 'formal');
  assert.equal(afterConfig.checks['gate-model'].formal.tool, 'tlc');

  // A repo with ONLY proof: formal still requires at least one proof: behavior check for readiness.
  const readiness = inspectCheckReadiness({ workspace: ws, home, copilotHome: copilot });
  assert.equal(readiness.ready, false);
});

test('scanFormalAntiCheat rejects sorry, Admitted, native_decide, axiom, Z3 unknown, and empty TLC configs', (t) => {
  const { ws } = makeTempGitRepo(t, {
    'specs/bad.lean': '-- comment mentioning sorry\ntheorem ok : True := by\n  sorry\n',
    'specs/native.lean': 'theorem bad_native : True := by\n  native_decide\n',
    'specs/axiom.lean': 'axiom fake : False\n',
    'specs/good.lean': '(* ignored *) -- comment\ntheorem ok : True := trivial\n',
    'specs/bad.v': '(* comment Admitted. *)\nLemma x : True. Proof. Admitted.\n',
    'specs/empty_cfg.tla': '---- MODULE empty_cfg ----\n====\n',
    'specs/empty_cfg.cfg': 'INIT Init\nNEXT Next\n',
    'specs/good_tlc.tla': '---- MODULE good_tlc ----\n====\n',
    'specs/good_tlc.cfg': 'INIT Init\nNEXT Next\nINVARIANT Safety\n',
  });

  const leanSorry = scanFormalAntiCheat({ workspace: ws, specPath: 'specs/bad.lean', tool: 'lean' });
  assert.equal(leanSorry.passed, false);
  assert.ok(leanSorry.findings.some((f) => f.code === 'lean-sorry'));

  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/native.lean', tool: 'lean' }).passed, false);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/axiom.lean', tool: 'lean' }).passed, false);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/good.lean', tool: 'lean' }).passed, true);

  const coqAdmitted = scanFormalAntiCheat({ workspace: ws, specPath: 'specs/bad.v', tool: 'coq' });
  assert.equal(coqAdmitted.passed, false);
  assert.ok(coqAdmitted.findings.some((f) => f.code === 'coq-admitted'));

  const z3Unknown = scanFormalAntiCheat({ workspace: ws, tool: 'z3', stdout: 'sat\nunknown\n' });
  assert.equal(z3Unknown.passed, false);
  assert.ok(z3Unknown.findings.some((f) => f.code === 'z3-inconclusive'));

  const tlcNoInv = scanFormalAntiCheat({ workspace: ws, specPath: 'specs/empty_cfg.tla', tool: 'tlc', stdout: '12 states generated, 6 distinct states found' });
  assert.equal(tlcNoInv.passed, false);
  assert.ok(tlcNoInv.findings.some((f) => f.code === 'tlc-no-invariant'));

  const tlcGood = scanFormalAntiCheat({ workspace: ws, specPath: 'specs/good_tlc.tla', tool: 'tlc', stdout: 'Model checking completed. No error has been found.\n12 states generated, 6 distinct states found' });
  assert.equal(tlcGood.passed, true);
});

test('runNamedCheck fails closed when a passing formal check triggers anti-cheat, and behavioralProof requires behavior alongside formal', async (t) => {
  const { ws, home, copilot, head } = makeTempGitRepo(t, {
    '.ae-project/policy.yaml': 'version: 1\nenforcement: enforce\n',
    'specs/gap.lean': 'theorem bad : False := by\n  sorry\n',
  });

  const result = await runNamedCheck(
    ws,
    'lean-proof',
    {
      command: [process.execPath, '-e', 'process.exit(0)'],
      proof: 'formal',
      formal: { tool: 'lean', spec: 'specs/gap.lean', sync_commit: head },
    },
    { copilotHome: copilot, home, recordRoot: ws },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.proof, 'formal');
  assert.match(result.message, /anti-cheat failed/i);

  // Formal proof alone cannot mark behavioralProof as 'behavior'; behavior + formal passes cleanly.
  assert.equal(behavioralProof([{ id: 'm', proof: 'formal', status: 'passed' }]), 'unproven');
  assert.equal(
    behavioralProof([
      { id: 'm', proof: 'formal', status: 'passed' },
      { id: 'u', proof: 'behavior', status: 'passed' },
    ]),
    'behavior',
  );
});

test('inspectFormalChecks & ae formal status detect sync vs stale covered files across commits', (t) => {
  const { ws, home, env, git, head } = makeTempGitRepo(t, {
    '.ae-project/policy.yaml': 'version: 1\nenforcement: enforce\n',
    'src/lease.js': 'export const leaseMs = 1000;\n',
    'specs/lease.tla': '---- MODULE lease ----\n====\n',
    'specs/lease.cfg': 'INIT Init\nNEXT Next\nINVARIANT ExclusiveLease\n',
  });

  const checksYaml = [
    'version: 1',
    'checks:',
    '  lease-model:',
    `    command: ["node", "-e", "process.exit(0)"]`,
    '    proof: formal',
    '    formal:',
    '      tool: tlc',
    '      spec: specs/lease.tla',
    '      covered_files:',
    '        - src/lease.js',
    `      sync_commit: ${head}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ws, '.ae-project/checks.yaml'), checksYaml, 'utf8');
  git('add', '.ae-project/checks.yaml');
  git('commit', '-q', '-m', 'add formal check');

  const inSync = inspectFormalChecks({ workspace: ws, home });
  assert.equal(inSync.total, 1);
  assert.equal(inSync.staleCount, 0);
  assert.equal(inSync.checks[0].status, 'in-sync');

  fs.writeFileSync(path.join(ws, 'src/lease.js'), 'export const leaseMs = 2500;\n', 'utf8');
  git('add', 'src/lease.js');
  git('commit', '-q', '-m', 'change lease timing');

  const rawCli = execFileSync(process.execPath, [binPath, 'formal', 'status', '--workspace', ws, '--ae-home', home, '--json'], { env, encoding: 'utf8' });
  const parsedCli = JSON.parse(rawCli);
  assert.equal(parsedCli.staleCount, 1);
  assert.equal(parsedCli.checks[0].status, 'stale');
  assert.deepEqual(parsedCli.checks[0].changedCoveredFiles, ['src/lease.js']);
});

test('detectFormalTools discovers installed binaries from PATH without downloading', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-formal-path-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ext = process.platform === 'win32' ? '.cmd' : '';
  const makeExe = (name) => {
    const file = path.join(dir, `${name}${ext}`);
    fs.writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
    return file;
  };
  const fakeZ3 = makeExe('z3');
  const fakeQuint = makeExe('quint');

  const detected = detectFormalTools({ env: { PATH: dir }, platform: process.platform });
  assert.equal(detected.tools.z3.installed, true);
  assert.equal(fs.realpathSync.native(detected.tools.z3.path), fakeZ3);
  assert.equal(detected.tools.quint.installed, true);
  assert.equal(fs.realpathSync.native(detected.tools.quint.path), fakeQuint);
  assert.equal(detected.tools.cbmc.installed, false);
});

test('parseTlcOutput, parseTlcDot, and buildMermaidStatechart project counterexamples and view labels', () => {
  const sampleTlc = [
    'Error: Invariant ExclusiveLease is violated.',
    'Error: The behavior up to this point is:',
    'State 1: <Initial predicate>',
    '/\\ state = "idle"',
    '/\\ holders = 0',
    'State 2: <Acquire line 12, col 3 of module lease>',
    '/\\ state = "held"',
    '/\\ holders = 1',
    'State 3: <DoubleAcquire line 20, col 3 of module lease>',
    '/\\ state = "held"',
    '/\\ holders = 2',
    '15 states generated, 7 distinct states found',
  ].join('\n');

  const parsed = parseTlcOutput(sampleTlc);
  assert.equal(parsed.passed, false);
  assert.deepEqual(parsed.violatedInvariants, ['ExclusiveLease']);
  assert.equal(parsed.statesFound, 15);
  assert.equal(parsed.distinctStates, 7);
  assert.equal(parsed.counterexample.length, 3);

  const dot = [
    'digraph diskgraph {',
    '"s1" [label="/\\\\ state = \\"idle\\"\\n/\\\\ holders = 0"];',
    '"s2" [label="/\\\\ state = \\"held\\"\\n/\\\\ holders = 1"];',
    '"s3" [label="/\\\\ state = \\"held\\"\\n/\\\\ holders = 2"];',
    '"s1" -> "s2" [label="Acquire"];',
    '"s2" -> "s3" [label="DoubleAcquire"];',
    '}',
  ].join('\n');
  const graph = parseTlcDot(dot);
  assert.equal(graph.nodes.size, 3);
  assert.equal(graph.edges.length, 2);

  const mermaid = buildMermaidStatechart({
    ...graph,
    counterexample: parsed.counterexample,
    violatedInvariants: parsed.violatedInvariants,
    view: {
      title: 'Lease Statechart',
      state: (v) => (v.holders > 1 ? 'DOUBLE HELD' : v.state),
      step: (action) => (action === 'DoubleAcquire' ? 'second worker acquires lease' : 'acquire lease'),
    },
  });
  assert.match(mermaid.chartMmd, /stateDiagram-v2/);
  assert.match(mermaid.chartMmd, /DOUBLE HELD/);
  assert.match(mermaid.chartMmd, /class S\d+ breaks/);
  assert.equal(mermaid.bugPathSteps[2].action, 'second worker acquires lease');
});

test('dogfood AE lifecycle formal spec passes anti-cheat audit and view module projects states', async () => {
  const antiCheat = scanFormalAntiCheat({ workspace: repoRoot, specPath: 'specs/formal/ae_lifecycle.tla', tool: 'tlc' });
  assert.equal(antiCheat.passed, true, JSON.stringify(antiCheat.findings));

  const viewMod = await import('../' + '../../specs/formal/ae_lifecycle.view.mjs');
  assert.equal(viewMod.state({ mode: 'Answer', planState: 'none', intentHashMatches: true }), 'Answer (read-only)');
  assert.equal(viewMod.state({ mode: 'Deliver', planState: 'locked', intentHashMatches: false }), 'Deliver (locked, intent drifted)');
  assert.equal(viewMod.step('RunVerify'), 'ae verify passes cleanly');
});

test('anti-cheat and path checks block Windows drive escapes, sorryAx, private axiom, Coq admit., and large passing graph drops', (t) => {
  const { ws } = makeTempGitRepo(t, {
    'specs/sorry_ax.lean': 'theorem leak : False := sorryAx _ false\n',
    'specs/priv_axiom.lean': 'private axiom escape : False\n',
    'specs/admit.v': 'Lemma weak : False. Proof. admit. Qed.\n',
  });

  assert.match(validateFormalConfig('win', { proof: 'formal', formal: { spec: 'C:/Windows/win.ini' } }), /repo-relative/);
  assert.match(validateFormalConfig('win', { proof: 'formal', formal: { covered_files: ['C:foo.js'] } }), /repo-relative/);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'C:/Windows/win.ini', tool: 'tlc' }).passed, false);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/sorry_ax.lean', tool: 'lean' }).passed, false);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/priv_axiom.lean', tool: 'lean' }).passed, false);
  assert.equal(scanFormalAntiCheat({ workspace: ws, specPath: 'specs/admit.v', tool: 'coq' }).passed, false);

  const largeNodes = new Map([
    ['n1', { id: 'n1', vars: { step: 1 } }],
    ['n2', { id: 'n2', vars: { step: 2 } }],
    ['n3', { id: 'n3', vars: { step: 3 } }],
  ]);
  const truncated = buildMermaidStatechart({
    nodes: largeNodes,
    edges: [{ from: 'n1', to: 'n2', action: 'Next' }, { from: 'n2', to: 'n3', action: 'Next' }],
    maxStates: 2,
  });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.stateCount, 2);
  assert.match(truncated.chartMmd, /S1 --> S2 : Next/);
});

test('exhaustive BFS over ae_lifecycle state transitions proves AE-I1, AE-I2, AE-I3 and catches broken mutation negative control', () => {
  function explore({ clearLearningOnMutate }) {
    const modes = ['Answer', 'Investigate', 'Review', 'Deliver'];
    const queue = modes.map((mode) => ({
      mode,
      planState: 'none',
      intentHashMatches: true,
      productMutated: false,
      evidenceFresh: false,
      verifiedLearningRecorded: false,
    }));
    const seen = new Set();
    const violations = [];
    while (queue.length) {
      const s = queue.shift();
      const key = JSON.stringify(s);
      if (seen.has(key)) continue;
      seen.add(key);

      if (s.productMutated && !(s.mode === 'Deliver' && ['locked', 'verified', 'completed'].includes(s.planState))) {
        violations.push({ inv: 'AE-I1', state: s });
      }
      if (s.verifiedLearningRecorded && !(['verified', 'completed'].includes(s.planState) && s.evidenceFresh && s.intentHashMatches)) {
        violations.push({ inv: 'AE-I2', state: s });
      }
      if (s.mode !== 'Deliver' && s.productMutated) {
        violations.push({ inv: 'AE-I3', state: s });
      }

      if (s.mode !== 'Deliver') queue.push({ ...s, mode: 'Deliver' });
      if (s.mode === 'Deliver' && s.planState === 'none') queue.push({ ...s, planState: 'draft' });
      if (s.mode === 'Deliver' && s.planState === 'draft' && s.intentHashMatches) queue.push({ ...s, planState: 'locked' });
      if (s.intentHashMatches) queue.push({ ...s, intentHashMatches: false, evidenceFresh: false, verifiedLearningRecorded: false });
      if (s.mode === 'Deliver' && !s.intentHashMatches) queue.push({ ...s, intentHashMatches: true, evidenceFresh: false });
      if (s.mode === 'Deliver' && ['locked', 'verified'].includes(s.planState) && s.intentHashMatches) {
        queue.push({
          ...s,
          productMutated: true,
          evidenceFresh: false,
          planState: 'locked',
          ...(clearLearningOnMutate ? { verifiedLearningRecorded: false } : {}),
        });
      }
      if (s.mode === 'Deliver' && ['locked', 'verified'].includes(s.planState) && s.intentHashMatches) {
        queue.push({ ...s, evidenceFresh: true, planState: 'verified' });
      }
      if (s.mode === 'Deliver' && s.planState === 'verified' && s.evidenceFresh && s.intentHashMatches) {
        queue.push({ ...s, verifiedLearningRecorded: true });
      }
      if (s.mode === 'Deliver' && s.planState === 'verified' && s.evidenceFresh && s.intentHashMatches && s.verifiedLearningRecorded) {
        queue.push({ ...s, planState: 'completed' });
      }
    }
    return { visited: seen.size, violations };
  }

  const fixed = explore({ clearLearningOnMutate: true });
  assert.ok(fixed.visited > 10);
  assert.deepEqual(fixed.violations, []);

  // Negative control: omitting verifiedLearningRecorded reset on MutateProduct must break AE-I2.
  const broken = explore({ clearLearningOnMutate: false });
  assert.ok(broken.violations.some((v) => v.inv === 'AE-I2'));
});
