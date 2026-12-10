/**
 * Retention/prune implementation contracts.
 * (Folded from coderabbit-review-findings.)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { appendGuarded, pruneJournalFile, pruneLockPath, resetRetentionState } from '../lib/retention.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the prune pass builds its drop set once instead of rescanning per entry', () => {
  const source = fs.readFileSync(path.join(packageRoot, 'lib', 'retention.mjs'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/keep\.includes\(/.test(source), false,
    'a linear scan per entry is O(n²), run while holding the prune lock');
});

test('stale dead-PID prune lock is recovered by both appendGuarded and pruneJournalFile without wedging', () => {
  resetRetentionState();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-stale-'));
  const file = path.join(dir, 'events.jsonl');
  const lock = pruneLockPath(file);
  const oldTs = '2020-01-01T00:00:00.000Z';
  const freshTs = new Date().toISOString();
  fs.writeFileSync(file, `${JSON.stringify({ run: 'r-old', ts: oldTs })}\n`);
  fs.writeFileSync(lock, '999999\n');
  const staleTime = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, staleTime, staleTime);

  try {
    appendGuarded(file, `${JSON.stringify({ run: 'r-new', ts: freshTs })}\n`, { retries: 3, waitMs: 5, staleMs: 1000 });
    assert.equal(fs.existsSync(lock), false, 'stale lock must be cleared by appendGuarded');

    fs.writeFileSync(lock, '999999\n');
    fs.utimesSync(lock, staleTime, staleTime);
    const pruned = pruneJournalFile(file, { minBytes: 1, retentionDays: 30, oncePerProcess: false, staleMs: 1000 });
    assert.equal(pruned.skipped, false, 'pruneJournalFile must recover a dead stale lock');
    assert.equal(pruned.removed, 1);
    assert.equal(fs.existsSync(lock), false);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((e) => e.run), ['r-new']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('symlinked prune lock is neither followed nor deleted by pruneJournalFile', () => {
  resetRetentionState();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-sym-'));
  const target = path.join(dir, 'victim.txt');
  const file = path.join(dir, 'events.jsonl');
  const lock = pruneLockPath(file);
  fs.writeFileSync(target, 'preserve me\n');
  fs.writeFileSync(file, `${JSON.stringify({ run: 'r-old', ts: '2020-01-01T00:00:00.000Z' })}\n`);
  fs.symlinkSync(target, lock);

  try {
    const pruned = pruneJournalFile(file, { minBytes: 1, retentionDays: 30, oncePerProcess: false, staleMs: 0 });
    assert.equal(pruned.skipped, true);
    assert.ok(fs.lstatSync(lock).isSymbolicLink(), 'symlink lock must not be unlinked');
    assert.equal(fs.readFileSync(target, 'utf8'), 'preserve me\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneJournalFile reads under lock so a newly appended tail entry prevents splitting an active run', () => {
  resetRetentionState();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-split-'));
  const file = path.join(dir, 'runs.jsonl');
  const oldTs = '2020-01-01T00:00:00.000Z';
  const freshTs = new Date().toISOString();
  fs.writeFileSync(file, `${JSON.stringify({ run: 'r1', ts: oldTs })}\n`);

  const originalOpenSync = fs.openSync;
  let injected = false;
  fs.openSync = (p, ...args) => {
    if (!injected && String(p) === pruneLockPath(file)) {
      injected = true;
      fs.appendFileSync(file, `${JSON.stringify({ run: 'r1', ts: freshTs })}\n`, 'utf8');
    }
    return originalOpenSync.call(fs, p, ...args);
  };

  try {
    const pruned = pruneJournalFile(file, { minBytes: 1, retentionDays: 30, oncePerProcess: false });
    assert.equal(injected, true);
    assert.equal(pruned.removed, 0, 'the fresh event appended before lock acquisition must keep the entire run intact');
    const runs = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(runs.length, 2);
  } finally {
    fs.openSync = originalOpenSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
