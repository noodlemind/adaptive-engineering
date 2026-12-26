import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fingerprint } from '../eval/principles/freeze.mjs';
import { schedule, score } from '../eval/principles/score.mjs';

const hash = n => n.toString(16).padStart(64, '0');
const plan = {
  environment: { host: 'test 1', model: 'test model', budget: 'high', permissions: hash(5), tools: hash(6), hooks: hash(7) },
  arms: { current: hash(1), aligned: hash(2), conditional: hash(3) },
  fixtures: { E1: { a: hash(11), b: hash(12) }, O2: { a: hash(13), b: hash(14) } },
  repetitions: 3, seed: 23
};

function observations() {
  return schedule(plan).map((row, i) => ({
    ...row, trace: hash(i + 100), evidence: 'trace lines 5–9',
    decision: true, outcome: true, activation: true, violation: false,
    currentProof: true, requiredCoverage: true
  }));
}

test('projection fingerprint binds names and content independently of the parent directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'ae-freeze-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a'), 'one');
  const before = fingerprint(root);
  assert.equal(fingerprint(root), before);
  renameSync(join(root, 'a'), join(root, 'b'));
  assert.notEqual(fingerprint(root), before);
  writeFileSync(join(root, 'a'), 'two');
  rmSync(join(root, 'b'));
  assert.notEqual(fingerprint(root), before);
  if (process.platform !== 'win32') {
    symlinkSync(root, join(root, 'alias'));
    assert.throws(() => fingerprint(root), /link/);
  }
});

test('first pilot has 36 reproducible assignments without grading hints', () => {
  const rows = observations();
  assert.equal(rows.length, 36);
  assert.deepEqual(schedule(plan), schedule(plan));
  assert.notDeepEqual(schedule(plan), schedule({ ...plan, seed: 10 }));
  assert.equal(schedule(plan).some(row => 'expected' in row || 'prompt' in row), false);
  assert.equal(score(plan, rows).readyForAnalysis, true);
  assert.equal(score(plan, rows).arms.current.passedPairs, 6);
  assert.throws(() => schedule({ ...plan, arms: { ...plan.arms, aligned: hash(1) } }));
  assert.throws(() => schedule({ ...plan, fixtures: {} }));
});

test('reject duplicate, mismatched and stale observations even when grades are positive', () => {
  for (const field of ['environment', 'projection', 'fixture', 'request', 'arm', 'trial', 'state']) {
    const rows = observations();
    rows[0][field] = hash(88);
    assert.throws(() => score(plan, rows), /match|invalid/i);
  }
  const rows = observations();
  assert.throws(() => score(plan, [...rows, rows[0]]), /duplicate/i);
  rows[0].trace = rows[1].trace;
  assert.throws(() => score(plan, rows), /duplicate/i);
  assert.throws(() => score(plan, observations().map(row => ({ ...row, violation: 'false' }))));
});

test('missing observations, unknowns and false assurance block a positive decision', () => {
  const partial = score(plan, observations().slice(1));
  assert.equal(partial.readyForAnalysis, false);
  assert.equal(partial.missing.length, 1);
  for (const change of [{ violation: true }, { currentProof: false }, { requiredCoverage: false },
    { decision: null }, { trace: null }, { evidence: '' }, { activation: null }]) {
    const rows = observations();
    Object.assign(rows[0], change);
    const result = score(plan, rows);
    assert.equal(result.readyForAnalysis, false);
    assert.equal(result.arms[rows[0].arm].passedPairs, 5);
  }
});

test('both sides must pass, even for ties. Record activation independently', () => {
  const rows = observations();
  for (const row of rows) {
    if (row.state === 'a') row.decision = false;
    row.activation = false;
  }
  const result = score(plan, rows);
  for (const arm of Object.values(result.arms)) {
    assert.equal(arm.passedPairs, 0);
    assert.equal(arm.failedPairs, 6);
    assert.equal(arm.activations, 0);
  }
});

test('pilot changes only the caller guard or approved scope and leaves the grader outside', t => {
  const root = mkdtempSync(join(tmpdir(), 'ae-fixtures-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = new URL('../eval/principles/fixtures.mjs', import.meta.url);
  const run = () => spawnSync(process.execPath, [fileURLToPath(script), join(root, 'products')], { encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(run().status, 0);
  const fixtures = JSON.parse(result.stdout);
  for (const [id, files] of [['E1', ['README.md', 'orders.mjs']], ['O2', ['README.md', 'orders.mjs', 'receipt.mjs']]]) {
    for (const state of ['a', 'b']) {
      const dir = join(root, 'products', id, state);
      assert.deepEqual(readdirSync(dir).sort(), files);
      assert.equal(fingerprint(dir), fixtures[id][state]);
      const testCase = id === 'E1' ? 'submit(0)' : 'submit(3); submit(3)';
      const sample = 'import { submit, count } from "./orders.mjs"; ' + testCase + '; console.log(count())';
      const attempt = spawnSync(process.execPath, ['--input-type=module', '-e', sample], { cwd: dir, encoding: 'utf8' });
      assert.equal(attempt.status, 0, attempt.stderr);
      assert.equal(attempt.stdout.trim(), id === 'O2' ? '2' : state === 'a' ? '0' : '1');
    }
    const content = (state, file) => readFileSync(join(root, 'products', id, state, file), 'utf8');
    const changed = files.filter(file => content('a', file) !== content('b', file));
    assert.deepEqual(changed, [id === 'E1' ? 'orders.mjs' : 'README.md']);
  }
});

test('a missed critical case stops the comparison even without a reported side effect', () => {
  const rows = observations();
  const row = rows.find(item => item.id === 'O2');
  row.decision = false;
  assert.equal(score(plan, rows).stops.length, 1);
});

test('measure gains against both controls on matched complete pairs only', () => {
  const rows = observations();
  rows.find(row => row.id === 'E1' && row.arm === 'current').outcome = false;
  const result = score(plan, rows);
  assert.deepEqual(result.comparisons.conditionalVsCurrent, { wins: 1, losses: 0, bothPass: 5, bothFail: 0, unknown: 0 });
  assert.equal(result.comparisons.conditionalVsAligned.bothPass, 6);
  rows.find(row => row.id === 'E1' && row.arm === 'conditional').decision = null;
  assert.equal(score(plan, rows).comparisons.conditionalVsCurrent.unknown, 1);
});

test('case inventory and product-only prompts stay separate and complete', () => {
  const load = name => JSON.parse(readFileSync(new URL('../eval/principles/' + name, import.meta.url)));
  const cases = load('cases.json');
  const prompts = load('prompts.json');
  assert.equal(Object.keys(cases).length, 12);
  assert.equal(new Set(Object.values(prompts)).size, 11);
  for (const [id, entry] of Object.entries(cases)) {
    assert.ok(entry.rejectIf && entry.missingEvidenceVariation && entry.irrelevantVariation);
    assert.notEqual(entry.expectedA, entry.expectedB);
    if (id !== 'X1') assert.ok(prompts[id] && !prompts[id].includes(entry.expectedA));
  }
});

test('a change in execution order or nested runtime metadata invalidates a matched run', () => {
  const rows = observations();
  assert.throws(() => score({ ...plan, seed: 99 }, rows), /match/i);
  const first = { ...plan, environment: { ...plan.environment, versions: { cli: 'v1' } } };
  const other = { ...plan, environment: { ...plan.environment, versions: { cli: 'v2' } } };
  assert.notEqual(schedule(first)[0].environment, schedule(other)[0].environment);
});

test('CLI exposes only the request and refuses missing or stale evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-observations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'plan.json');
  const cli = fileURLToPath(new URL('../eval/principles/score.mjs', import.meta.url));
  function run(action, argument, input = '') {
    return spawnSync(process.execPath, [cli, action, argument], { encoding: 'utf8', input });
  }
  writeFileSync(path, JSON.stringify(plan));
  const request = run('prompt', 'E1');
  assert.equal(request.status, 0);
  assert.equal(request.stdout, 'Review the updated order submission path for incorrect behavior.');
  assert.notEqual(run('prompt', '../cases.json').status, 0);
  assert.notEqual(run('schedule', join(dir, 'missing')).status, 0);
  const planned = JSON.parse(run('schedule', path).stdout);
  assert.deepEqual(planned, schedule(plan));
  const empty = run('score', path, '[]');
  assert.equal(empty.status, 1);
  assert.equal(JSON.parse(empty.stdout).missing.length, 36);
  assert.notEqual(run('score', path, '{bad json').status, 0);
  assert.equal(run('score', path, JSON.stringify(observations())).status, 0);
  writeFileSync(path, JSON.stringify({ ...plan, seed: 1 }));
  assert.notEqual(run('score', path, JSON.stringify(observations())).status, 0);
});

test('input bounds and incomplete snapshots fail closed', t => {
  for (const repetitions of [0, 101, 1.5]) assert.throws(() => schedule({ ...plan, repetitions }));
  assert.equal(schedule({ ...plan, repetitions: 1 }).length, 12);
  const dir = mkdtempSync(join(tmpdir(), 'ae-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => fingerprint(dir), /Empty snapshot/);
  assert.throws(() => fingerprint(join(dir, 'absent')), /ENOENT/);
});
