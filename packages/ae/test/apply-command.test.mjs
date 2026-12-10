/**
 * Multi-file CAS apply + lint-on-edit (AC17–AC18).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runApply, preflightApply } from '../lib/apply-cmd.mjs';
import { runEdit, runWrite, syntaxCheckContent, sha256 } from '../lib/edit-cmd.mjs';
import { hasCommand } from '../lib/registry.mjs';

const tempDir = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

test('apply is a registered mutate command', () => {
  assert.ok(hasCommand('apply'));
});

test('multi-file apply succeeds all-or-nothing', () => {
  const ws = tempDir('apply-ok-');
  fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'beta\n');
  const result = runApply({
    workspace: ws,
    changes: [
      { path: 'a.txt', old: 'alpha', new: 'ALPHA' },
      { path: 'b.txt', old: 'beta', new: 'BETA' },
    ],
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.applied.length, 2);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'ALPHA\n');
  assert.equal(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'BETA\n');
});

test('apply refuses on conflict without writing any file', () => {
  const ws = tempDir('apply-conflict-');
  fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'two\n');
  const result = runApply({
    workspace: ws,
    changes: [
      { path: 'a.txt', old: 'one', new: 'ONE' },
      { path: 'b.txt', old: 'missing', new: 'TWO' },
    ],
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'preflight');
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'one\n', 'no partial apply');
});

test('apply write path requires expect for existing files', () => {
  const ws = tempDir('apply-expect-');
  fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'c.txt'), 'content\n');
  const bad = preflightApply(ws, [{ path: 'c.txt', content: 'new\n' }]);
  assert.equal(bad.ok, false);
  const dig = sha256('content\n');
  const good = runApply({
    workspace: ws,
    changes: [{ path: 'c.txt', content: 'new\n', expect: dig.slice(0, 12) }],
  });
  assert.equal(good.status, 'ok');
});

test('lint-on-edit refuses invalid JSON and skips markdown (AC18)', () => {
  assert.match(syntaxCheckContent('cfg.json', '{not json'), /JSON syntax/);
  assert.equal(syntaxCheckContent('cfg.json', '{"ok":true}'), null);
  assert.equal(syntaxCheckContent('README.md', 'not # balanced {{{'), null);

  const ws = tempDir('lint-edit-');
  fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'pkg.json'), '{"a":1}\n');
  const bad = runEdit({ workspace: ws, path: 'pkg.json', old: '{"a":1}', next: '{bad' });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.reason, 'syntax');
  assert.equal(fs.readFileSync(path.join(ws, 'pkg.json'), 'utf8'), '{"a":1}\n');

  const md = runWrite({ workspace: ws, path: 'note.md', content: 'hello {' });
  assert.equal(md.status, 'ok', 'non-code must not be blocked by lint');
});

test('apply preflight computes literal $&, $$, $ replacement tokens without JS String.replace distortion', () => {
  const ws = tempDir('apply-dollar-');
  const home = tempDir('apply-dollar-home-');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'before VALUE after\n');
  try {
    const pre = preflightApply(ws, [{ path: 'a.txt', old: 'VALUE', new: "$& $$ $' $1" }]);
    assert.equal(pre.ok, true);
    assert.equal(pre.prepared[0].after, "before $& $$ $' $1 after\n");
    assert.equal(pre.prepared[0].sha256After, sha256("before $& $$ $' $1 after\n"));

    const res = runApply({
      workspace: ws,
      home,
      changes: [{ path: 'a.txt', old: 'VALUE', new: "$& $$ $' $1" }],
    });
    assert.equal(res.status, 'ok');
    assert.equal(res.applied[0].sha256After, pre.prepared[0].sha256After);
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), "before $& $$ $' $1 after\n");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('apply preflight rejects normalized duplicate paths, no-change edits, invalid syntax, short expect, and suspicious shrink without partial writes', () => {
  const ws = tempDir('apply-preflight-');
  const home = tempDir('apply-preflight-home-');
  const firstBefore = 'first file original\n';
  const bigBefore = 'A'.repeat(5000);
  fs.writeFileSync(path.join(ws, 'a.txt'), firstBefore);
  fs.writeFileSync(path.join(ws, 'cfg.json'), '{"ok":true}\n');
  fs.writeFileSync(path.join(ws, 'big.txt'), bigBefore);

  try {
    const dup = preflightApply(ws, [
      { path: 'a.txt', old: 'first', new: 'FIRST' },
      { path: './a.txt', old: 'original', new: 'CHANGED' },
    ]);
    assert.equal(dup.ok, false);
    assert.match(dup.reason, /duplicate path/);

    const cases = [
      [
        { path: 'a.txt', old: 'first', new: 'FIRST' },
        { path: 'cfg.json', old: 'true', new: 'true' },
      ],
      [
        { path: 'a.txt', old: 'first', new: 'FIRST' },
        { path: 'cfg.json', old: '{"ok":true}', new: '{broken' },
      ],
      [
        { path: 'a.txt', old: 'first', new: 'FIRST' },
        { path: 'cfg.json', content: '{"ok":false}\n', expect: 'abc' },
      ],
      [
        { path: 'a.txt', old: 'first', new: 'FIRST' },
        { path: 'big.txt', content: 'tiny\n', expect: sha256(bigBefore).slice(0, 12) },
      ],
    ];

    for (const changes of cases) {
      const res = runApply({ workspace: ws, home, changes });
      assert.equal(res.status, 'failed');
      assert.equal(res.reason, 'preflight', `expected preflight failure for ${JSON.stringify(changes)}, got ${res.reason}`);
      assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), firstBefore, 'preflight failure must leave first file untouched');
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
