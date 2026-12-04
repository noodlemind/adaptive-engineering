import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import YAML from 'yaml';
import { approveProject, revokeProject, trustStatus, trustStorePath, formatTrustRecovery, policyDigest, LEGACY_PINNED_FILES } from '../lib/trust.mjs';
import { addIsolatedWorktree } from '../lib/worktree.mjs';
import { projectStoreDir } from '../lib/project-layout.mjs';
import { configureCheckConfiguration } from '../lib/check-configuration.mjs';
import { harnessGlobalHome } from '../lib/paths.mjs';
import { snapshotRel } from '../corpus/hooks/lib/policy-snapshot.mjs';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/ae.mjs');
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-trust-recovery-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product space'), home = path.join(root, 'authority home'), copilotHome = path.join(root, 'copilot home');
  for (const dir of [workspace, home, copilotHome]) fs.mkdirSync(dir);
  return { root, workspace, home, copilotHome };
}
function write(workspace, name, text) {
  const full = path.join(workspace, '.github/harness', name);
  fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text);
}
function git(workspace, args) {
  const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
function linkedFixture(t) {
  const s = fixture(t);
  write(s.workspace, 'policy.yaml', 'enforcement: enforce\n');
  git(s.workspace, ['init', '-q']);
  git(s.workspace, ['config', '--local', 'core.autocrlf', 'false']);
  git(s.workspace, ['add', '.']);
  git(s.workspace, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'baseline']);
  const approved = approveProject(s);
  const linked = addIsolatedWorktree({ workspace: s.workspace, slug: 'recovery', from: 'HEAD' });
  t.after(() => fs.rmSync(linked.path, { recursive: true, force: true }));
  assert.equal(policyDigest(linked.path, undefined, { home: s.home }), approved.digest, 'linked fixture preserves the exact approved policy bytes');
  return { s, child: { ...s, workspace: linked.path } };
}
function run(args, s, cwd = s.root, env = process.env) {
  return spawnSync(process.execPath, [bin, ...args, '--workspace', s.workspace, '--harness-home', s.home, '--copilot-home', s.copilotHome, '--no-events'], { cwd, env, encoding: 'utf8' });
}

function restorePolicyAfterFirstRead(t, file, approvedBytes) {
  const expected = fs.statSync(file), closeSync = fs.closeSync;
  let restored = false;
  t.mock.method(fs, 'closeSync', fd => {
    const stat = fs.fstatSync(fd);
    closeSync(fd);
    if (!restored && stat.dev === expected.dev && stat.ino === expected.ino) {
      restored = true;
      fs.writeFileSync(file, approvedBytes);
    }
  });
  return () => restored;
}

test('inherited approval uses the same primary policy snapshot as the child comparison', async t => {
  for (const legacy of [false, true]) await t.test(legacy ? 'pre-routing approval' : 'current approval', sub => {
    const { s, child } = linkedFixture(sub), approvedBytes = 'enforcement: enforce\n';
    if (legacy) {
      const file = trustStorePath(s), store = YAML.parse(fs.readFileSync(file, 'utf8'));
      store.projects[s.workspace].digest = policyDigest(s.workspace, LEGACY_PINNED_FILES);
      fs.writeFileSync(file, YAML.stringify(store));
    }
    for (const target of [s, child]) write(target.workspace, 'policy.yaml', 'enforcement: observe\n');
    const unapprovedDigest = policyDigest(child.workspace);
    const restored = restorePolicyAfterFirstRead(sub, path.join(s.workspace, '.github/harness/policy.yaml'), approvedBytes);

    const result = trustStatus(child);
    assert.equal(restored(), true);
    assert.equal(result.primary.digest, unapprovedDigest);
    assert.equal(result.primary.state, 'stale');
    assert.equal(result.trusted, false);
    assert.equal(result.inherited, false);
    assert.equal(fs.readFileSync(path.join(s.workspace, '.github/harness/policy.yaml'), 'utf8'), approvedBytes);

    write(child.workspace, 'policy.yaml', approvedBytes);
    assert.equal(trustStatus(child).inherited, true, 'the approved snapshot still permits normal inheritance');
  });
});

test('direct approval is checked against the digest returned by the same observation', t => {
  const s = fixture(t), approvedBytes = 'enforcement: enforce\n';
  write(s.workspace, 'policy.yaml', approvedBytes); approveProject(s);
  write(s.workspace, 'policy.yaml', 'enforcement: observe\n');
  const unapprovedDigest = policyDigest(s.workspace);
  const restored = restorePolicyAfterFirstRead(t, path.join(s.workspace, '.github/harness/policy.yaml'), approvedBytes);

  const result = trustStatus(s);
  assert.equal(restored(), true);
  assert.equal(result.digest, unapprovedDigest);
  assert.equal(result.state, 'stale');
  assert.equal(result.trusted, false);
  assert.equal(trustStatus(s).trusted, true, 'a later observation sees the restored approved snapshot');
});

test('a stale child approval can inherit an exactly matching current primary approval', t => {
  const { s, child } = linkedFixture(t);
  approveProject(child);
  for (const target of [s, child]) write(target.workspace, 'policy.yaml', 'enforcement: observe\n');
  approveProject(s);
  const before = fs.readFileSync(trustStorePath(s));
  const result = trustStatus(child);
  assert.equal(result.trusted, true);
  assert.equal(result.inherited, true);
  assert.equal(result.cause, 'inherited');
  assert.equal(result.primary.state, 'trusted');
  assert.deepEqual(result.primary.differs, []);
  assert.equal(result.recovery, null);
  assert.deepEqual(fs.readFileSync(trustStorePath(s)), before, 'reading inherited trust never replaces the stale direct decision');
});

test('primary mismatch reports current files and requires engineer alignment', t => {
  const { s, child } = linkedFixture(t);
  approveProject(child);
  write(s.workspace, 'policy.yaml', 'enforcement: observe\n'); approveProject(s);
  write(child.workspace, 'policy.yaml', 'enforcement: warn\n');
  const result = trustStatus(child);
  assert.equal(result.trusted, false);
  assert.equal(result.cause, 'policy-mismatch');
  assert.equal(result.primary.state, 'trusted');
  assert.deepEqual(result.primary.differs, ['policy.yaml']);
  assert.equal(result.recovery.owner, 'engineer');
  assert.equal(result.recovery.kind, 'align-policy');
  assert.equal(result.recovery.command, null);
});

test('a stale primary cannot authorize a child that still matches its old approval', t => {
  const { s, child } = linkedFixture(t);
  write(s.workspace, 'policy.yaml', 'enforcement: observe\n');
  const result = trustStatus(child);
  assert.equal(result.trusted, false);
  assert.equal(result.cause, 'primary-not-current');
  assert.equal(result.primary.state, 'stale');
  assert.equal(result.recovery.owner, 'engineer');
  assert.equal(result.recovery.command, null);
});

test('direct revocation and conflicting decisions still block primary fallback', async t => {
  for (const conflict of [false, true]) await t.test(conflict ? 'conflict' : 'revocation', sub => {
    const { s, child } = linkedFixture(sub);
    revokeProject(child);
    if (conflict) {
      const file = trustStorePath(s), store = YAML.parse(fs.readFileSync(file, 'utf8'));
      store.projects[`${child.workspace}/.`] = { status: 'trusted', digest: trustStatus(s).digest };
      fs.writeFileSync(file, YAML.stringify(store));
    }
    const result = trustStatus(child);
    assert.equal(result.trusted, false); assert.equal(result.inherited, false);
    assert.equal(result.cause, conflict ? 'own-conflict' : 'own-revoked');
  });
});

test('a current independent child approval survives primary revocation', t => {
  const { s, child } = linkedFixture(t);
  approveProject(child); revokeProject(s);
  const result = trustStatus(child);
  assert.equal(result.trusted, true); assert.equal(result.inherited, false);
  assert.equal(result.cause, 'approved'); assert.equal(result.recovery, null);
});

test('unreadable stores and competing authority require inspection without an approval command', async t => {
  for (const kind of ['store', 'authority']) await t.test(kind, sub => {
    const s = fixture(sub);
    write(s.workspace, 'policy.yaml', 'enforcement: enforce\n'); approveProject(s);
    if (kind === 'store') fs.writeFileSync(trustStorePath(s), 'projects: [broken');
    else {
      const local = path.join(projectStoreDir(s.workspace, { home: s.home }), 'authority');
      fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'config.yaml'), 'version: 1\n');
    }
    const result = trustStatus(s);
    assert.equal(result.trusted, false);
    assert.equal(result.cause, kind === 'store' ? 'store-unreadable' : 'authority-unavailable');
    assert.equal(result.recovery.owner, 'engineer'); assert.equal(result.recovery.command, null);
    if (kind === 'authority') assert.match(result.authority.error, /Both local and shared/);
    const human = run(['trust', 'status'], s);
    assert.equal(human.status, 0, human.stderr);
    assert.doesNotMatch(human.stdout, /ae trust approve/);
    assert.match(human.stdout, kind === 'store' ? /store.*read|inspect/i : /Both local and shared/);
  });
});

test('bound trust recheck observes approval in the selected workspace and homes from another cwd', t => {
  const s = fixture(t), other = path.join(s.root, 'other'); fs.mkdirSync(other);
  const result = trustStatus(s);
  assert.deepEqual(result.binding, { workspace: s.workspace, home: s.home, copilotHome: s.copilotHome, store: path.join(s.home, 'trust.yaml') });
  assert.equal(result.recovery.owner, 'person');
  const command = result.recovery.command;
  assert.deepEqual(command, [fs.realpathSync(process.execPath), bin, 'trust', 'approve', '--workspace', s.workspace, '--ae-home', s.home, '--copilot-home', s.copilotHome, '--json']);
  const statusCommand = result.statusCommand;
  assert.deepEqual(statusCommand, [fs.realpathSync(process.execPath), bin, 'trust', 'status', '--workspace', s.workspace, '--ae-home', s.home, '--copilot-home', s.copilotHome, '--dry-run', '--no-events', '--json']);
  const recheck = () => {
    const status = spawnSync(statusCommand[0], statusCommand.slice(1), { cwd: other, encoding: 'utf8' });
    assert.equal(status.status, 0, status.stderr);
    return JSON.parse(status.stdout);
  };
  assert.equal(recheck().cause, 'never-approved');
  const approved = spawnSync(command[0], [...command.slice(1), '--no-events'], { cwd: other, encoding: 'utf8' });
  assert.equal(approved.status, 0, approved.stderr);
  const current = recheck();
  assert.equal(current.trusted, true);
  assert.deepEqual(current.binding, result.binding);
  assert.equal(current.approvedDigest, current.digest);
  assert.equal(trustStatus({ ...s, workspace: other }).trusted, false);
});

test('a legacy split store and authority binding requires reconciliation', t => {
  const s = fixture(t), env = { ...process.env }; delete env.AE_HOME; delete env.HARNESS_HOME;
  const result = spawnSync(process.execPath, [bin, 'trust', 'status', '--json', '--workspace', s.workspace, '--copilot-home', s.copilotHome, '--no-events'], { cwd: s.root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  const before = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME };
  delete process.env.AE_HOME; delete process.env.HARNESS_HOME;
  let selectedHome;
  try { selectedHome = harnessGlobalHome(); } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal(status.binding.home, selectedHome);
  assert.equal(status.binding.store, path.join(s.copilotHome, 'trust.yaml'));
  assert.equal(status.statusCommand, null);
  assert.equal(status.recovery.owner, 'engineer');
  assert.equal(status.recovery.kind, 'select-binding'); assert.equal(status.recovery.command, null);
});

test('named check denial retains the bound recovery and never executes the check', t => {
  const s = fixture(t), marker = path.join(s.root, 'executed');
  write(s.workspace, 'checks.yaml', YAML.stringify({ version: 1, checks: { test: { command: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`] } } }));
  const result = run(['checks', 'run', 'test'], s);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(fs.existsSync(marker), false);
  assert.ok(result.stderr.includes(s.workspace), result.stderr);
  assert.ok(result.stderr.includes(s.home), result.stderr);
  assert.ok(result.stderr.includes(s.copilotHome), result.stderr);
});

test('invalid trust-store versions and project records require inspection', async t => {
  for (const invalid of [{ version: 2, record: { status: 'revoked' } }, { version: 1, record: null }, { version: 1, record: { status: 'trusted', digest: 42 } }]) {
    await t.test(JSON.stringify(invalid), sub => {
      const s = fixture(sub);
      fs.writeFileSync(trustStorePath(s), YAML.stringify({ version: invalid.version, projects: { [s.workspace]: invalid.record } }));
      const result = trustStatus(s);
      assert.equal(result.trusted, false);
      assert.equal(result.cause, 'store-unreadable');
      assert.equal(result.recovery.owner, 'engineer'); assert.equal(result.recovery.command, null);
      assert.throws(() => approveProject(s), /unreadable trust store/);
    });
  }
});

test('uncommitted primary policy missing from a child requires engineer alignment', t => {
  const s = fixture(t);
  git(s.workspace, ['init', '-q']);
  git(s.workspace, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'baseline']);
  write(s.workspace, 'policy.yaml', 'enforcement: enforce\n'); approveProject(s);
  const linked = addIsolatedWorktree({ workspace: s.workspace, slug: 'missing-policy', from: 'HEAD' });
  t.after(() => fs.rmSync(linked.path, { recursive: true, force: true }));
  const result = trustStatus({ ...s, workspace: linked.path });
  assert.equal(result.trusted, false); assert.equal(result.cause, 'authority-unavailable');
  assert.equal(result.authority.mode, 'unavailable'); assert.equal(result.primary, null);
  assert.equal(result.recovery.kind, 'inspect-authority');
  assert.ok(result.recovery.message.includes(path.join(s.workspace, '.github', 'harness')));
  assert.equal(result.recovery.afterInspection, undefined);
  assert.doesNotMatch(formatTrustRecovery(result.recovery), /trust.*approve/);
  assert.equal(result.recovery.owner, 'engineer'); assert.equal(result.recovery.command, null);
  assert.equal(trustStatus(s).trusted, true);
  assert.equal(fs.existsSync(path.join(linked.path, '.github/harness/policy.yaml')), false);
});

test('read-only diagnosis reads legacy approvals without migrating the store', t => {
  const s = fixture(t);
  approveProject(s);
  const file = trustStorePath(s), legacy = path.join(s.copilotHome, 'harness', 'trust.yaml');
  fs.mkdirSync(path.dirname(legacy), { recursive: true }); fs.renameSync(file, legacy);
  const before = fs.readFileSync(legacy);
  const diagnosis = trustStatus({ ...s, readOnly: true });
  assert.equal(diagnosis.trusted, true);
  const [executable, ...argv] = diagnosis.statusCommand;
  const result = spawnSync(executable, argv, { cwd: s.root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).trusted, true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(legacy), before);
});

test('trust dry runs never approve, revoke, or migrate approvals', t => {
  const { s } = linkedFixture(t);
  const file = trustStorePath(s), legacy = path.join(s.copilotHome, 'harness', 'trust.yaml');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.renameSync(file, legacy);
  const before = fs.readFileSync(legacy);

  for (const args of [['approve', '--linked-worktrees'], ['revoke']]) {
    const result = run(['trust', ...args, '--dry-run', '--json'], s);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--dry-run/);
    assert.equal(fs.existsSync(file), false);
  }
  const status = run(['trust', 'status', '--dry-run', '--json'], s);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(legacy), before);
});

test('local worktree authority and approvals stay bound to the selected home', t => {
  const s = fixture(t);
  git(s.workspace, ['init', '-q']);
  git(s.workspace, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'baseline']);
  const local = path.join(projectStoreDir(s.workspace, { home: s.home }), 'authority');
  fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'policy.yaml'), 'enforcement: enforce\n');
  approveProject(s);
  const linked = addIsolatedWorktree({ workspace: s.workspace, slug: 'local-authority', from: 'HEAD' });
  t.after(() => fs.rmSync(linked.path, { recursive: true, force: true }));
  const child = { ...s, workspace: linked.path };
  assert.equal(trustStatus(child).inherited, true);
  const other = path.join(s.root, 'other home'); fs.mkdirSync(other);
  const result = trustStatus({ ...child, home: other });
  assert.equal(result.trusted, false); assert.equal(result.cause, 'primary-not-current');
  assert.equal(result.binding.home, other); assert.equal(result.store, path.join(other, 'trust.yaml'));
  assert.equal(result.recovery.command, null);
});

test('one explicit primary approval covers existing and new Git-linked worktrees with identical policy', t => {
  const { s } = linkedFixture(t);
  const marker = path.join(s.root, 'linked-check-ran');
  write(s.workspace, 'checks.yaml', YAML.stringify({ version: 1, checks: {
    behavior: { command: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.cwd())`] },
  } }));
  git(s.workspace, ['add', '.github/harness/checks.yaml']);
  git(s.workspace, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'checks']);
  approveProject(s);
  const child = { ...s, workspace: path.join(s.root, 'editor worktree') };
  const future = { ...s, workspace: path.join(s.root, 'future worktree') };
  git(s.workspace, ['worktree', 'add', '--detach', child.workspace, 'HEAD']);
  assert.equal(trustStatus(child).trusted, false, 'ordinary primary approval retains its prior scope');
  const orient = () => {
    const result = run(['orient', '--read', '--context-version', '2', '--dry-run', '--json'], child);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).slice.trust;
  };
  assert.equal(orient().trusted, false);

  const rejected = run(['trust', 'approve', '--linked-worktrees', '--json'], child);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /primary checkout/);
  const approval = run(['trust', 'approve', '--linked-worktrees', '--json'], s);
  assert.equal(approval.status, 0, approval.stderr);
  assert.equal(JSON.parse(approval.stdout).linkedWorktrees, true);
  const before = fs.readFileSync(trustStorePath(s));

  git(s.workspace, ['worktree', 'add', '--detach', future.workspace, 'HEAD']);
  const observed = run(['trust', 'status', '--json'], child);
  assert.equal(observed.status, 0, observed.stderr);
  const status = JSON.parse(observed.stdout);
  assert.equal(status.inherited, true);
  assert.equal(status.inheritedFrom, s.workspace);
  assert.equal(status.recovery, null);
  assert.equal(orient().inherited, true, 'orientation reads the approval granted by the person in a separate process');
  assert.equal(trustStatus(future).inherited, true);
  const check = run(['checks', 'run', 'behavior'], child);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), child.workspace);
  assert.deepEqual(fs.readFileSync(trustStorePath(s)), before, 'inheriting cannot add a direct approval');

  write(future.workspace, 'policy.yaml', 'enforcement: observe\n');
  assert.equal(trustStatus(future).cause, 'policy-mismatch');
  write(future.workspace, 'policy.yaml', 'enforcement: enforce\n');
  assert.equal(trustStatus(future).trusted, true);
  revokeProject(child);
  assert.equal(trustStatus(child).cause, 'own-revoked');
  assert.equal(trustStatus(future).trusted, true);
  approveProject(s);
  assert.equal(trustStatus(future).trusted, true, 'a plain policy reapproval preserves an existing explicit scope');
  revokeProject(s);
  assert.equal(trustStatus(future).trusted, false);
  approveProject(s);
  assert.equal(trustStatus(future).trusted, false, 'revocation clears the explicit scope');
});

test('worktree approval scope requires a registered Git backlink and physical repository identity', t => {
  const { s } = linkedFixture(t);
  const approval = run(['trust', 'approve', '--linked-worktrees', '--json'], s);
  assert.equal(approval.status, 0, approval.stderr);
  const child = { ...s, workspace: path.join(s.root, 'registered worktree') };
  git(s.workspace, ['worktree', 'add', '--detach', child.workspace, 'HEAD']);
  assert.equal(trustStatus(child).inherited, true);
  const registry = path.join(s.workspace, '.git', 'ae-worktrees');
  fs.unlinkSync(registry);
  fs.mkdirSync(registry);
  assert.equal(trustStatus(child).inherited, true, 'explicit Git worktree scope does not depend on AE bookkeeping');

  const clone = { ...s, workspace: path.join(s.root, 'clone') };
  git(s.root, ['clone', '--quiet', s.workspace, clone.workspace]);
  assert.equal(trustStatus(clone).trusted, false);
  const copiedPointer = { ...s, workspace: path.join(s.root, 'copied Git pointer') };
  fs.mkdirSync(copiedPointer.workspace);
  write(copiedPointer.workspace, 'policy.yaml', 'enforcement: enforce\n');
  fs.copyFileSync(path.join(child.workspace, '.git'), path.join(copiedPointer.workspace, '.git'));
  assert.equal(trustStatus(copiedPointer).trusted, false);

  fs.renameSync(s.workspace, path.join(s.root, 'retired primary'));
  fs.renameSync(clone.workspace, s.workspace);
  const replacementChild = { ...s, workspace: path.join(s.root, 'replacement worktree') };
  git(s.workspace, ['worktree', 'add', '--detach', replacementChild.workspace, 'HEAD']);
  assert.equal(trustStatus(s).linkedWorktrees, false);
  assert.equal(trustStatus(replacementChild).trusted, false, 'a replacement clone at the same primary path cannot use the original worktree grant');
});

test('a hydrated worktree hook observes primary policy changes even after caching an inherited decision', t => {
  const { s } = linkedFixture(t);
  const approved = 'version: 1\nenforcement: warn\n';
  write(s.workspace, 'policy.yaml', approved);
  fs.writeFileSync(path.join(s.workspace, 'product.mjs'), 'export default 1;\n');
  git(s.workspace, ['add', '.github/harness/policy.yaml', 'product.mjs']);
  git(s.workspace, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'hook policy']);
  assert.equal(run(['trust', 'approve', '--linked-worktrees', '--json'], s).status, 0);
  const child = { ...s, workspace: path.join(s.root, 'hook worktree') };
  git(s.workspace, ['worktree', 'add', '--detach', child.workspace, 'HEAD']);
  const env = { ...process.env, AE_HOME: s.home, HARNESS_HOME: s.home, COPILOT_HOME: s.copilotHome, HARNESS_BIN: bin };
  delete env.HARNESS_ENFORCEMENT;
  const warm = run(['status', '--effective-policy', '--json'], child, child.workspace, env);
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(JSON.parse(warm.stdout).policy.enforcement, 'warn');
  const staleSnapshot = path.join(s.home, snapshotRel(child.workspace));
  fs.mkdirSync(path.dirname(staleSnapshot), { recursive: true });
  fs.writeFileSync(staleSnapshot, warm.stdout);
  const installedHooks = path.join(s.copilotHome, 'hooks');
  fs.cpSync(new URL('../corpus/hooks/', import.meta.url), installedHooks, { recursive: true });
  const hook = () => {
    const script = path.join(installedHooks, 'require-plan-gate.mjs');
    const input = JSON.stringify({ workspace: child.workspace, session_id: 'trust-recovery', tool_name: 'replace_string_in_file', tool_input: { filePath: 'product.mjs' } });
    const result = spawnSync(process.execPath, [script], { cwd: child.workspace, env, input, encoding: 'utf8' });
    return JSON.parse(result.stdout);
  };
  assert.equal(hook().continue, true);
  write(s.workspace, 'policy.yaml', `${approved}# awaiting approval\n`);
  assert.equal(trustStatus(child).trusted, false);
  assert.equal(hook().hookSpecificOutput?.permissionDecision, 'deny');
  write(s.workspace, 'policy.yaml', approved);
  assert.equal(hook().continue, true);
});

test('named checks with competing authority return engineer inspection before loading commands', t => {
  const s = fixture(t);
  write(s.workspace, 'checks.yaml', 'version: 1\nchecks:\n  test:\n    command: [node, -e, "0"]\n');
  const local = path.join(projectStoreDir(s.workspace, { home: s.home }), 'authority');
  fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'config.yaml'), 'version: 1\n');
  const result = run(['checks', 'run', 'test'], s);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stderr, /Inspect the selected project authority/);
  assert.match(result.stderr, /Both local and shared/);
  assert.doesNotMatch(result.stderr, /trust approve/);
});


test('intentional child check preparation offers one conditional person approval and then runs', t => {
  const { s, child } = linkedFixture(t), marker = path.join(s.root, 'child-check-ran');
  const result = configureCheckConfiguration({ ...child, input: {
    schema: 1, expectedDigest: null, rationale: 'Verify this worktree behavior',
    checks: { behavior: { command: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`] } },
  } });
  assert.equal(result.trust.cause, 'policy-mismatch');
  assert.equal(result.trust.recovery.owner, 'engineer');
  assert.equal(result.trust.recovery.command, null);
  const handoff = result.trust.recovery.afterInspection;
  assert.equal(handoff.owner, 'person');
  assert.match(handoff.message, /intentional/);
  assert.equal(fs.existsSync(marker), false);
  const denied = run(['checks', 'run', 'behavior'], child);
  assert.equal(denied.status, 4, denied.stderr);
  const approved = spawnSync(handoff.command[0], [...handoff.command.slice(1), '--no-events'], { cwd: s.root, encoding: 'utf8' });
  assert.equal(approved.status, 0, approved.stderr);
  const executed = run(['checks', 'run', 'behavior'], child);
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ok');
  assert.equal(trustStatus(child).inherited, false);
});

test('unapproved matching primary exposes its own bound person handoff', t => {
  const { s, child } = linkedFixture(t);
  fs.rmSync(trustStorePath(s));
  const result = trustStatus(child);
  assert.equal(result.trusted, false);
  assert.equal(result.primary.recovery.owner, 'person');
  assert.ok(result.primary.recovery.command.includes(s.workspace));
  assert.deepEqual(result.recovery.afterInspection, result.primary.recovery);
  const [node, ...argv] = result.statusCommand;
  assert.ok(argv.includes(child.workspace));
  const approved = run(['trust', 'approve'], s);
  assert.equal(approved.status, 0, approved.stderr);
  const recheck = spawnSync(node, argv, { cwd: s.root, encoding: 'utf8' });
  assert.equal(recheck.status, 0, recheck.stderr);
  const current = JSON.parse(recheck.stdout);
  assert.deepEqual(current.binding, result.binding);
  assert.equal(current.trusted, true);
  assert.equal(current.cause, 'inherited');
});

test('recovery formatting renders Windows PowerShell invocation and escapes apostrophes', () => {
  const recovery = { message: 'Review.', command: [String.raw`C:\Program Files\node.exe`, String.raw`D:\Chai's tools\ae.mjs`, 'trust', 'approve'] };
  assert.equal(formatTrustRecovery(recovery, { platform: 'win32' }), String.raw`Review. & 'C:\Program Files\node.exe' 'D:\Chai''s tools\ae.mjs' 'trust' 'approve'`);
  assert.equal(formatTrustRecovery({ message: 'Review.', command: ['ae', "Chai's workspace $HOME"] }, { platform: 'linux' }), String.raw`Review. ae 'Chai'\''s workspace $HOME'`);
});

test('an explicit skills home is retained in the bound person approval command', t => {
  const s = fixture(t), skillsHome = path.join(s.root, 'native skills');
  const result = trustStatus({ ...s, skillsHome });
  assert.deepEqual(result.recovery.command.slice(-3), ['--skills-home', skillsHome, '--json']);
});
