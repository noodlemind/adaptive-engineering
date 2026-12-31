import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { tempDir } from './helpers/temp.mjs';
import { planUpdateLockDir, withPlanUpdateLock } from '../lib/plan-update.mjs';
import { acquireFileLock, releaseFileLock } from '../lib/file-lock.mjs';

const moduleUrl = new URL('../lib/plan-update.mjs', import.meta.url).href;
function fixture(t) {
  const dir = tempDir('plan-lock-owner-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const full = path.join(dir, 'plan.md');
  fs.writeFileSync(full, 'Plan.\n');
  return { full, lock: planUpdateLockDir(full) };
}
function stampOwner(dir, owner) {
  fs.mkdirSync(path.join(dir, `owner-v1-${owner.pid}-${owner.token}`));
}
function readOwner(dir) {
  const entries = fs.readdirSync(dir);
  assert.equal(entries.length, 1);
  const match = /^owner-v1-([1-9][0-9]*)-([a-f0-9-]{36})$/.exec(entries[0]);
  assert.ok(match);
  return { version: 1, pid: Number(match[1]), token: match[2] };
}
function age(lock) {
  const expired = new Date(Date.now() - 31_000);
  fs.utimesSync(lock, expired, expired);
}
function rival(full) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
import { withPlanUpdateLock } from ${JSON.stringify(moduleUrl)};
try { withPlanUpdateLock(${JSON.stringify(full)}, () => console.log('entered')); }
catch (error) { console.error(error.message); process.exitCode = 2; }
`], { encoding: 'utf8', timeout: 10_000 });
}

test('an old plan lock remains held while its actual owner is live', t => {
  const { full, lock } = fixture(t);
  withPlanUpdateLock(full, () => {
    age(lock);
    const blocked = rival(full);
    assert.ifError(blocked.error);
    assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
    assert.doesNotMatch(blocked.stdout, /entered/);
    assert.match(blocked.stderr, /locked by another update/);
    assert.ok(fs.existsSync(lock));
  });
  assert.equal(fs.existsSync(lock), false);
});

test('a terminated owner leaves a stamped lock that a later process recovers', t => {
  const { full, lock } = fixture(t);
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
import { withPlanUpdateLock } from ${JSON.stringify(moduleUrl)};
withPlanUpdateLock(${JSON.stringify(full)}, () => process.exit(71));
`], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(crashed.error);
  assert.equal(crashed.status, 71);
  const previous = readOwner(lock);
  assert.ok(Number.isSafeInteger(previous.pid));
  age(lock);
  withPlanUpdateLock(full, () => {
    const current = readOwner(lock);
    assert.equal(current.pid, process.pid);
    assert.notEqual(current.token, previous.token);
  });
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(`${lock}.recovery`), false);
});

test('unknown owner liveness cannot authorize stale lock takeover', t => {
  const { full, lock } = fixture(t);
  fs.mkdirSync(lock);
  const owner = { version: 1, pid: process.pid, token: randomUUID() };
  stampOwner(lock, owner);
  age(lock);
  const kill = process.kill;
  process.kill = () => { throw Object.assign(new Error('identity inaccessible'), { code: 'EPERM' }); };
  try {
    assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter')), /owner.*unavailable|liveness.*unavailable/);
  } finally { process.kill = kill; }
  assert.deepEqual(readOwner(lock), owner);
});

for (const contents of [null, '{broken', JSON.stringify({ version: 1, pid: -1, token: 'invalid' })]) {
  test(`an old lock with unreadable ownership requires inspection (${contents})`, t => {
    const { full, lock } = fixture(t);
    fs.mkdirSync(lock);
    if (contents !== null) fs.writeFileSync(path.join(lock, 'owner.json'), contents);
    age(lock);
    assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter')), /owner.*unreadable|owner.*unavailable|readable owner/);
    assert.ok(fs.existsSync(lock));
    if (contents !== null) assert.equal(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'), contents);
  });
}

test('release cannot remove a successor lock installed at the same path', t => {
  const { full, lock } = fixture(t);
  const next = { version: 1, token: randomUUID(), pid: process.pid };
  assert.throws(() => withPlanUpdateLock(full, () => {
    fs.renameSync(lock, `${lock}.original`);
    fs.mkdirSync(lock);
    stampOwner(lock, next);
  }), /lock ownership lost/);
  assert.deepEqual(readOwner(lock), next);
});

test('a retained recovery guard blocks new lock callbacks without deleting the guard', t => {
  const { full, lock } = fixture(t);
  fs.mkdirSync(`${lock}.recovery`);
  assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter during recovery')), /lock recovery.*inspect|recovery.*busy/);
  assert.ok(fs.existsSync(`${lock}.recovery`));
  assert.equal(fs.existsSync(lock), false);
});

test('a recovery guard racing lock creation prevents entry after the ownership stamp', t => {
  const { full, lock } = fixture(t);
  const mkdir = fs.mkdirSync;
  let injected = false;
  fs.mkdirSync = (dir, ...args) => {
    const value = mkdir.call(fs, dir, ...args);
    if (dir === lock && !injected) {
      injected = true;
      mkdir.call(fs, `${lock}.recovery`);
    }
    return value;
  };
  try {
    assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter during recovery')), /lock recovery.*inspect|recovery.*busy/);
  } finally { fs.mkdirSync = mkdir; }
  assert.ok(injected);
  assert.ok(fs.existsSync(`${lock}.recovery`));
  assert.equal(fs.existsSync(lock), false);
});

test('a dangling recovery symlink cannot be treated as an absent recovery guard', t => {
  const { full, lock } = fixture(t);
  try { fs.symlinkSync(path.join(path.dirname(full), 'missing'), `${lock}.recovery`, 'dir'); }
  catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('symlink creation is unavailable'); return; } throw error; }
  assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter through an unsafe guard')), /unsafe.*recovery|recovery.*busy/);
  assert.ok(fs.lstatSync(`${lock}.recovery`).isSymbolicLink());
  assert.equal(fs.existsSync(lock), false);
});

test('release cannot delete a successor swapped at the directory-inspection boundary', t => {
  const { full, lock } = fixture(t);
  const successor = { version: 1, token: randomUUID(), pid: process.pid };
  const readdir = fs.readdirSync;
  t.after(() => { fs.readdirSync = readdir; });
  let swapped = false;
  withPlanUpdateLock(full, () => {
    fs.readdirSync = (dir, ...args) => {
      const entries = readdir.call(fs, dir, ...args);
      if (dir === lock && !swapped) {
        swapped = true;
        fs.renameSync(lock, `${lock}.original`);
        fs.mkdirSync(lock);
        stampOwner(lock, successor);
      }
      return entries;
    };
  });
  fs.readdirSync = readdir;
  if (swapped) assert.deepEqual(readOwner(lock), successor);
});

test('a successor swapped at atomic retirement is retained instead of deleted', t => {
  const { full, lock } = fixture(t);
  const successor = { version: 1, token: randomUUID(), pid: process.pid };
  const rename = fs.renameSync;
  let swapped = false, retirement;
  fs.renameSync = (from, to, ...args) => {
    if (from === lock && !swapped) {
      swapped = true;
      rename.call(fs, lock, `${lock}.original`);
      fs.mkdirSync(lock);
      stampOwner(lock, successor);
      retirement = to;
    }
    return rename.call(fs, from, to, ...args);
  };
  try {
    assert.throws(() => withPlanUpdateLock(full, () => {}), /lock ownership lost/);
  } finally { fs.renameSync = rename; }
  assert.ok(swapped);
  assert.deepEqual(readOwner(retirement), successor);
  assert.ok(fs.existsSync(`${lock}.recovery`), 'retain the guard until the mismatched owner is inspected');
});

test('a legacy in-repository plan lock cannot change the observed Git workspace', t => {
  const root = tempDir('legacy-plan-lock-scope-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const full = path.join(root, 'docs', 'plans', 'accepted-plan.md');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, 'Accepted product contract.\n');
  const git = args => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Audit', '-c', 'user.email=audit@example.test', 'commit', '-qm', 'accepted contract']);
  const before = git(['status', '--porcelain', '--untracked-files=all']);
  withPlanUpdateLock(full, () => {
    assert.equal(git(['status', '--porcelain', '--untracked-files=all']), before, 'locking must not create a new proof-relevant product file');
  });
  assert.equal(git(['status', '--porcelain', '--untracked-files=all']), before);
});

for (const problem of ['multiple-stamps', 'nonempty-stamp', 'unsafe-pid', 'symlink-stamp']) {
  test(`an invalid empty-directory owner stamp stays untouched (${problem})`, t => {
    const { full, lock } = fixture(t);
    fs.mkdirSync(lock);
    const owner = { version: 1, pid: process.pid, token: randomUUID() };
    stampOwner(lock, owner);
    const stamp = path.join(lock, fs.readdirSync(lock)[0]);
    if (problem === 'multiple-stamps') stampOwner(lock, { ...owner, token: randomUUID() });
    if (problem === 'nonempty-stamp') fs.writeFileSync(path.join(stamp, 'unrelated.txt'), 'Retain this file.\n');
    if (problem === 'unsafe-pid') fs.renameSync(stamp, path.join(lock, `owner-v1-9007199254740992-${owner.token}`));
    if (problem === 'symlink-stamp') {
      fs.rmdirSync(stamp);
      const outside = path.join(path.dirname(full), 'outside');
      fs.mkdirSync(outside);
      try { fs.symlinkSync(outside, stamp, 'dir'); }
      catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('symlink creation is unavailable'); return; } throw error; }
    }
    age(lock);
    const before = fs.readdirSync(lock);
    assert.throws(() => withPlanUpdateLock(full, () => assert.fail('must not enter')), /owner.*unreadable/);
    assert.deepEqual(fs.readdirSync(lock), before);
    if (problem === 'nonempty-stamp') assert.equal(fs.readFileSync(path.join(stamp, 'unrelated.txt'), 'utf8'), 'Retain this file.\n');
    if (problem === 'symlink-stamp') assert.ok(fs.lstatSync(stamp).isSymbolicLink());
  });
}

for (const depth of [86, 192]) test(`retirement works under a ${depth}-character store path with the Windows temporary-directory limit`, t => {
  const root = tempDir('retirement-path-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const suffix = path.join('.harness', 'learning');
  const padding = 'p'.repeat(Math.max(1, depth - root.length - suffix.length - 2));
  const directory = path.join(root, padding, suffix);
  fs.mkdirSync(directory, { recursive: true });
  const full = path.join(directory, `plan-${'a'.repeat(64)}.json`);
  fs.writeFileSync(full, 'Accepted learning decision.\n');
  const lock = planUpdateLockDir(full), { mkdtempSync, renameSync } = fs;
  const calls = [];
  t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    if (prefix.length + 6 > 248) throw Object.assign(new Error('simulated Windows directory-path limit'), { code: 'ENOENT', path: prefix });
    return mkdtempSync(prefix, ...args);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === lock) calls.push(path.dirname(to));
    return renameSync(from, to);
  });
  assert.equal(withPlanUpdateLock(full, () => 'committed'), 'committed');
  assert.equal(calls.length, 1);
  assert.equal(path.dirname(calls[0]), `${lock}.recovery`, 'retirement remains inside its owned recovery guard');
  assert.ok(path.basename(calls[0]).length < 20, 'the temporary stem must not duplicate the hashed resource basename');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(`${lock}.recovery`), false);
});

test('releaseFileLock retries through transient recovery directory contention and cleans up without leaking the lock', t => {
  const { full, lock } = fixture(t);
  const acquired = acquireFileLock(lock);
  const recovery = `${lock}.recovery`;
  fs.mkdirSync(recovery);

  const mkdir = fs.mkdirSync;
  let attempts = 0;
  fs.mkdirSync = (dir, ...args) => {
    if (dir === recovery && attempts < 2) {
      attempts += 1;
      if (attempts === 2) {
        fs.rmdirSync(recovery);
      }
    }
    return mkdir.call(fs, dir, ...args);
  };

  try {
    releaseFileLock(acquired, { waitMs: 500 });
  } finally {
    fs.mkdirSync = mkdir;
  }
  assert.equal(attempts, 2);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(recovery), false);
  assert.ok(fs.existsSync(full));
});

test('releaseFileLock throws after bounded wait when recovery directory remains held', t => {
  const { lock } = fixture(t);
  const acquired = acquireFileLock(lock);
  const recovery = `${lock}.recovery`;
  fs.mkdirSync(recovery);
  t.after(() => fs.rmSync(recovery, { recursive: true, force: true }));

  assert.throws(
    () => releaseFileLock(acquired, { waitMs: 60 }),
    /lock recovery is busy/,
  );
});
