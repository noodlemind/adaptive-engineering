import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  checkImportBoundaries,
  findImportCycles,
  findOrphansAndUnusedExports,
  loadBoundaryConfig,
  matchesGlob,
  runFactoryAudit,
} from '../lib/structural/factory-audit.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function makeGitRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-factory-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const git = (...args) => {
    const res = spawnSync('git', ['-C', ws, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-q');
  git('config', 'user.email', 'audit@example.test');
  git('config', 'user.name', 'Audit Test');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  git('add', '.');
  git('commit', '-q', '-m', 'seed');
  return { root, ws, home };
}

test('matchesGlob supports single-star, double-star, question, and brace globs', () => {
  assert.equal(matchesGlob('packages/ae/lib/command-names.mjs', 'packages/ae/lib/**'), true);
  assert.equal(matchesGlob('packages/ae/lib/hosts/setup.mjs', 'packages/ae/lib/hosts/*.{mjs,js}'), true);
  assert.equal(matchesGlob('src/a.ts', 'src/?.ts'), true);
  assert.equal(matchesGlob('src/ab.ts', 'src/?.ts'), false);
  assert.equal(matchesGlob('./packages/ae/bin/ae.mjs', '**/bin/**'), true);
});

test('checkImportBoundaries enforces deny, allow exceptions, and allowOnly rules deterministically', () => {
  const modules = [
    { from: 'src/domain/order.mjs', to: 'src/infra/db.mjs', via: '../infra/db.mjs' },
    { from: 'src/domain/order.mjs', to: 'src/domain/money.mjs', via: './money.mjs' },
    { from: 'src/domain/exempt.mjs', to: 'src/infra/logger.mjs', via: '../infra/logger.mjs' },
    { from: 'src/ui/page.mjs', to: 'src/infra/db.mjs', via: '../infra/db.mjs' },
  ];
  const rules = [
    {
      id: 'domain-pure',
      description: 'Domain modules cannot import infra except logger',
      from: ['src/domain/**'],
      deny: ['src/infra/**'],
      allow: ['src/infra/logger.mjs'],
      allowOnly: [],
    },
    {
      id: 'ui-strict',
      description: 'UI only imports domain',
      from: ['src/ui/**'],
      deny: [],
      allow: [],
      allowOnly: ['src/domain/**'],
    },
  ];
  const violations = checkImportBoundaries(modules, rules);
  assert.equal(violations.length, 2);
  assert.deepEqual(violations.map((v) => [v.ruleId, v.from, v.to, v.kind]), [
    ['domain-pure', 'src/domain/order.mjs', 'src/infra/db.mjs', 'deny'],
    ['ui-strict', 'src/ui/page.mjs', 'src/infra/db.mjs', 'allowOnly'],
  ]);
});

test('findImportCycles detects multi-node SCCs and self-loops while ignoring acyclic graphs', () => {
  assert.deepEqual(findImportCycles([
    { from: 'a.mjs', to: 'b.mjs' },
    { from: 'b.mjs', to: 'c.mjs' },
  ]), []);

  const cycles = findImportCycles([
    { from: 'a.mjs', to: 'b.mjs' },
    { from: 'b.mjs', to: 'c.mjs' },
    { from: 'c.mjs', to: 'a.mjs' },
    { from: 'x.mjs', to: 'x.mjs' },
    { from: 'entry.mjs', to: 'a.mjs' },
  ]);
  assert.equal(cycles.length, 2);
  assert.deepEqual(cycles[0].nodes, ['a.mjs', 'b.mjs', 'c.mjs']);
  assert.deepEqual(cycles[1].nodes, ['x.mjs']);
});

test('findOrphansAndUnusedExports skips configured entry points and tags module-graph scope', () => {
  const out = findOrphansAndUnusedExports({
    trackedFiles: ['bin/cli.mjs', 'lib/used.mjs', 'lib/dead.mjs'],
    modules: [{ from: 'bin/cli.mjs', to: 'lib/used.mjs' }],
    symbols: {
      'lib/dead.mjs': [
        { name: 'unusedHelper', kind: 'function', line: 3, exported: true },
        { name: 'privateHelper', kind: 'function', line: 7, exported: false },
      ],
    },
    entryPoints: ['bin/**'],
  });
  assert.deepEqual(out.orphanModules, ['lib/dead.mjs']);
  assert.deepEqual(out.unusedExports, [
    { file: 'lib/dead.mjs', symbol: 'unusedHelper', kind: 'function', line: 3, scope: 'module-graph' },
  ]);
});

test('loadBoundaryConfig refuses workspace escapes and symlinked config files', (t) => {
  const { root, ws } = makeGitRepo(t, { 'src/a.mjs': 'export const a = 1;\n' });
  const outside = path.join(root, 'outside.yaml');
  fs.writeFileSync(outside, 'schema: 1\nrules: []\n');
  assert.throws(() => loadBoundaryConfig(ws, { boundariesPath: '../outside.yaml' }), { code: 'E_USAGE' });
  fs.mkdirSync(path.join(ws, '.ae-project'), { recursive: true });
  fs.symlinkSync(outside, path.join(ws, '.ae-project/boundaries.yaml'));
  assert.throws(() => loadBoundaryConfig(ws, { boundariesPath: '.ae-project/boundaries.yaml' }), { code: 'E_USAGE' });
});

test('ae graph audit enforces boundaries & --fail-on-violations end to end', (t) => {
  const { ws, home } = makeGitRepo(t, {
    '.ae-project/boundaries.yaml': [
      'schema: 1',
      'entryPoints:',
      '  - bin/**',
      'rules:',
      '  - id: leaf-util',
      '    from: lib/leaf.mjs',
      '    deny: [lib/app.mjs]',
      '',
    ].join('\n'),
    'bin/main.mjs': "import { run } from '../lib/app.mjs';\nrun();\n",
    'lib/app.mjs': "import { leaf } from './leaf.mjs';\nexport function run() { return leaf(); }\n",
    'lib/leaf.mjs': "import { run } from './app.mjs';\nexport function leaf() { return 1; }\n",
    'lib/dead.mjs': 'export function neverImported() { return 42; }\n',
  });

  const auditRes = spawnSync(process.execPath, [binPath, 'graph', 'audit', '--workspace', ws, '--ae-home', home, '--json', '--no-events'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, NO_COLOR: '1' },
  });
  assert.equal(auditRes.status, 0, auditRes.stderr);
  const parsed = JSON.parse(auditRes.stdout);
  assert.equal(parsed.operation, 'audit');
  assert.equal(parsed.outcome, 'violations');
  assert.equal(parsed.counts.violations, 1);
  assert.equal(parsed.violations[0].ruleId, 'leaf-util');
  assert.equal(parsed.counts.cycles, 1);
  assert.deepEqual(parsed.orphanModules, ['lib/dead.mjs']);
  assert.equal(parsed.unusedExports[0].symbol, 'neverImported');

  const gated = spawnSync(process.execPath, [binPath, 'graph', 'audit', '--workspace', ws, '--ae-home', home, '--fail-on-violations', '--no-events'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, NO_COLOR: '1' },
  });
  assert.equal(gated.status, 1, 'fail-on-violations must return exit code 1 when boundary or cycle defects exist');

  // Verify runFactoryAudit against cached structural snapshot cleanly.
  const direct = runFactoryAudit({ workspace: ws, home });
  assert.equal(direct.counts.violations, 1);
});

test('ae graph audit passes all declared boundary rules on this repository with zero cycles or orphans', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-self-audit-'));
  try {
    const out = execFileSync(process.execPath, [binPath, 'graph', 'audit', '--workspace', repoRoot, '--ae-home', home, '--json', '--no-events'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.counts.violations, 0, `unexpected boundary violations: ${JSON.stringify(parsed.violations)}`);
    assert.equal(parsed.counts.cycles, 0, `unexpected import cycles: ${JSON.stringify(parsed.cycles.map(c => c.nodes))}`);
    assert.equal(parsed.counts.orphanModules, 0, `unexpected orphan modules: ${JSON.stringify(parsed.orphanModules)}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
