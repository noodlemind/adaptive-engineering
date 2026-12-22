import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DOCX_HINT, collectWorkspaceIntel } from '../lib/workspace-intel.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function makeRepo(t, files = {}) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-ws-intel-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot-home');
  fs.mkdirSync(workspace, { recursive: true });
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
  return { root, workspace, home, copilotHome, git };
}

test('collectWorkspaceIntel ranks candidateFiles with symbols, related testFiles, and specFiles', t => {
  const f = makeRepo(t, {
    'README.md': '# Project\nRun pytest.\n',
    'pyproject.toml': '[project]\nname = "demo"\n',
    'AGENTS.md': '# AE\n',
    'src/parser.py': 'class MarkupError(Exception):\n    pass\n\ndef parse_markup(text):\n    return []\n',
    'src/other.py': 'def helper():\n    return 1\n',
    'tests/test_parser.py': 'def test_parse_markup():\n    assert True\n',
    'tests/test_other.py': 'def test_helper():\n    assert True\n',
  });
  const intel = collectWorkspaceIntel({ workspace: f.workspace, query: 'Fix parse_markup MarkupError bug' });
  assert.ok(intel.candidateFiles?.length >= 1);
  assert.equal(intel.candidateFiles[0].file, 'src/parser.py');
  assert.ok(intel.candidateFiles[0].symbols.includes('parse_markup'));
  assert.ok(intel.candidateFiles[0].symbols.includes('MarkupError'));
  assert.equal(intel.testFiles[0], 'tests/test_parser.py');
  assert.ok(intel.specFiles.includes('README.md'));
  assert.ok(intel.specFiles.includes('pyproject.toml'));
  assert.equal(intel.specFiles.includes('AGENTS.md'), false);
  assert.equal(intel.documentFiles, undefined);
  assert.equal(intel.docxHint, undefined);
});

test('collectWorkspaceIntel detects documents/, data/, and emits docxHint only when .docx exists', t => {
  const csvRepo = makeRepo(t, {
    'data/events.csv': 'user,event\nu1,buy\n',
    'app/report.py': 'def build_report():\n    return {}\n',
  });
  const csvIntel = collectWorkspaceIntel({ workspace: csvRepo.workspace, query: 'analyze events' });
  assert.deepEqual(csvIntel.documentFiles.map(d => d.path), ['data/events.csv']);
  assert.equal(typeof csvIntel.documentFiles[0].bytes, 'number');
  assert.equal(csvIntel.docxHint, undefined);

  const docxRepo = makeRepo(t, {
    'documents/agreement.docx': 'placeholder-bytes',
    'documents/playbook.txt': 'rules',
  });
  // Add an untracked document too to verify direct directory scan.
  fs.writeFileSync(path.join(docxRepo.workspace, 'documents', 'addendum.pdf'), 'pdf');
  const docxIntel = collectWorkspaceIntel({ workspace: docxRepo.workspace, query: 'review redline' });
  assert.deepEqual(docxIntel.documentFiles.map(d => d.path), [
    'documents/addendum.pdf',
    'documents/agreement.docx',
    'documents/playbook.txt',
  ]);
  assert.equal(docxIntel.docxHint, DOCX_HINT);
});

test('collectWorkspaceIntel skips symlinked files inside documents/ and source tree', t => {
  const f = makeRepo(t, {
    'src/ok.js': 'export function ok() { return true; }\n',
  });
  const outside = path.join(f.root, 'secret.docx');
  fs.writeFileSync(outside, 'secret');
  fs.mkdirSync(path.join(f.workspace, 'documents'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.workspace, 'documents', 'link.docx'));
  const intel = collectWorkspaceIntel({ workspace: f.workspace, query: 'ok' });
  assert.equal(intel.documentFiles, undefined);
});

test('ae orient --compact emits workspaceIntel while non-compact orient remains unchanged', t => {
  const f = makeRepo(t, {
    'README.md': '# Demo\n',
    'src/calc.py': 'def add_numbers(a, b):\n    return a + b\n',
    'tests/test_calc.py': 'def test_add_numbers():\n    assert True\n',
  });
  const env = { ...process.env, HOME: f.root, HARNESS_HOME: f.home };
  const compact = spawnSync(process.execPath, [
    binPath, 'orient', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome,
    '--read', '--context-version', '2', '--deliver', '--compact', '--query', 'fix add_numbers', '--json',
  ], { encoding: 'utf8', env });
  assert.equal(compact.status, 0, compact.stderr);
  const compactJson = JSON.parse(compact.stdout);
  assert.ok(compactJson.workspaceIntel, 'compact orient should include workspaceIntel');
  assert.equal(compactJson.workspaceIntel.candidateFiles[0].file, 'src/calc.py');
  assert.equal(compactJson.workspaceIntel.testFiles[0], 'tests/test_calc.py');

  const full = spawnSync(process.execPath, [
    binPath, 'orient', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome,
    '--read', '--context-version', '2', '--deliver', '--query', 'fix add_numbers', '--json',
  ], { encoding: 'utf8', env });
  assert.equal(full.status, 0, full.stderr);
  const fullJson = JSON.parse(full.stdout);
  assert.equal(fullJson.workspaceIntel, undefined, 'non-compact orient must remain unchanged');
});

test('collectWorkspaceIntel filters noisy benchmark/rubi trees and localizes exact identifier definitions via git grep', t => {
  const f = makeRepo(t, {
    'asv_bench/benchmarks/dataset_io.py': 'class ProductSet:\n    pass\n',
    'sympy/integrals/rubi/rubi_tests/tests/test_1_2.py': 'def test_product_set():\n    assert True\n',
    'sympy/sets/sets.py': 'class ProductSet:\n    def _eval_is_subset(self, other):\n        return None\n',
    'sympy/sets/tests/test_sets.py': 'def test_product_set_subset():\n    assert True\n',
    'sympy/printing/pretty/pretty_symbology.py': 'def split_super_sub(text):\n    return text, [], []\n',
  });
  const intel = collectWorkspaceIntel({ workspace: f.workspace, query: 'Fix ProductSet is_subset returning wrong result' });
  assert.equal(intel.candidateFiles[0].file, 'sympy/sets/sets.py');
  assert.ok(intel.candidateFiles.every(c => !c.file.startsWith('asv_bench/')));
  assert.equal(intel.testFiles[0], 'sympy/sets/tests/test_sets.py');
  assert.ok(intel.testFiles.every(tf => !tf.includes('rubi_tests')));
});
