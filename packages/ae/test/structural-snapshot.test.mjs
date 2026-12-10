import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { buildStructuralIndex, readStructuralIndex, structuralIndexDir } from '../lib/repo-map/structural-index.mjs';
import { readStructuralIndex as readShapeIndex } from '../lib/structural/shape.mjs';
import { readSnapshot, publishSnapshot } from '../lib/structural/snapshot.mjs';
import { lexicalV2 } from '../lib/repo-map/treesitter-extractor.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-snapshot-'));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(workspace);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) {
    const r = spawnSync('git', args, { cwd: workspace, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    assert.equal(r.status, 0);
  }
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export function alpha() {}\n');
  for (const args of [['add', '.'], ['commit', '-qm', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: workspace }).status, 0);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { workspace, home, extractor: { tier: 'lexical', extract: lexicalV2 } };
}

test('SQLite WAL store retains at most two generations and syncs current_generation', async (t) => {
  const f = fixture(t);
  const root = structuralIndexDir(f.workspace, f);
  const snapshots = [];
  for (const name of ['alpha', 'bravo', 'delta', 'gamma']) {
    fs.writeFileSync(path.join(f.workspace, 'a.mjs'), `export function ${name}() {}\n`);
    const built = await buildStructuralIndex(f);
    assert.equal(built.written, true);
    snapshots.push(readStructuralIndex(f.workspace, f));
  }
  const db = new DatabaseSync(path.join(root, 'structural.sqlite'));
  try {
    const cur = db.prepare('SELECT generation FROM current_generation WHERE id = 1').get();
    const count = db.prepare('SELECT COUNT(*) AS n FROM generations').get().n;
    assert.equal(cur.generation, snapshots[3].generation);
    assert.equal(new Set(snapshots.map((row) => row.generation)).size, 4);
    assert.deepEqual(readShapeIndex(f.workspace, f).files['a.mjs'].symbols, ['gamma']);
    assert.equal(count, 2);
    assert.ok(readSnapshot(root, { generation: snapshots[2].generation })?.meta);
    assert.match(readSnapshot(root, { generation: snapshots[0].generation })?.unreadable.join(' ') || '', /missing/);
  } finally {
    db.close();
  }
});

test('SQLite WAL allows concurrent reading and writing with consistent snapshots', async (t) => {
  const f = fixture(t);
  await buildStructuralIndex(f);
  const before = readStructuralIndex(f.workspace, f);
  assert.deepEqual(before.files['a.mjs'].symbols, ['alpha']);

  const root = structuralIndexDir(f.workspace, f);
  const readerDb = new DatabaseSync(path.join(root, 'structural.sqlite'));
  try {
    readerDb.exec('BEGIN DEFERRED');
    const priorRow = readerDb.prepare('SELECT meta_json, files_json FROM generations WHERE generation = ?').get(before.generation);
    assert.ok(priorRow?.files_json);

    fs.writeFileSync(path.join(f.workspace, 'a.mjs'), 'export function bravo() {}\n');
    const concurrentWrite = await buildStructuralIndex(f);
    assert.equal(concurrentWrite.written, true, 'WAL writer must not fail on concurrent reader');

    const priorFiles = JSON.parse(priorRow.files_json);
    assert.deepEqual(priorFiles['a.mjs'].symbols, ['alpha']);
    readerDb.exec('COMMIT');
  } finally {
    readerDb.close();
  }

  assert.deepEqual(readStructuralIndex(f.workspace, f).files['a.mjs'].symbols, ['bravo']);
  assert.deepEqual(readShapeIndex(f.workspace, f).files['a.mjs'].symbols, ['bravo']);
});

test('tampered SQLite table bytes fail integrity check on both readers and rebuild repairs cleanly', async (t) => {
  const f = fixture(t);
  await buildStructuralIndex(f);
  const root = structuralIndexDir(f.workspace, f);
  const db = new DatabaseSync(path.join(root, 'structural.sqlite'));
  try {
    db.prepare('UPDATE generations SET files_json = ?').run(JSON.stringify({ 'a.mjs': { symbols: ['fabricated'], imports: [] } }));
  } finally {
    db.close();
  }
  const broken = readStructuralIndex(f.workspace, f);
  assert.match(broken.unreadable.join(' '), /integrity/);
  assert.equal(readShapeIndex(f.workspace, f).present, false);
  assert.equal((await buildStructuralIndex(f)).written, true);
  assert.deepEqual(readStructuralIndex(f.workspace, f).files['a.mjs'].symbols, ['alpha']);
});

test('corrupt structural.sqlite bytes and unsafe symlinked databases are refused', async (t) => {
  const f = fixture(t);
  const root = structuralIndexDir(f.workspace, f);
  await buildStructuralIndex(f);
  const dbPath = path.join(root, 'structural.sqlite');

  fs.writeFileSync(dbPath, 'garbage bytes');
  assert.ok(readSnapshot(root).unreadable.length > 0);
  assert.equal(readStructuralIndex(f.workspace, f), null);
  assert.equal(readShapeIndex(f.workspace, f).present, false);

  assert.equal((await buildStructuralIndex(f)).written, true);
  assert.deepEqual(readStructuralIndex(f.workspace, f).files['a.mjs'].symbols, ['alpha']);

  const target = path.join(root, 'other.sqlite');
  fs.copyFileSync(dbPath, target);
  fs.unlinkSync(dbPath);
  fs.symlinkSync(target, dbPath);
  assert.match(readSnapshot(root).unreadable.join(' '), /unsafe|regular/);
  assert.equal(readShapeIndex(f.workspace, f).present, false);
  const pub = publishSnapshot(root, [['meta.json', { version: 2, sha: 'a'.repeat(40) }], ['files.json', {}], ['symbols.json', {}], ['graph.json', {}]]);
  assert.equal(pub.ok, false);
  assert.match(pub.failed, /unsafe|regular/);
});

test('invalid or traversal generation identifiers are refused safely', async (t) => {
  const f = fixture(t);
  const root = structuralIndexDir(f.workspace, f);
  await buildStructuralIndex(f);
  for (const bad of ['../../outside', 'not-hex', '']) {
    const snap = readSnapshot(root, { generation: bad });
    assert.ok(snap.unreadable.some((msg) => /invalid selected structural generation/.test(msg)));
  }
});

for (const missing of ['files.json', 'symbols.json', 'graph.json']) {
  test(`a legacy JSON snapshot missing ${missing} is incomplete and rebuilds cleanly into SQLite WAL`, async (t) => {
    const f = fixture(t);
    const root = structuralIndexDir(f.workspace, f);
    const prev = process.env.AE_STRUCTURAL_BACKEND;
    process.env.AE_STRUCTURAL_BACKEND = 'json';
    let firstDir;
    try {
      await buildStructuralIndex(f);
      firstDir = readStructuralIndex(f.workspace, f).dir;
    } finally {
      if (prev === undefined) delete process.env.AE_STRUCTURAL_BACKEND;
      else process.env.AE_STRUCTURAL_BACKEND = prev;
    }
    for (const name of ['meta.json', 'files.json', 'symbols.json', 'graph.json']) {
      if (name !== missing) fs.copyFileSync(path.join(firstDir, name), path.join(root, name));
    }
    fs.unlinkSync(path.join(root, 'current.json'));
    const raw = readStructuralIndex(f.workspace, f);
    assert.ok(raw.unreadable.some((error) => error.includes(`${missing} is missing`)));
    assert.equal(readShapeIndex(f.workspace, f).present, false);
    assert.equal((await buildStructuralIndex(f)).written, true);
    assert.equal(fs.existsSync(path.join(root, 'structural.sqlite')), true);
    assert.deepEqual(readStructuralIndex(f.workspace, f).files['a.mjs'].symbols, ['alpha']);
  });
}
