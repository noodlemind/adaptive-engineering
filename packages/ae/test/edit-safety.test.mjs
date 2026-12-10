import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runEdit, runWrite, runUndo } from '../lib/edit-cmd.mjs';
import { DEFAULT_MAX_BYTES } from '../lib/fs-safe.mjs';
import { checkoutRuntimeDir } from '../lib/project-layout.mjs';
import { tempDir } from './helpers/temp.mjs';

test('runWrite and runEdit refuse an existing file larger than DEFAULT_MAX_BYTES without treating it as missing', () => {
  const ws = tempDir('edit-large-ws-');
  const home = tempDir('edit-large-home-');
  const bigFile = path.join(ws, 'big.txt');
  const size = DEFAULT_MAX_BYTES + 1024;
  fs.writeFileSync(bigFile, 'x'.repeat(size), 'utf8');

  try {
    const writeRes = runWrite({ workspace: ws, path: 'big.txt', content: 'tiny\n', home });
    assert.equal(writeRes.status, 'failed');
    assert.equal(writeRes.reason, 'too-large');
    assert.equal(fs.statSync(bigFile).size, size, 'oversized file must remain untouched');

    const editRes = runEdit({ workspace: ws, path: 'big.txt', old: 'x', next: 'y', home });
    assert.equal(editRes.status, 'failed');
    assert.equal(editRes.reason, 'too-large');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runWrite and runEdit refuse a symlink or directory target without overwriting', () => {
  const ws = tempDir('edit-type-ws-');
  const outside = tempDir('edit-type-out-');
  const home = tempDir('edit-type-home-');
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'keep secret\n');
  fs.symlinkSync(secret, path.join(ws, 'link.txt'));
  fs.mkdirSync(path.join(ws, 'subdir'));

  try {
    const linkWrite = runWrite({ workspace: ws, path: 'link.txt', content: 'pwned\n', home });
    assert.equal(linkWrite.status, 'failed');
    assert.ok(['escapes-workspace', 'symlink'].includes(linkWrite.reason), `unexpected reason: ${linkWrite.reason}`);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'keep secret\n');

    const dirWrite = runWrite({ workspace: ws, path: 'subdir', content: 'oops\n', home });
    assert.equal(dirWrite.status, 'failed');
    assert.equal(dirWrite.reason, 'not-a-file');
    assert.equal(fs.statSync(path.join(ws, 'subdir')).isDirectory(), true);

    const dirEdit = runEdit({ workspace: ws, path: 'subdir', old: 'a', next: 'b', home });
    assert.equal(dirEdit.status, 'failed');
    assert.equal(dirEdit.reason, 'not-a-file');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runWrite refuses an unreadable file rather than treating it as nonexistent', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const ws = tempDir('edit-perm-ws-');
  const home = tempDir('edit-perm-home-');
  const secret = path.join(ws, 'locked.txt');
  fs.writeFileSync(secret, 'existing data\n');
  fs.chmodSync(secret, 0o000);

  try {
    const res = runWrite({ workspace: ws, path: 'locked.txt', content: 'overwrite\n', home });
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'unreadable');
  } finally {
    fs.chmodSync(secret, 0o644);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('acquireLock refuses when runtime locks directory is a symlink pointing outside runtimeDir', () => {
  const ws = tempDir('edit-locksym-ws-');
  const home = tempDir('edit-locksym-home-');
  const outside = tempDir('edit-locksym-out-');
  const rt = checkoutRuntimeDir(ws, { home });
  fs.mkdirSync(rt, { recursive: true });
  fs.symlinkSync(outside, path.join(rt, 'locks'), 'dir');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n');

  try {
    const res = runEdit({ workspace: ws, path: 'a.txt', old: 'hello', next: 'world', home });
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'locked');
    assert.deepEqual(fs.readdirSync(outside), [], 'lock file must never be created outside runtimeDir');
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'hello\n');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
