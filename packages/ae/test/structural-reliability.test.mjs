import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { publishSnapshot, readSnapshot } from '../lib/structural/snapshot.mjs';
import { importResolver, buildImportGraph } from '../lib/repo-map/imports.mjs';
import { trackedSourceFiles } from '../lib/repo-map/scan.mjs';
import { buildStructuralIndex, readStructuralIndex } from '../lib/repo-map/structural-index.mjs';
import { lexicalV2 } from '../lib/repo-map/treesitter-extractor.mjs';

function makeGitRepo(t, files) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-struct-rel-')));
  const ws = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const args of [['init', '-q'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@local']]) {
    assert.equal(spawnSync('git', args, { cwd: ws, env }).status, 0);
  }
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  for (const args of [['add', '.'], ['commit', '-qm', 'init']]) {
    assert.equal(spawnSync('git', args, { cwd: ws, env }).status, 0);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { ws, home };
}

test('SQLite WAL snapshot publishes and reads payloads over 10 MB cleanly without DEFAULT_MAX_BYTES failure', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-sqlite-10mb-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'home', 'index', 'repo-1', 'wt-1', 'structural');
  const filler = 'x'.repeat(250);
  const hugeFiles = {};
  for (let i = 0; i < 42_000; i++) {
    hugeFiles[`src/m${i}.mjs`] = { hash: 'a'.repeat(64), filler };
  }
  assert.ok(Buffer.byteLength(JSON.stringify(hugeFiles)) > 10_500_000);
  const pub = publishSnapshot(cacheDir, [
    ['meta.json', { version: 2, sha: 'a'.repeat(40) }],
    ['files.json', hugeFiles],
    ['symbols.json', {}],
    ['graph.json', { modules: [], calls: [], unresolvedImports: [], unresolvedCalls: [] }],
  ]);
  assert.equal(pub.ok, true, pub.failed);
  const read = readSnapshot(cacheDir);
  assert.equal(read.unreadable.length, 0);
  assert.equal(Object.keys(read.files).length, 42_000);
});

test('local tracked tsconfig extends resolves inherited paths and baseUrl while external extends fails safely', (t) => {
  const { ws } = makeGitRepo(t, {
    'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@shared/*': ['packages/shared/src/*'] } } }),
    'packages/app/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json', compilerOptions: { paths: { '@app/*': ['src/*'] } } }),
    'packages/app/src/index.ts': 'import "@shared/util";\nimport "@app/local";\n',
    'packages/app/src/local.ts': 'export const local = 1;\n',
    'packages/shared/src/util.ts': 'export const util = 1;\n',
    'packages/ext/tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig/base.json' }),
    'packages/ext/src/main.ts': 'import "@shared/util";\n',
  });
  const tracked = new Set(['packages/app/src/index.ts', 'packages/app/src/local.ts', 'packages/shared/src/util.ts', 'packages/ext/src/main.ts']);
  const resolve = importResolver(tracked, { workspace: ws });
  assert.deepEqual(resolve('packages/app/src/index.ts', '@shared/util').targets, ['packages/shared/src/util.ts']);
  assert.deepEqual(resolve('packages/app/src/index.ts', '@app/local').targets, ['packages/app/src/local.ts']);
  assert.equal(resolve('packages/ext/src/main.ts', '@shared/util').reason, 'unsupported-configuration');
});

test('Python stdlib, Java stdlib, and package.json deps classify as external, and cross-language suffix collisions isolate cleanly', (t) => {
  const { ws } = makeGitRepo(t, {
    'package.json': JSON.stringify({ dependencies: { yaml: '^2.9.0' }, devDependencies: { '@acme/tooling': '^1.0.0' } }),
    'src/main.ts': 'import yaml from "yaml";\nimport tool from "@acme/tooling/cli";\nimport h from "helper";\nimport missing from "undeclared-pkg";\n',
    'src/helper.ts': 'export const h = 1;\n',
    'py/app.py': 'import os\nimport json\nfrom pathlib import Path\nimport helper\n',
    'py/helper.py': 'def run():\n    pass\n',
    'py/only_py.py': 'import ts_only\n',
    'src/ts_only.ts': 'export const x = 1;\n',
    'java/Main.java': 'import java.util.List;\nimport javax.crypto.Mac;\n',
  });
  const facts = new Map([
    ['src/main.ts', { imports: ['yaml', '@acme/tooling/cli', 'helper', 'undeclared-pkg'], importOccurrences: [], tier: 'lexical' }],
    ['src/helper.ts', { imports: [], importOccurrences: [], tier: 'lexical' }],
    ['py/app.py', { imports: ['os', 'json', 'pathlib', 'helper'], importOccurrences: [], tier: 'lexical' }],
    ['py/helper.py', { imports: [], importOccurrences: [], tier: 'lexical' }],
    ['py/only_py.py', { imports: ['ts_only'], importOccurrences: [], tier: 'lexical' }],
    ['src/ts_only.ts', { imports: [], importOccurrences: [], tier: 'lexical' }],
    ['java/Main.java', { imports: ['java.util.List', 'javax.crypto.Mac'], importOccurrences: [], tier: 'lexical' }],
  ]);
  const tracked = new Set(facts.keys());
  const graph = buildImportGraph(facts, tracked, { workspace: ws });

  // src/main.ts -> helper resolves cleanly ONLY to src/helper.ts (ignoring py/helper.py)
  assert.ok(graph.modules.some((m) => m.from === 'src/main.ts' && m.to === 'src/helper.ts'));
  // py/app.py -> helper resolves cleanly ONLY to py/helper.py (ignoring src/helper.ts)
  assert.ok(graph.modules.some((m) => m.from === 'py/app.py' && m.to === 'py/helper.py'));
  // External imports (yaml, @acme/tooling/cli, os, json, pathlib, java.util.List, javax.crypto.Mac) stay out of unresolvedImports
  assert.deepEqual(
    graph.unresolvedImports.map((u) => [u.from, u.import]).sort(),
    [['py/only_py.py', 'ts_only'], ['src/main.ts', 'undeclared-pkg']]
  );
});

test('gitMetadataEnvironment prevents ambient GIT_DIR/GIT_WORK_TREE from breaking structural indexing', async (t) => {
  const { ws, home } = makeGitRepo(t, { 'a.mjs': 'export const a = 1;\n' });
  const prevGitDir = process.env.GIT_DIR;
  const prevWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = '/nonexistent-git-dir';
  process.env.GIT_WORK_TREE = '/nonexistent-work-tree';
  try {
    const tracked = trackedSourceFiles(ws);
    assert.equal(tracked.unavailable, false);
    assert.deepEqual(tracked.files, ['a.mjs']);
    const built = await buildStructuralIndex({ workspace: ws, home, extractor: { tier: 'lexical', extract: lexicalV2 } });
    assert.equal(built.written, true);
    assert.ok(readStructuralIndex(ws, { home })?.files?.['a.mjs']);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prevWorkTree;
  }
});
