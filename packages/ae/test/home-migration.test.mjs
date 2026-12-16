import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { migrateHome } from '../lib/migrate-home.mjs';

const bin = fileURLToPath(new URL('../bin/ae.mjs', import.meta.url));
const entries = {
  'projects/repo/plans/accepted.md': 'locked plan\n',
  'projects/repo/docs/solutions/lesson.md': 'private lesson\n',
  'knowledge/repo/consolidated.jsonl': '{"lesson":"saved"}\n',
  'index/repo/structural/snapshot.json': '{"version":1}\n',
  'trust-index/0123456789abcdef.yaml': 'version: 2\n',
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-home-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'legacy'), target = path.join(root, 'canonical');
  for (const [rel, bytes] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(source, rel)), { recursive: true });
    fs.writeFileSync(path.join(source, rel), bytes);
  }
  const run = (...args) => spawnSync(process.execPath, [bin, 'migrate', '--from-home', source, '--ae-home', target, '--workspace', root, '--json', '--no-events', ...args], { encoding: 'utf8' });
  return { root, source, target, run };
}

test('home migration dry-run inventories every namespace without writing', t => {
  const f = fixture(t), result = f.run('--dry-run');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.equal(output.files, Object.keys(entries).length);
  assert.equal(fs.existsSync(f.target), false);
});

test('home migration preserves plans, solutions, indexes and trust byte-for-byte with an original backup', t => {
  const f = fixture(t), result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.backup, fs.realpathSync(f.source));
  assert.match(output.next.join('\n'), /index/);
  for (const [rel, bytes] of Object.entries(entries)) {
    assert.equal(fs.readFileSync(path.join(f.source, rel), 'utf8'), bytes);
    assert.equal(fs.readFileSync(path.join(f.target, rel), 'utf8'), bytes);
  }
  const repeated = f.run();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).unchanged, true);
});

test('home migration refuses a populated destination without changing either tree', t => {
  const f = fixture(t);
  fs.mkdirSync(f.target); fs.writeFileSync(path.join(f.target, 'mine'), 'keep');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(f.target, 'mine'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(f.source, 'trust-index/0123456789abcdef.yaml'), 'utf8'), entries['trust-index/0123456789abcdef.yaml']);
});

test('home migration rejects symlinks and overlapping roots', { skip: process.platform === 'win32' ? 'symlink creation needs Windows privilege' : false }, t => {
  const f = fixture(t);
  fs.symlinkSync(path.join(f.root, 'outside'), path.join(f.source, 'link'));
  assert.notEqual(f.run().status, 0);
  assert.equal(fs.existsSync(f.target), false);
  fs.unlinkSync(path.join(f.source, 'link'));
  assert.notEqual(f.run('--ae-home', path.join(f.source, 'nested')).status, 0);
  assert.equal(fs.existsSync(path.join(f.source, 'nested')), false);
});

test('home migration keeps the original and destination unpublished when copying fails', t => {
  const f = fixture(t), copy = fs.copyFileSync;
  fs.copyFileSync = () => { throw Object.assign(new Error('injected disk failure'), { code: 'ENOSPC' }); };
  try { assert.throws(() => migrateHome({ from: f.source, to: f.target }), { code: 'ENOSPC' }); }
  finally { fs.copyFileSync = copy; }
  assert.equal(fs.existsSync(f.target), false);
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('.ae-migrate-')), false);
  assert.equal(fs.readFileSync(path.join(f.source, 'trust-index/0123456789abcdef.yaml'), 'utf8'), entries['trust-index/0123456789abcdef.yaml']);
});

test('home migration refuses active locks and a later divergent source', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.source, '.lock'));
  assert.notEqual(f.run().status, 0);
  assert.equal(fs.existsSync(f.target), false);
  fs.rmdirSync(path.join(f.source, '.lock'));
  assert.equal(f.run().status, 0);
  fs.writeFileSync(path.join(f.source, 'trust-index/0123456789abcdef.yaml'), 'changed source');
  assert.notEqual(f.run().status, 0);
  assert.equal(fs.readFileSync(path.join(f.target, 'trust-index/0123456789abcdef.yaml'), 'utf8'), entries['trust-index/0123456789abcdef.yaml']);
});

for (const relative of ['projects/repo/plans/.accepted.md.lock', 'projects/repo/.snapshot-lock']) {
  test(`home migration refuses the runtime writer lock ${relative}`, t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.source, relative), { recursive: true });
    for (const args of [[], ['--dry-run']]) {
      const result = f.run(...args);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /possible active writer/);
      assert.equal(fs.existsSync(f.target), false);
    }
    assert.equal(fs.readFileSync(path.join(f.source, 'trust-index/0123456789abcdef.yaml'), 'utf8'), entries['trust-index/0123456789abcdef.yaml']);
  });
}

test('home migration succeeds without --no-events when destination does not yet exist', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [bin, '--ae-home', f.target, 'migrate', '--from-home', f.source, '--json'], { cwd: f.root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.sourceKind, 'state-home');
  assert.equal(output.files, Object.keys(entries).length);
  assert.equal(fs.existsSync(path.join(f.target, 'checkouts')), false);
});

test('copilot-home migration copies AE state and knowledge into custom --ae-home while leaving host assets untouched', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-migration-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilotHome = path.join(root, '.copilot');
  const aeHome = path.join(root, 'ae-state');
  const write = (rel, text) => {
    const full = path.join(copilotHome, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  write('.harness-lock.json', '{"lockVersion":2,"version":"1.0.0"}\n');
  write('.ae-bin/bin/ae.mjs', '// packaged runtime\n');
  write('agents/engineer.agent.md', '# engineer\n');
  write('skills/engineer/SKILL.md', '# skill\n');
  write('instructions/harness-global.instructions.md', '# instr\n');
  write('hooks/hooks.json', '{}\n');
  write('bin/ae', '#!/bin/sh\n');
  write('copilot-instructions.md', '# global\n');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'unrelated-target'), path.join(copilotHome, 'unrelated-link'));
  }
  const solutionBody = '---\ntitle: "Migrated SQL fix"\ncategory: database\ntags: [sql, migration]\nsymptom: "slow query"\n---\n\n## Problem\n\nMigrated global solution.\n';
  write('knowledge/solutions/database/sql-fix.md', solutionBody);
  write('knowledge/profile.md', '# profile\n');
  write('projects/demo-repo/plans/plan-1.md', '# plan\n');
  write('projects/demo-repo/docs/solutions/fix/ep.md', '# episode\n');
  write('trust-index/0123456789abcdef.yaml', 'version: 2\n');
  write('user-grants.yaml', 'grants: []\n');
  write('harness/config.yaml', 'version: 1\n');
  write('harness/registered.yaml', 'primitives: {}\n');

  const dry = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.sourceKind, 'copilot-home');
  assert.equal(dryOut.dryRun, true);
  assert.equal(fs.existsSync(aeHome), false);

  const run = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.sourceKind, 'copilot-home');
  assert.equal(out.unchanged, false);
  assert.ok(out.namespaces.includes('knowledge'));
  assert.ok(out.namespaces.includes('projects'));
  assert.ok(out.namespaces.includes('trust-index'));
  assert.ok(out.namespaces.includes('user-grants.yaml'));
  assert.ok(out.namespaces.includes('harness'));
  assert.ok(out.skippedHostEntries.includes('agents'));
  assert.ok(out.skippedHostEntries.includes('.ae-bin'));
  assert.equal(fs.readFileSync(path.join(aeHome, 'knowledge/solutions/database/sql-fix.md'), 'utf8'), solutionBody);
  assert.equal(fs.readFileSync(path.join(aeHome, 'projects/demo-repo/plans/plan-1.md'), 'utf8'), '# plan\n');
  assert.equal(fs.readFileSync(path.join(aeHome, 'harness/config.yaml'), 'utf8'), 'version: 1\n');
  assert.equal(fs.existsSync(path.join(aeHome, 'harness/registered.yaml')), false);
  assert.equal(fs.existsSync(path.join(aeHome, 'agents')), false);
  assert.equal(fs.existsSync(path.join(aeHome, '.ae-bin')), false);
  assert.equal(fs.existsSync(path.join(copilotHome, 'agents/engineer.agent.md')), true);

  const repeat = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(repeat.status, 0, repeat.stdout + repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).unchanged, true);

  // Migrated global solutions in custom --ae-home are indexed and recalled without duplicate-ID failures
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });
  const indexed = spawnSync(process.execPath, [bin, '--ae-home', aeHome, '--copilot-home', copilotHome, '--workspace', repo, 'index', '--json', '--no-events'], { cwd: repo, encoding: 'utf8' });
  assert.equal(indexed.status, 0, indexed.stdout + indexed.stderr);
  const recalled = spawnSync(process.execPath, [bin, '--ae-home', aeHome, '--copilot-home', copilotHome, '--workspace', repo, 'recall', 'Migrated', 'SQL', '--json', '--no-events'], { cwd: repo, encoding: 'utf8' });
  assert.equal(recalled.status, 0, recalled.stdout + recalled.stderr);
  const recallOut = JSON.parse(recalled.stdout);
  assert.ok(recallOut.recall.some((item) => item.docid === 'global-database-sql-fix'), recalled.stdout);
  const got = spawnSync(process.execPath, [bin, '--ae-home', aeHome, '--copilot-home', copilotHome, '--workspace', repo, 'get', '--docid', 'global-database-sql-fix', '--json', '--no-events'], { cwd: repo, encoding: 'utf8' });
  assert.equal(got.status, 0, got.stdout + got.stderr);
  assert.match(got.stdout, /Migrated global solution/);

  if (process.platform !== 'win32') {
    const symlinkedTarget = path.join(root, 'ae-state-symlink-check');
    fs.symlinkSync(path.join(root, 'outside'), path.join(copilotHome, 'knowledge/bad-link'));
    const blocked = spawnSync(process.execPath, [bin, '--ae-home', symlinkedTarget, 'migrate', '--from-home', copilotHome, '--json'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(blocked.status, 0);
    assert.equal(fs.existsSync(symlinkedTarget), false);
    fs.unlinkSync(path.join(copilotHome, 'knowledge/bad-link'));
  }
});

test('knowledge migrate-store recovers stranded repo store from copilotHome into custom --ae-home', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-store-mig-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilotHome = path.join(root, '.copilot');
  const aeHome = path.join(root, 'ae-state');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  });
  assert.equal(git('init', '-q').status, 0);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  assert.equal(git('add', '.').status, 0);
  assert.equal(git('commit', '-qm', 'init').status, 0);
  // Seed a stranded local store inside copilotHome using localRepoId
  const localId = `local-${crypto.createHash('sha256').update(fs.realpathSync.native(repo)).digest('hex').slice(0, 12)}`;
  const strandedLearning = path.join(copilotHome, 'knowledge', localId, 'learnings', 'general', 'test-lesson.md');
  fs.mkdirSync(path.dirname(strandedLearning), { recursive: true });
  fs.writeFileSync(strandedLearning, '---\ntitle: "Stranded"\n---\n\nRecovered from copilotHome.\n');
  assert.equal(git('remote', 'add', 'origin', 'https://github.com/example/copilot-store-mig.git').status, 0);

  const res = spawnSync(process.execPath, [bin, '--ae-home', aeHome, '--copilot-home', copilotHome, '--workspace', repo, 'knowledge', 'migrate-store', '--json', '--no-events'], { cwd: repo, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.pass, true);
  assert.ok(out.copied.some((entry) => entry.to.startsWith(aeHome) && entry.to.endsWith('test-lesson.md')), res.stdout);
});

test('migrate --merge copies missing copilot-home files into a populated --ae-home without overwriting differing files', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-merge-migration-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copilotHome = path.join(root, '.copilot');
  const aeHome = path.join(root, 'ae-state');
  const write = (base, rel, text) => {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  write(copilotHome, '.harness-lock.json', '{"lockVersion":2,"version":"1.0.0"}\n');
  write(copilotHome, 'agents/engineer.agent.md', '# engineer\n');
  write(copilotHome, 'skills/engineer/SKILL.md', '# skill\n');
  write(copilotHome, 'knowledge/solutions/general/missing.md', '# missing in target\n');
  write(copilotHome, 'knowledge/solutions/general/same.md', '# identical\n');
  write(copilotHome, 'knowledge/solutions/general/conflict.md', '# from copilot\n');
  write(copilotHome, 'projects/repo/plans/plan-2.md', '# migrated plan\n');

  write(aeHome, 'knowledge/solutions/general/same.md', '# identical\n');
  write(aeHome, 'knowledge/solutions/general/conflict.md', '# existing custom ae\n');
  write(aeHome, 'trust-index/existing.yaml', 'version: 2\n');

  // --merge without --from-home fails cleanly with E_USAGE (exit 2)
  const missingFrom = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--merge', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(missingFrom.status, 2);
  assert.match(missingFrom.stderr, /--merge requires --from-home/);

  const slash = (p) => p.replaceAll('\\', '/');
  const dry = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--merge', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.merge, true);
  assert.equal(dryOut.dryRun, true);
  assert.deepEqual(dryOut.copied.map(slash).sort(), ['knowledge/solutions/general/missing.md', 'projects/repo/plans/plan-2.md']);
  assert.deepEqual(dryOut.alreadyPresent.map(slash), ['knowledge/solutions/general/same.md']);
  assert.equal(dryOut.conflicts.length, 1);
  assert.equal(slash(dryOut.conflicts[0].path), 'knowledge/solutions/general/conflict.md');
  assert.equal(fs.existsSync(path.join(aeHome, 'knowledge/solutions/general/missing.md')), false);

  const run = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--merge', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 5, run.stdout + run.stderr); // EXIT.syncConflict when differing files exist
  const out = JSON.parse(run.stdout);
  assert.equal(out.merge, true);
  assert.deepEqual(out.copied.map(slash).sort(), ['knowledge/solutions/general/missing.md', 'projects/repo/plans/plan-2.md']);
  assert.deepEqual(out.alreadyPresent.map(slash), ['knowledge/solutions/general/same.md']);
  assert.equal(out.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(aeHome, 'knowledge/solutions/general/missing.md'), 'utf8'), '# missing in target\n');
  assert.equal(fs.readFileSync(path.join(aeHome, 'projects/repo/plans/plan-2.md'), 'utf8'), '# migrated plan\n');
  assert.equal(fs.readFileSync(path.join(aeHome, 'knowledge/solutions/general/conflict.md'), 'utf8'), '# existing custom ae\n');
  assert.equal(fs.readFileSync(path.join(aeHome, 'trust-index/existing.yaml'), 'utf8'), 'version: 2\n');
  assert.equal(fs.existsSync(path.join(aeHome, 'agents')), false);

  // Removing the conflicting file and re-running reports unchanged with exit 0
  fs.writeFileSync(path.join(aeHome, 'knowledge/solutions/general/conflict.md'), '# from copilot\n');
  const clean = spawnSync(process.execPath, [bin, '--ae-home', aeHome, 'migrate', '--from-home', copilotHome, '--merge', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(JSON.parse(clean.stdout).unchanged, true);
});

test('home migration shell-quotes paths with spaces in next-step hints and reports missing parent cleanly', t => {
  const f = fixture(t);
  const spacedParent = path.join(f.root, 'Enterprise - Onedrive');
  fs.mkdirSync(spacedParent, { recursive: true });
  const spacedTarget = path.join(spacedParent, 'adaptive-engineering-home');

  const res = f.run('--ae-home', spacedTarget);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const output = JSON.parse(res.stdout);
  const expectedQuote = process.platform === 'win32' ? `"${output.target}"` : `'${output.target}'`;
  assert.match(output.next[0], new RegExp(`AE_HOME=${expectedQuote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(output.next[1], new RegExp(`ae --ae-home ${expectedQuote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} upgrade`));

  const missingParentTarget = path.join(spacedParent, 'missing-parent', 'adaptive-engineering-home');
  const missingRes = f.run('--ae-home', missingParentTarget);
  assert.notEqual(missingRes.status, 0);
  const err = JSON.parse(missingRes.stderr);
  assert.equal(err.error.code, 'E_MIGRATE_HOME');
  assert.match(err.error.message, /destination parent directory does not exist/);
});
