import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { discoverRelatedTestFiles, resolveRelatedTestArgs } from '../lib/related-tests.mjs';
import { validateCommand } from '../lib/checks.mjs';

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

test('ae review assemble --verify --complete actively runs related_tests, blocks failing tests with outputTail, passes fixed code, and uses fallback_command on docs', t => {
  const f = makeRepo(t, {
    'README.md': '# Demo\n',
    'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
    'tests/math.test.mjs': 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("adds two numbers", () => assert.equal(add(2, 3), 5));\n',
    '.ae-project/checks.yaml': [
      'version: 1',
      'checks:',
      '  repo-check:',
      `    command: [${JSON.stringify(process.execPath)}, "--test"]`,
      '    related_tests: js',
      '    max_related_tests: 2',
      `    fallback_command: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]`,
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
  filled = fillTemplate(prep.assembleTemplate, prep.relatedTests[0]);
  const okRes = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'fixed' },
  });
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  const okJson = JSON.parse(okRes.stdout);
  assert.equal(okJson.verify.outcome, 'passed');
  assert.equal(okJson.completed.ok, true);

  // 3. Docs-only change triggers fallback_command cleanly.
  const f2 = makeRepo(t, {
    'README.md': '# Docs\n',
    '.ae-project/checks.yaml': [
      'version: 1',
      'checks:',
      '  repo-check:',
      `    command: [${JSON.stringify(process.execPath)}, "-e", "process.exit(1)"]`,
      '    related_tests: js',
      `    fallback_command: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]`,
      '    timeout_seconds: 30',
      '    proof: behavior',
      '',
    ].join('\n'),
  });
  assert.equal(f2.ae(['trust', 'approve', '--workspace', f2.workspace, '--ae-home', f2.home, '--copilot-home', f2.copilotHome, '--json']).status, 0);
  const p2 = JSON.parse(f2.ae(['plan-new', '--workspace', f2.workspace, '--ae-home', f2.home, '--copilot-home', f2.copilotHome, '--file', '-', '--start', '--compact', '--json'], {
    version: 1, format: 'short', slug: 'docs-only', goal: 'Update README', acceptance: ['README updated'], constraints: ['Docs only'], scope: ['README.md'], check: 'repo-check',
  }).stdout).path;
  fs.writeFileSync(path.join(f2.workspace, 'README.md'), '# Docs updated\n');
  const prep2 = JSON.parse(f2.ae(['review', 'prepare', '--workspace', f2.workspace, '--ae-home', f2.home, '--copilot-home', f2.copilotHome, '--plan', p2, '--base', 'HEAD', '--compact', '--json']).stdout);
  const ok2 = f2.ae(['review', 'assemble', '--workspace', f2.workspace, '--ae-home', f2.home, '--copilot-home', f2.copilotHome, '--plan', p2, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...fillTemplate(prep2.assembleTemplate, null),
    learning_decision: { operation: 'op-d1', decision: 'no-learning', rationale: 'docs' },
  });
  assert.equal(ok2.status, 0, ok2.stderr || ok2.stdout);
  assert.equal(JSON.parse(ok2.stdout).verify.outcome, 'passed');
});
