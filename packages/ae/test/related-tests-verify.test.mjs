import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildRecommendedTestCmd, discoverRelatedTestFiles, resolveRelatedTestArgs } from '../lib/related-tests.mjs';
import { behavioralProof } from '../lib/verify.mjs';
import { runNamedCheck, validateCommand } from '../lib/checks.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function makeRepo(t, files = {}) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-rel-tests-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot-home');
  fs.mkdirSync(path.join(workspace, '.ae-project'), { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  const git = args => {
    const r = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  const env = { ...process.env, HOME: root, HARNESS_HOME: home };
  const ae = (args, input) => spawnSync(process.execPath, [binPath, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env,
    ...(input !== undefined ? { input: typeof input === 'string' ? input : JSON.stringify(input) } : {}),
  });
  return { root, workspace, home, copilotHome, git, ae };
}

function fillTemplate(template, existingTest) {
  const out = structuredClone(template);
  for (const r of out.results) {
    r.status = 'completed';
    if (Array.isArray(r.flow_ledger)) {
      r.flow_ledger = r.flow_ledger.map(row => ({
        ...row,
        entry: 'add',
        ...(row.flow_class === 'positive'
          ? {
              input: 'add(2, 3)',
              path: ['src/math.mjs:1'],
              expected: '5',
              observed: '5',
              verdict: existingTest ? 'pass' : 'gap',
              test: existingTest ? `${existingTest}: adds two numbers` : null,
              finding: null,
            }
          : {}),
      }));
    }
  }
  return out;
}

test('unmatched checks and unclassified fallbacks never certify behavior', async t => {
  const f = makeRepo(t, { 'src/other.js': 'export const n = 1;' });
  const config = { command: [process.execPath, '--test'], related_tests: 'js', proof: 'behavior' };
  const run = extra => runNamedCheck(f.workspace, 'repo-check', { ...config, ...extra }, {
    home: f.home, copilotHome: f.copilotHome, changedFiles: ['src/other.js'],
  });
  const skipped = await run({});
  assert.equal(skipped.status, 'inconclusive');
  assert.equal(skipped.exitCode, undefined);
  assert.equal(behavioralProof([{ status: 'passed', proof: 'behavior', skippedRelatedTests: true }]), 'unproven');
  assert.equal(behavioralProof([{ status: 'passed', proof: 'behavior', relatedTests: [] }]), 'unproven');
  const fallback_command = [process.execPath, '--check', 'src/other.js'];
  assert.equal((await run({ fallback_command })).status, 'inconclusive');
  const compiled = await run({ fallback_command, fallback_proof: 'type-check' });
  assert.equal(compiled.proof, 'type-check');
  assert.equal(behavioralProof([compiled]), 'type-check-only');
  assert.equal((await run({ fallback_command: [process.execPath, '-e', 'process.exit(2)'], fallback_proof: 'type-check' })).status, 'failed');
  assert.match(validateCommand('check', { ...config, fallback_command, fallback_proof: 'formal' }), /fallback_proof/);
});

test('new regression tests precede inferred companions and stay visible with tracked tests', async t => {
  const f = makeRepo(t, { 'src/math.mjs': 'export const n = 1;', 'tests/math.test.mjs': 'export {};' });
  const changedFiles = ['src/math.mjs', 'tests/regression.test.mjs'];
  fs.writeFileSync(path.join(f.workspace, changedFiles[1]), "throw Error('regression')");
  assert.equal(discoverRelatedTestFiles(f.workspace, changedFiles)[0], changedFiles[1]);
  const check = await runNamedCheck(f.workspace, 'unit', { command: [process.execPath, '--test'], related_tests: 'js', max_related_tests: 1 },
    { home: f.home, copilotHome: f.copilotHome, changedFiles });
  assert.deepEqual(check.relatedTests, [changedFiles[1]]);
  assert.equal(check.status, 'failed');
  changedFiles.push('tests/second.test.mjs');
  fs.writeFileSync(path.join(f.workspace, changedFiles[2]), 'export {};');
  assert.deepEqual(resolveRelatedTestArgs(f.workspace, { mode: 'js', changedFiles, maxFiles: 1 }), changedFiles.slice(1));
});

test('a passing companion cannot mask an edited failing Node test', async t => {
  const f = makeRepo(t, { 'test/flag.test.mjs': 'export {};' });
  fs.writeFileSync(path.join(f.workspace, 'test/flag.test.mjs'), "import assert from 'node:assert/strict'; assert.equal(1 + 1, 2);");
  fs.writeFileSync(path.join(f.workspace, 'test/extra-test.mjs'), "throw Error('extra regression failed');");
  const check = await runNamedCheck(f.workspace, 'unit', {
    command: [process.execPath, '--test'], related_tests: 'js', max_related_tests: 1, proof: 'behavior',
  }, { home: f.home, copilotHome: f.copilotHome });
  assert.equal(check.status, 'failed');
  assert.match(check.stdout + check.stderr, /extra regression failed/);
  assert.deepEqual(check.relatedTests, ['test/extra-test.mjs', 'test/flag.test.mjs']);
  assert.equal(buildRecommendedTestCmd(f.workspace, check.relatedTests), 'node --test test/extra-test.mjs test/flag.test.mjs');
});

test('JS and TS test names survive discovery without selecting unrelated helpers or data', t => {
  const tests = ['src/test-cart.js', 'test.js', 'test/checkout.mjs', 'tests/cart_test.cjs', 'tests/view.spec.tsx'];
  const changedFiles = [...tests, 'src/cart.js', 'tests/helper.js', 'test/cases.json'];
  const f = makeRepo(t, Object.fromEntries(changedFiles.map(file => [file, ''])));
  for (const mode of ['js', true]) {
    const args = resolveRelatedTestArgs(f.workspace, { changedFiles, mode, maxFiles: 1 });
    assert.deepEqual(args.toSorted(), tests);
  }
});

test('surface conditional proof before planning and the actual missing test before finish', t => {
  const f = makeRepo(t, {
    'src/math.mjs': 'export const add = (a,b) => 0;',
    'tests/test_math.py': 'def test_other(): pass',
    '.ae-project/checks.yaml': `version: 1
checks:
  unit:
    command: [node, --test]
    related_tests: js
    fallback_command: [node, --check, src/math.mjs]
    fallback_proof: type-check
  python:
    command: [python, -m, pytest]
    related_tests: py
    fallback_command: [python, -m, pytest, tests]
    fallback_proof: behavior
`,
  });
  const run = (args, input) => {
    const res = f.ae([...args, '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], input);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    return JSON.parse(res.stdout);
  };
  const orient = () => run(['begin', '--query', 'Fix addition']);
  assert.equal(orient().checkReadiness.requiresRelatedTests, undefined);
  run(['trust', 'approve']);
  const ready = orient().checkReadiness;
  assert.deepEqual(ready.requiresRelatedTests, [{ check: 'unit', mode: 'js', whenMissing: 'type-check' }]);
  assert.match(ready.testScope, /regression test/i);
  assert.match(ready.testScope, /scope/i);
  const plan = run(['begin', '--file', '-'], {
    version: 1, format: 'short', goal: 'Add prices', acceptance: ['2+3=5'],
    constraints: ['Keep API'], scope: ['src/math.mjs', 'tests/math.test.mjs'], check: 'unit',
  });
  assert.equal(plan.gate.pass, true);
  assert.deepEqual(plan.testPaths, ['tests/math.test.mjs']);
  assert.match(plan.nextAction, /before.*fix/i);
  assert.match(plan.nextAction, /base.*HEAD/);
  fs.writeFileSync(path.join(f.workspace, 'src/math.mjs'), 'export const add = (a,b) => a+b;');
  const review = run(['review']);
  assert.deepEqual(review.missingTestTargets, ready.requiresRelatedTests);
  assert.deepEqual(review.testPaths, plan.testPaths);
  assert.match(review.nextAction, /regression test/);
  fs.writeFileSync(path.join(f.workspace, 'tests/math.test.mjs'), "import { add } from '../src/math.mjs'; if (add(2,3) !== 5) throw Error('wrong total');");
  const updated = run(['review']);
  assert.equal(updated.missingTestTargets, undefined);
  assert.ok(updated.relatedTests.includes('tests/math.test.mjs'));
  assert.notEqual(updated.id, review.id);
});

test('a reverse dependency recommended by review actually runs during verification', t => {
  const f = makeRepo(t, {
    'src/math.mjs': 'export const add = (a, b) => a + b;',
    'tests/cart.test.mjs': "import { add } from '../src/math.mjs'; if (add(2,3) !== 5) throw Error('wrong total');",
    '.ae-project/checks.yaml': `version: 1\nchecks:\n  unit:\n    command: [${JSON.stringify(process.execPath)}, "--test"]\n    proof: behavior\n    related_tests: js\n`,
  });
  const run = (args, input) => {
    const res = f.ae([...args, '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json'], input);
    assert.ok(res.stdout, res.stderr);
    return JSON.parse(res.stdout);
  };
  run(['trust', 'approve']);
  const { path: plan } = run(['plan-new', '--start', '--compact', '--file', '-'], {
    version: 1, format: 'short', slug: 'cart', goal: 'Add prices', acceptance: ['2+3=5'],
    constraints: ['Keep API'], scope: ['src/math.mjs'], check: 'unit',
  });
  fs.writeFileSync(path.join(f.workspace, 'src/math.mjs'), 'export const add = (a, b) => a - b;');
  const common = ['--plan', plan, '--base', 'HEAD', '--compact'];
  const prep = run(['review', 'prepare', ...common]);
  assert.deepEqual(prep.relatedTests, ['tests/cart.test.mjs']);
  const result = run(['review', 'assemble', ...common, '--verify', '--file', '-'], fillTemplate(prep.assembleTemplate, null));
  assert.equal(result.verify.outcome, 'failed');
  assert.match(result.verify.failedChecks.find(c => c.id === 'unit').outputTail, /wrong total/);
});

test('discoverRelatedTestFiles ranks exact companion tests #1 including main.py and django labels', t => {
  const f = makeRepo(t, {
    'src/dotenv/main.py': 'def load_dotenv():\n    return True\n',
    'tests/test_cli.py': 'def test_cli():\n    assert True\n',
    'tests/test_main.py': 'def test_main():\n    assert True\n',
    'sympy/sets/sets.py': 'class ProductSet:\n    pass\n',
    'sympy/sets/tests/test_fancysets.py': 'def test_fancy():\n    assert True\n',
    'sympy/sets/tests/test_sets.py': 'def test_sets():\n    assert True\n',
    'django/db/migrations/autodetector.py': 'class MigrationAutodetector:\n    pass\n',
    'tests/migrations/test_autodetector.py': 'def test_auto():\n    pass\n',
    'sympy/integrals/rubi/rubi_tests/tests/test_main.py': 'def test_noise():\n    pass\n',
  });

  const dotenvTests = discoverRelatedTestFiles(f.workspace, ['src/dotenv/main.py'], ['tests/test_cli.py']);
  assert.equal(dotenvTests[0], 'tests/test_main.py');
  assert.ok(dotenvTests.every(x => !x.includes('rubi_tests')));

  const sympyTests = discoverRelatedTestFiles(f.workspace, ['sympy/sets/sets.py'], ['sympy/sets/tests/test_fancysets.py']);
  assert.equal(sympyTests[0], 'sympy/sets/tests/test_sets.py');

  const djangoLabels = resolveRelatedTestArgs(f.workspace, {
    mode: 'django',
    changedFiles: ['django/db/migrations/autodetector.py'],
    maxFiles: 2,
  });
  assert.equal(djangoLabels[0], 'migrations.test_autodetector');
});

test('validateCommand accepts valid related_tests options and rejects invalid values', () => {
  assert.equal(validateCommand('c', { command: ['pytest'], related_tests: true, max_related_tests: 2, fallback_command: ['python', '-V'] }), null);
  assert.equal(validateCommand('c', { command: ['pytest'], related_tests: 'py' }), null);
  assert.equal(validateCommand('c', { command: ['python'], related_tests: 'django' }), null);
  assert.equal(validateCommand('c', { command: ['node', '--test'], related_tests: 'js' }), null);

  assert.match(validateCommand('c', { command: ['pytest'], related_tests: 'ruby' }) || '', /related_tests/);
  assert.match(validateCommand('c', { command: ['pytest'], max_related_tests: 0 }) || '', /max_related_tests/);
  assert.match(validateCommand('c', { command: ['pytest'], max_related_tests: 11 }) || '', /max_related_tests/);
  assert.match(validateCommand('c', { command: ['pytest'], fallback_command: [] }) || '', /fallback_command/);
});

test('ae review assemble --verify --complete actively runs related_tests, blocks failing tests with outputTail, and passes fixed code', t => {
  const f = makeRepo(t, {
    'README.md': '# Demo\n',
    'src/math.mjs': 'export function add(a, b) { throw Error("TODO"); }\n',
    'tests/math.test.mjs': 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("adds two numbers", () => assert.equal(add(2, 3), 5));\n',
    '.ae-project/checks.yaml': [
      'version: 1',
      'checks:',
      '  repo-check:',
      `    command: [${JSON.stringify(process.execPath)}, "--test"]`,
      '    related_tests: js',
      '    max_related_tests: 2',
      '    timeout_seconds: 30',
      '    proof: behavior',
      '',
    ].join('\n'),
  });
  const trust = f.ae(['trust', 'approve', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--json']);
  assert.equal(trust.status, 0, trust.stderr || trust.stdout);

  const planRes = f.ae(['plan-new', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--file', '-', '--start', '--compact', '--json'], {
    version: 1,
    format: 'short',
    slug: 'math-check',
    goal: 'Update add',
    acceptance: ['add(2, 3) === 5'],
    constraints: ['Minimal diff'],
    scope: ['src/math.mjs', 'README.md'],
    check: 'repo-check',
  });
  assert.equal(planRes.status, 0, planRes.stderr || planRes.stdout);
  const plan = JSON.parse(planRes.stdout).path;

  // 1. Introduce a bug -> active related_tests MUST fail and include outputTail!
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.mjs'), 'export function add(a, b) { return a - b; }\n');
  let prep = JSON.parse(f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--base', 'HEAD', '--compact', '--json']).stdout);
  let filled = fillTemplate(prep.assembleTemplate, prep.relatedTests[0]);
  const failRes = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'test' },
  });
  assert.equal(failRes.status, 1);
  const failJson = JSON.parse(failRes.stdout);
  assert.equal(failJson.status, 'ok', `expected review status ok, got: ${failRes.stdout}`);
  assert.equal(failJson.verify.outcome, 'failed');
  assert.equal(failJson.compound, undefined);
  assert.match(failJson.verify.failedChecks[0].outputTail || '', /adds two numbers|AssertionError/i);
  assert.match(failJson.nextAction || '', /ae review prepare/);

  // 2. Fix bug -> active related_tests MUST pass and complete plan!
  fs.writeFileSync(path.join(f.workspace, 'src', 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(f.workspace, 'README.md'), '# Demo updated\n');
  prep = JSON.parse(f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--base', 'HEAD', '--compact', '--json']).stdout);
  assert.deepEqual(prep.relatedTests, ['tests/math.test.mjs']);
  filled = fillTemplate(prep.assembleTemplate, prep.relatedTests[0]);
  const okRes = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'fixed' },
  });
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  const okJson = JSON.parse(okRes.stdout);
  assert.equal(okJson.verify.outcome, 'passed');
  assert.equal(okJson.completed.ok, true);
});

for (const [outcome, fallback] of [
  ['inconclusive', []],
  ['type-check-only', ['    fallback_proof: type-check', `    fallback_command: [${JSON.stringify(process.execPath)}, "--check", "index.js"]`]],
  ['passed', ['    fallback_proof: behavior', `    fallback_command: [${JSON.stringify(process.execPath)}, "-e", "require('node:assert').match(require('node:fs').readFileSync('README.md', 'utf8'), /Docs updated/)"]`]],
]) {
  test(`docs-only verification with no related tests returns ${outcome}`, t => {
    const fixture = makeRepo(t, {
      'README.md': '# Docs\n',
      'index.js': 'module.exports = {};',
      '.ae-project/checks.yaml': [
        'version: 1',
        'checks:',
        '  repo-check:',
        `    command: [${JSON.stringify(process.execPath)}, "-e", "process.exit(1)"]`,
        '    related_tests: js',
        ...fallback,
        '    timeout_seconds: 30',
        '    proof: behavior',
        '',
      ].join('\n'),
    });
    assert.equal(fixture.ae(['trust', 'approve', '--workspace', fixture.workspace, '--ae-home', fixture.home, '--copilot-home', fixture.copilotHome, '--json']).status, 0);
    const planPath = JSON.parse(fixture.ae(['plan-new', '--workspace', fixture.workspace, '--ae-home', fixture.home, '--copilot-home', fixture.copilotHome, '--file', '-', '--start', '--compact', '--json'], {
      version: 1, format: 'short', slug: 'docs-only', goal: 'Update README', acceptance: ['README updated'], constraints: ['Docs only'], scope: ['README.md'], check: 'repo-check',
    }).stdout).path;
    fs.writeFileSync(path.join(fixture.workspace, 'README.md'), '# Docs updated\n');
    const prepared = JSON.parse(fixture.ae(['review', 'prepare', '--workspace', fixture.workspace, '--ae-home', fixture.home, '--copilot-home', fixture.copilotHome, '--plan', planPath, '--base', 'HEAD', '--compact', '--json']).stdout);
    const assembled = fixture.ae(['review', 'assemble', '--workspace', fixture.workspace, '--ae-home', fixture.home, '--copilot-home', fixture.copilotHome, '--plan', planPath, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
      ...fillTemplate(prepared.assembleTemplate, null),
      learning_decision: { operation: 'op-d1', decision: 'no-learning', rationale: 'docs' },
    });
    const result = JSON.parse(assembled.stdout);
    assert.equal(result.verify.outcome, outcome, assembled.stdout);
    if (outcome === 'passed') {
      assert.equal(assembled.status, 0);
      assert.equal(result.completed.ok, true);
    } else {
      assert.notEqual(assembled.status, 0);
      assert.equal(result.completed, undefined);
      assert.equal(result.compound, undefined);
      assert.match(result.verify.nextAction, /behavioral/);
      assert.match(result.nextAction, /behavioral/);
      assert.match(result.nextAction, /ae review prepare/);
    }
  });
}
