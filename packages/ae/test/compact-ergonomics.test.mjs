import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { collectChangedFiles } from '../lib/plan-scope.mjs';
import { FLOW_CLASSES } from '../lib/review-synthesis.mjs';
import { writeChecks } from './helpers/cli-fixtures.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function fixture(t) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-compact-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'test'), { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  const git = args => {
    const r = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }, null, 2));
  fs.writeFileSync(path.join(workspace, 'src', 'math.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(workspace, 'test', 'math.test.js'), 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/math.js";\ntest("add", () => assert.equal(add(1, 2), 3));\n');
  writeChecks(workspace, {
    'unit-test': { command: [process.execPath, '-e', 'process.exit(0)'] },
  });
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  const runAe = (args, input = undefined) => spawnSync(process.execPath, [binPath, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      HOME: root,
      AE_HOME: home,
      COPILOT_HOME: copilotHome,
    },
  });

  // Ensure checks configured & workspace trusted cleanly.
  const initRes = runAe(['init-repo', '--workspace', workspace, '--ae-home', home, '--copilot-home', copilotHome, '--json']);
  assert.equal(initRes.status, 0, initRes.stderr);
  git(['add', '.']);
  git(['commit', '-qm', 'init-ae']);
  const checkRes = runAe(['checks', 'list', '--workspace', workspace, '--ae-home', home, '--copilot-home', copilotHome, '--json']);
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const checksList = JSON.parse(checkRes.stdout);
  const firstCheck = checksList.checks?.[0]?.name || checksList.available?.[0]?.name || checksList.configured?.[0]?.name;

  const trustRes = runAe(['trust', 'approve', '--workspace', workspace, '--ae-home', home, '--json']);
  assert.equal(trustRes.status, 0, trustRes.stderr);

  return { root, workspace, home, copilotHome, git, runAe, firstCheck };
}

function reviewed(template) {
  const input = structuredClone(template);
  for (const result of input.results) {
    result.status = 'completed';
    for (const row of result.flow_ledger || []) {
      row.entry = 'add';
      if (row.flow_class === 'positive') Object.assign(row, {
        input: '1 and 2', expected: '3', observed: 'returns 3 on the numeric path',
      });
    }
  }
  return input;
}

test('orient --compact returns substantially smaller payload with core actionable fields', t => {
  const f = fixture(t);
  const full = f.runAe(['orient', '--read', '--context-version', '2', '--deliver', '--query', 'update add', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  const compact = f.runAe(['orient', '--read', '--context-version', '2', '--deliver', '--compact', '--query', 'update add', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(compact.status, 0, compact.stderr);
  const fullData = JSON.parse(full.stdout);
  const compactData = JSON.parse(compact.stdout);

  assert.ok(compact.stdout.length < full.stdout.length, `expected compact (${compact.stdout.length}) < full (${full.stdout.length})`);
  assert.equal(compactData.schema, fullData.schema);
  assert.ok('workflow' in compactData);
  assert.ok('trust' in compactData && typeof compactData.trust.trusted === 'boolean');
  assert.ok('checkReadiness' in compactData);
  assert.ok('task' in compactData);
  assert.equal(compactData.slice, undefined);
});

test('review prepare --compact emits valid assembleTemplate with 8 flow classes and assemble --compact reports missingRequirements', t => {
  const f = fixture(t);
  // Create a real code diff.
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.js'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');

  const prepRes = f.runAe(['review', 'prepare', '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(prepRes.status, 0, prepRes.stderr);
  const prep = JSON.parse(prepRes.stdout);

  assert.equal(prep.flowLedgerRequired, true);
  assert.ok(Array.isArray(prep.existingTestFiles) && prep.existingTestFiles.includes('test/math.test.js'));
  assert.ok(typeof prep.flowLedgerRules === 'string' && prep.flowLedgerRules.includes('test/math.test.js'));
  assert.equal(prep.assembleTemplate.packet, prep.id);
  assert.ok(Array.isArray(prep.assembleTemplate.results) && prep.assembleTemplate.results.length > 0);

  const flowEntry = prep.assembleTemplate.results.find(r => r.reviewer === 'spec-flow-analyzer');
  assert.ok(flowEntry, 'expected spec-flow-analyzer in assembleTemplate');
  assert.ok(prep.assembleTemplate.results.every(r => r.status === 'pending'));
  assert.deepEqual(flowEntry.flow_ledger.map(r => r.flow_class), [...FLOW_CLASSES]);
  const posRow = flowEntry.flow_ledger.find(r => r.flow_class === 'positive');
  assert.equal(posRow.verdict, 'gap');
  assert.equal(posRow.test, null);
  assert.equal(posRow.finding, null);
  assert.deepEqual(posRow.path, ['src/math.js:1']);
  for (const row of flowEntry.flow_ledger.filter(r => r.flow_class !== 'positive')) {
    assert.deepEqual(row.path, []);
    assert.equal(row.verdict, 'not-applicable');
    assert.equal(row.test, null);
    assert.equal(row.finding, null);
  }

  // Command string in test field returns exit 1 with guidance to use verdict:"gap" and test:null.
  const cmdTestInput = structuredClone(prep.assembleTemplate);
  const cmdTestFlow = cmdTestInput.results.find(r => r.reviewer === 'spec-flow-analyzer');
  cmdTestFlow.flow_ledger[0].verdict = 'pass';
  cmdTestFlow.flow_ledger[0].test = 'node -e "assert(true)"';
  const cmdTestRes = f.runAe(['review', 'assemble', '--packet', prep.id, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(cmdTestInput));
  assert.equal(cmdTestRes.status, 1, cmdTestRes.stderr);
  const cmdTestData = JSON.parse(cmdTestRes.stdout);
  assert.match(JSON.stringify(cmdTestData.missingRequirements), /test must start with the path of an existing test file/);
  assert.match(JSON.stringify(cmdTestData.missingRequirements), /verdict:\\"gap\\"/);

  // Removing the test file yields existingTestFiles: [] and empty-repo guidance.
  const savedTest = fs.readFileSync(path.join(f.workspace, 'test', 'math.test.js'), 'utf8');
  fs.rmSync(path.join(f.workspace, 'test', 'math.test.js'));
  const noTestPrep = f.runAe(['review', 'prepare', '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(noTestPrep.status, 0, noTestPrep.stderr);
  const noTestData = JSON.parse(noTestPrep.stdout);
  assert.deepEqual(noTestData.existingTestFiles, []);
  assert.match(noTestData.flowLedgerRules, /NO test files exist/);
  fs.writeFileSync(path.join(f.workspace, 'test', 'math.test.js'), savedTest);

  // Submitting incomplete results returns exit 1 with top-level missingRequirements and nextAction.
  const badInput = JSON.stringify({ packet: prep.id, results: [] });
  const badRes = f.runAe(['review', 'assemble', '--packet', prep.id, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], badInput);
  assert.equal(badRes.status, 1, badRes.stderr);
  const badData = JSON.parse(badRes.stdout);
  assert.equal(badData.status, 'blocked');
  assert.ok(Array.isArray(badData.missingRequirements) && badData.missingRequirements.length > 0);
  assert.ok(typeof badData.nextAction === 'string' && badData.nextAction.includes('spec-flow-analyzer'));

  const unfinished = reviewed(prep.assembleTemplate);
  unfinished.results.find(r => r.flow_ledger).flow_ledger[0].observed = '<observed>';
  for (const input of [prep.assembleTemplate, unfinished]) {
    const res = f.runAe(['review', 'assemble', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(input));
    assert.equal(res.status, 1, res.stdout);
    assert.equal(JSON.parse(res.stdout).status, 'blocked');
  }
  const okRes = f.runAe(['review', 'assemble', '--packet', prep.id, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(reviewed(prep.assembleTemplate)));
  assert.equal(okRes.status, 0, `${okRes.stderr}\n${okRes.stdout}`);
  const okData = JSON.parse(okRes.stdout);
  assert.equal(okData.status, 'ok');
  assert.equal(okData.nextAction, null);
  assert.deepEqual(okData.missingRequirements, []);
  assert.equal(okData.findingsCount, 0);
  assert.equal(okData.criticalCount, 0);
});

test('plan-update op-id collision error preserves prefix and includes unique-id hint, and verify --compact emits concise shape', t => {
  const f = fixture(t);

  const planRes = f.runAe(['plan-new', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    format: 'short',
    slug: 'compact-test',
    goal: 'Coerce inputs in add',
    acceptance: ['add(1, 2) returns 3'],
    constraints: ['Keep API'],
    scope: ['src/math.js'],
    check: 'unit-test',
  }));
  assert.equal(planRes.status, 0, `${planRes.stderr}\n${planRes.stdout}`);
  const planData = JSON.parse(planRes.stdout);
  const planPath = planData.path || planData.plan?.path;
  const rev1 = planData.revision || planData.workflow?.plan?.revision;

  const startRes = f.runAe(['plan-update', '--plan', planPath, '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    id: 'op-1',
    action: 'start',
    expect: rev1,
  }));
  assert.equal(startRes.status, 0, `${startRes.stderr}\n${startRes.stdout}`);
  const startData = JSON.parse(startRes.stdout);
  const rev2 = startData.revision || startData.workflow?.plan?.revision;

  // Reuse op-1 with a different payload -> collision error preserves prefix + adds hint.
  const collideRes = f.runAe(['plan-update', '--plan', planPath, '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    id: 'op-1',
    action: 'progress',
    expect: rev2,
    progress: { criteria: ['AC1'] },
  }));
  assert.equal(collideRes.status, 2);
  const errText = `${collideRes.stderr}\n${collideRes.stdout}`;
  assert.match(errText, /operation identity has different or corrupt payload/);
  assert.match(errText, /fresh unique id/);

  // source amendment without plan-intent authority preserves prefix + includes example JSON.
  const amendRes = f.runAe(['plan-update', '--plan', planPath, '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    id: 'op-amend-missing-auth',
    action: 'amend',
    expect: rev2,
    rationale: 'spec updated',
    intentSources: [{ path: 'README.md' }],
  }));
  assert.equal(amendRes.status, 2);
  const amendErrText = `${amendRes.stderr}\n${amendRes.stdout}`;
  assert.match(amendErrText, /source amendments require entries and explicit plan-intent authority scope/);
  assert.match(JSON.parse(amendRes.stderr).error.message, /"intentSources"/);

  // unsupported fields include allowed list.
  const badFieldRes = f.runAe(['plan-update', '--plan', planPath, '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    id: 'op-bad-field',
    action: 'amend',
    expect: rev2,
    rationale: 'spec updated',
    authorityScope: 'plan-intent',
  }));
  assert.equal(badFieldRes.status, 2);
  const badFieldErr = `${badFieldRes.stderr}\n${badFieldRes.stdout}`;
  assert.match(badFieldErr, /unsupported operation fields: authorityScope \(allowed:/);

  // verify --compact emits compact shape with failedChecks and nextAction.
  const verifyRes = f.runAe(['verify', '--plan', planPath, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.ok([0, 1].includes(verifyRes.status), verifyRes.stderr);
  const verifyData = JSON.parse(verifyRes.stdout);
  assert.ok('outcome' in verifyData);
  assert.ok(Array.isArray(verifyData.failedChecks));
  assert.ok('nextAction' in verifyData);
  assert.ok(Array.isArray(verifyData.checks));
  assert.equal(verifyData.binding, undefined);
  assert.equal(verifyData.repeatEvidence, undefined);
});

test('evo1: orient checkReadiness.checks, plan-new --start, review impactFiles/probeHints, and compound --complete', t => {
  const f = fixture(t);

  // Add a reverse dependent so review prepare --compact surfaces impactFiles.
  fs.writeFileSync(path.join(f.workspace, 'src', 'caller.js'), 'import { add } from "./math.js";\nexport const twice = x => add(x, x);\n');
  f.git(['add', 'src/caller.js']);
  f.git(['commit', '-qm', 'add caller']);

  // 1) orient --compact exposes checkReadiness.checks directly.
  const orientRes = f.runAe(['orient', '--read', '--context-version', '2', '--deliver', '--compact', '--query', 'update add', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(orientRes.status, 0, orientRes.stderr);
  const orientData = JSON.parse(orientRes.stdout);
  assert.ok(Array.isArray(orientData.checkReadiness?.checks), 'expected checkReadiness.checks array');
  assert.ok(orientData.checkReadiness.checks.includes('unit-test'), `expected unit-test in ${JSON.stringify(orientData.checkReadiness)}`);

  // 2) plan-new --start creates, starts, and runs implement gate in one call.
  const planRes = f.runAe(['plan-new', '--file', '-', '--start', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    format: 'short',
    slug: 'batched-flow',
    goal: 'Coerce inputs in add and handle bad values',
    acceptance: ['add handles numeric strings'],
    constraints: ['Keep API'],
    scope: ['src/math.js'],
    check: 'unit-test',
  }));
  assert.equal(planRes.status, 0, `${planRes.stderr}\n${planRes.stdout}`);
  const planData = JSON.parse(planRes.stdout);
  assert.equal(planData.created, true);
  assert.equal(planData.started, true);
  assert.equal(planData.startStatus, 'ok');
  assert.equal(planData.gate?.pass, true);
  assert.equal(planData.workflow?.plan?.status ?? fs.readFileSync(planData.path, 'utf8').match(/^status:\s*(.+)$/m)?.[1]?.trim(), 'in-progress');
  const planPath = planData.path;

  // Edit with boundary/error tokens to trigger probeHints.
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.js'), 'export function add(a, b) {\n  if (a === null || b === undefined) throw new Error("missing");\n  return Number(a) + Number(b);\n}\n');

  // 3) review prepare --compact surfaces impactFiles and probeHints (<= 3).
  const prepRes = f.runAe(['review', 'prepare', '--plan', planPath, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(prepRes.status, 0, `${prepRes.stderr}\n${prepRes.stdout}`);
  const prep = JSON.parse(prepRes.stdout);
  assert.ok(Array.isArray(prep.impactFiles) && prep.impactFiles.includes('src/caller.js'), `expected src/caller.js in impactFiles: ${JSON.stringify(prep.impactFiles)}`);
  assert.ok(Array.isArray(prep.probeHints) && prep.probeHints.length >= 1 && prep.probeHints.length <= 3, `unexpected probeHints: ${JSON.stringify(prep.probeHints)}`);
  assert.ok(prep.probeHints.some(h => h.includes('src/caller.js')), `expected caller hint in ${JSON.stringify(prep.probeHints)}`);

  // Complete review assemble + verify so compound --complete can satisfy completion gates.
  const revRes = f.runAe(['review', 'assemble', '--plan', planPath, '--packet', prep.id, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(reviewed(prep.assembleTemplate)));
  assert.equal(revRes.status, 0, `${revRes.stderr}\n${revRes.stdout}`);
  const verRes = f.runAe(['verify', '--plan', planPath, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(verRes.status, 0, `${verRes.stderr}\n${verRes.stdout}`);

  // 4) compound --complete compounds and completes the plan in one call.
  const compRes = f.runAe(['compound', '--plan', planPath, '--learning-decision', '-', '--complete', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    operation: 'op-comp-evo1',
    decision: 'no-learning',
    rationale: 'Straightforward coercion fix.',
  }));
  assert.equal(compRes.status, 0, `${compRes.stderr}\n${compRes.stdout}`);
  const compData = JSON.parse(compRes.stdout);
  assert.equal(compData.completed?.ok, true, JSON.stringify(compData));
  assert.equal(compData.completed?.status, 'ok');
});

test('evo2: checks configureTemplate, configure error example, top-level scope hint, and verify scope nextAction', t => {
  const f = fixture(t);

  // 1) checks list emits configureTemplate when no checks exist.
  const emptyWs = path.join(f.root, 'empty-repo');
  const emptyHome = path.join(f.root, 'empty-ae-home');
  fs.mkdirSync(emptyWs, { recursive: true });
  const initEmpty = spawnSync('git', ['init', '-q'], { cwd: emptyWs, encoding: 'utf8' });
  assert.equal(initEmpty.status, 0);
  const initAe = f.runAe(['init-repo', '--workspace', emptyWs, '--ae-home', emptyHome, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(initAe.status, 0, initAe.stderr);
  const listRes = f.runAe(['checks', 'list', '--workspace', emptyWs, '--ae-home', emptyHome, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listData = JSON.parse(listRes.stdout);
  assert.equal(listData.configureTemplate?.schema, 1);
  assert.equal(listData.configureTemplate?.expectedDigest, listData.sourceDigest);
  assert.ok(listData.configureTemplate?.checks?.['unit-test']?.command);

  // 2) invalid checks configure payload includes copy-pasteable JSON example.
  const badCfg = f.runAe(['checks', 'configure', '--file', '-', '--workspace', emptyWs, '--ae-home', emptyHome, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({ version: 1 }));
  assert.equal(badCfg.status, 2);
  assert.match(JSON.parse(badCfg.stderr).error.message, /"expectedDigest"/);

  // 3) plan-update top-level scope field includes changes.scope example.
  const planRes = f.runAe(['plan-new', '--file', '-', '--start', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    format: 'short',
    slug: 'scope-hints',
    goal: 'Adjust add',
    acceptance: ['add works'],
    constraints: ['Keep API'],
    scope: ['src/math.js'],
    check: 'unit-test',
  }));
  assert.equal(planRes.status, 0, `${planRes.stderr}\n${planRes.stdout}`);
  const planData = JSON.parse(planRes.stdout);
  const badScopeOp = f.runAe(['plan-update', '--plan', planData.path, '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    id: 'op-top-scope',
    action: 'amend',
    expect: planData.revision,
    rationale: 'need test file',
    scope: ['src/math.js', 'test/math.test.js'],
  }));
  assert.equal(badScopeOp.status, 2);
  assert.match(JSON.parse(badScopeOp.stderr).error.message, /"changes":\{"scope"/);

  // 4) verify --compact scope failure guides plan-update amendment + review re-run.
  fs.writeFileSync(path.join(f.workspace, 'src', 'extra.js'), 'export const x = 1;\n');
  const verRes = f.runAe(['verify', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(verRes.status, 1);
  const verData = JSON.parse(verRes.stdout);
  assert.ok(verData.failedChecks.some(c => c.id === 'scope' || c.id === 'plan-scope'), JSON.stringify(verData));
  assert.match(String(verData.nextAction || ''), /plan-update/);
  assert.match(String(verData.nextAction || ''), /review prepare/);
});

test('scope retains extension modules and coverage configuration alongside disposable caches', t => {
  const { workspace } = fixture(t);
  fs.mkdirSync(path.join(workspace, '__pycache__'));
  for (const file of ['extension.pyd', '.coverage.yml', '.coverage', 'math.pyc', '__pycache__/module.py']) fs.writeFileSync(path.join(workspace, file), 'new');
  assert.deepEqual(collectChangedFiles(workspace, 'HEAD').files, ['.coverage.yml', '__pycache__/module.py', 'extension.pyd']);
});

test('evo3: untracked pycache ignored in scope, review assemble infers packet id, gate --compact, and status --trust hint', t => {
  const f = fixture(t);

  // 1) status --trust hint redirects to ae trust status --json.
  const badStatus = f.runAe(['status', '--trust', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(badStatus.status, 2);
  assert.match(JSON.parse(badStatus.stderr).error.hint, /ae trust status --json/);

  // 2) plan-new --start + gate --compact.
  const planRes = f.runAe(['plan-new', '--file', '-', '--start', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    format: 'short',
    slug: 'evo3-checks',
    goal: 'Handle center window edge case',
    acceptance: ['add handles center offset'],
    constraints: ['Keep API'],
    scope: ['src/math.js'],
    check: 'unit-test',
  }));
  assert.equal(planRes.status, 0, `${planRes.stderr}\n${planRes.stdout}`);
  const planData = JSON.parse(planRes.stdout);
  const gateRes = f.runAe(['gate', '--phase', 'implement', '--plan', planData.path, '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(gateRes.status, 0, `${gateRes.stderr}\n${gateRes.stdout}`);
  const gateData = JSON.parse(gateRes.stdout);
  assert.equal(gateData.pass, true);
  assert.ok(Array.isArray(gateData.failedChecks));

  // 3) untracked __pycache__/*.pyc does NOT fail scope/verify; tracked edit outside scope still fails.
  fs.mkdirSync(path.join(f.workspace, 'src', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, 'src', '__pycache__', 'math.cpython-311.pyc'), 'bytecode');
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.js'), 'export function add(a, b) {\n  const offset = Math.floor(2 / 2);\n  return a + b + offset - offset;\n}\n');

  const prepRes = f.runAe(['review', 'prepare', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(prepRes.status, 0, `${prepRes.stderr}\n${prepRes.stdout}`);
  const prep = JSON.parse(prepRes.stdout);
  assert.ok(!prep.changedFiles.some(p => p.includes('__pycache__')), `unexpected __pycache__ in changedFiles: ${JSON.stringify(prep.changedFiles)}`);
  assert.ok(prep.probeHints.some(h => /off-by-one|even\/odd/i.test(h)), `expected window/offset probeHint in ${JSON.stringify(prep.probeHints)}`);

  // 4) review assemble works WITHOUT --packet when input.packet is present, and rejects mismatch.
  const mismatch = f.runAe(['review', 'assemble', '--plan', planData.path, '--packet', 'a'.repeat(64), '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(reviewed(prep.assembleTemplate)));
  assert.equal(mismatch.status, 2);
  assert.match(`${mismatch.stderr}\n${mismatch.stdout}`, /--packet must match input\.packet/);

  const inferRes = f.runAe(['review', 'assemble', '--plan', planData.path, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(reviewed(prep.assembleTemplate)));
  assert.equal(inferRes.status, 0, `${inferRes.stderr}\n${inferRes.stdout}`);
  assert.equal(JSON.parse(inferRes.stdout).status, 'ok');

  const verRes = f.runAe(['verify', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(verRes.status, 0, `${verRes.stderr}\n${verRes.stdout}`);
  assert.equal(JSON.parse(verRes.stdout).outcome, 'passed');
});

test('evo4: plan-new --start --compact, --packet latest/prefix, review assemble --verify, verify/compound --compact', t => {
  const f = fixture(t);

  // 1) plan-new --start --compact is tiny (< 700 bytes) with essential fields.
  const planRes = f.runAe(['plan-new', '--file', '-', '--start', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    version: 1,
    format: 'short',
    slug: 'evo4-ultra',
    goal: 'Coerce inputs in add',
    acceptance: ['add handles strings'],
    constraints: ['Keep API'],
    scope: ['src/math.js'],
    check: 'unit-test',
  }));
  assert.equal(planRes.status, 0, `${planRes.stderr}\n${planRes.stdout}`);
  assert.ok(Buffer.byteLength(planRes.stdout) < 700, `expected <700 bytes, got ${Buffer.byteLength(planRes.stdout)}: ${planRes.stdout}`);
  const planData = JSON.parse(planRes.stdout);
  assert.equal(planData.started, true);
  assert.equal(planData.gate?.pass, true);
  assert.equal(planData.status, 'in-progress');

  // 2) verify fails cleanly through review assemble --verify when out-of-scope file exists (zero gate weakening).
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.js'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
  fs.writeFileSync(path.join(f.workspace, 'src', 'extra.js'), 'export const bad = true;\n');
  const badPrepRes = f.runAe(['review', 'prepare', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(badPrepRes.status, 0, badPrepRes.stderr);
  const badPrep = JSON.parse(badPrepRes.stdout);
  const badAssemRes = f.runAe(['review', 'assemble', '--plan', planData.path, '--packet', 'latest', '--base', 'HEAD', '--verify', '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({ ...reviewed(badPrep.assembleTemplate), packet: undefined }));
  assert.equal(badAssemRes.status, 1, `expected exit 1 on out-of-scope verify: ${badAssemRes.stdout}`);
  const badAssemData = JSON.parse(badAssemRes.stdout);
  assert.equal(badAssemData.status, 'ok');
  assert.equal(badAssemData.verify?.outcome, 'failed');
  assert.ok(badAssemData.verify?.failedChecks?.some(c => c.id === 'scope' || c.id === 'plan-scope'));

  // Remove out-of-scope file, prepare again, verify prefix packet ID + --packet latest --verify.
  fs.rmSync(path.join(f.workspace, 'src', 'extra.js'));
  const prepRes = f.runAe(['review', 'prepare', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(prepRes.status, 0, prepRes.stderr);
  const prep = JSON.parse(prepRes.stdout);
  const prefix = prep.id.slice(0, 12);

  // Prefix packet ID works too.
  const prefixRes = f.runAe(['review', 'assemble', '--plan', planData.path, '--packet', prefix, '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({ ...reviewed(prep.assembleTemplate), packet: undefined }));
  assert.equal(prefixRes.status, 0, `${prefixRes.stderr}\n${prefixRes.stdout}`);

  // Batched --packet latest --verify --compact passes and persists evidence for compound --complete.
  const assemVerRes = f.runAe(['review', 'assemble', '--plan', planData.path, '--packet', 'latest', '--base', 'HEAD', '--verify', '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(reviewed(prep.assembleTemplate)));
  assert.equal(assemVerRes.status, 0, `${assemVerRes.stderr}\n${assemVerRes.stdout}`);
  const assemVer = JSON.parse(assemVerRes.stdout);
  assert.equal(assemVer.verify?.outcome, 'passed');
  assert.ok(assemVer.verify?.checksPassed > 0);

  // 3) verify --compact on pass emits checks: [] and < 450 bytes.
  const verRes = f.runAe(['verify', '--plan', planData.path, '--base', 'HEAD', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(verRes.status, 0, `${verRes.stderr}\n${verRes.stdout}`);
  assert.ok(Buffer.byteLength(verRes.stdout) < 450, `expected <450 bytes, got ${Buffer.byteLength(verRes.stdout)}: ${verRes.stdout}`);
  const verData = JSON.parse(verRes.stdout);
  assert.equal(verData.outcome, 'passed');
  assert.deepEqual(verData.checks, []);
  assert.ok(verData.checksPassed > 0);

  // 4) compound --complete --compact succeeds immediately after review assemble --verify!
  const compRes = f.runAe(['compound', '--plan', planData.path, '--learning-decision', '-', '--complete', '--compact', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify({
    operation: 'op-comp-evo4',
    decision: 'no-learning',
    rationale: 'Clean coercion.',
  }));
  assert.equal(compRes.status, 0, `${compRes.stderr}\n${compRes.stdout}`);
  const compData = JSON.parse(compRes.stdout);
  assert.equal(compData.pass, true);
  assert.equal(compData.completed?.ok, true);

  // 5) evo5: flow_ledger invalid verdict lists allowed enum, invalid range hop notes no ranges, and changes.acceptance points to criteria.
  assert.match(prep.flowLedgerRules, /pass\|defect\|gap\|not-applicable/);
  const badVerdict = structuredClone(prep.assembleTemplate);
  const badFlow = badVerdict.results.find(r => r.reviewer === 'spec-flow-analyzer');
  badFlow.flow_ledger[0].verdict = 'verified';
  badFlow.flow_ledger[0].path = ['src/math.js:1-2'];
  const badVerdictRes = f.runAe(['review', 'assemble', '--plan', planData.path, '--packet', 'latest', '--compact', '--file', '-', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], JSON.stringify(badVerdict));
  assert.equal(badVerdictRes.status, 1);
  const badVerdictText = JSON.stringify(JSON.parse(badVerdictRes.stdout).missingRequirements);
  assert.match(badVerdictText, /allowed: pass, defect, gap, not-applicable/);
  assert.match(badVerdictText, /no line ranges/);
});
