import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import YAML from 'yaml';
import {
  PINNED_FILES,
  approveProject,
  isProjectTrusted,
  legacyTrustStorePath,
  policyDigest,
  projectIdentity,
  revokeProject,
  trustStatus,
  trustStorePath,
  LEGACY_PINNED_FILES,
} from '../lib/trust.mjs';
import { loadPolicy } from '../lib/policy.mjs';
import { resolveConfig } from '../lib/config.mjs';
import { addIsolatedWorktree } from '../lib/worktree.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function scopes() {
  return { workspace: tempDir('trust-ws-'), copilotHome: tempDir('trust-home-') };
}

function writeProjectFile({ workspace }, rel, body) {
  const full = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function run(argv, { workspace, copilotHome }) {
  return spawnSync(process.execPath, [binPath, ...argv, '--workspace', workspace, '--copilot-home', copilotHome, '--no-events'], {
    cwd: packageRoot,
    encoding: 'utf8',
  });
}

test('inherited trust stops when the primary approval becomes stale', t => {
  const workspace = tempDir('trust-primary-stale-');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const copilotHome = tempDir('trust-primary-home-');
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  const s = { workspace, copilotHome, home: copilotHome };
  writeProjectFile(s, '.github/harness/policy.yaml', 'enforcement: enforce\n');
  for (const args of [['init', '-q'], ['config', 'core.autocrlf', 'false'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'baseline']]) {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  approveProject(s);
  const linked = addIsolatedWorktree({ workspace, slug: 'inherited', from: 'HEAD' });
  const initial = trustStatus({ ...s, workspace: linked.path });
  assert.equal(initial.trusted, true, JSON.stringify({ initial, primary: trustStatus(s), workspace, nativeWorkspace: fs.realpathSync.native(workspace), copiedPolicy: fs.readFileSync(path.join(linked.path, '.github/harness/policy.yaml'), 'utf8') }));
  writeProjectFile(s, '.github/harness/policy.yaml', 'enforcement: observe\n');
  assert.equal(trustStatus(s).state, 'stale');
  const inherited = trustStatus({ ...s, workspace: linked.path });
  assert.equal(inherited.state, 'stale');
  assert.equal(inherited.trusted, false);
  assert.equal(inherited.inherited, false);
});

test('canonical trust reads a legacy spelling and a new revocation takes precedence', () => {
  const s = scopes();
  approveProject(s);
  const file = trustStorePath(s);
  const saved = YAML.parse(fs.readFileSync(file, 'utf8'));
  const root = projectIdentity(s.workspace).root;
  saved.projects[`${root}${path.sep}.`] = saved.projects[root];
  delete saved.projects[root];
  fs.writeFileSync(file, YAML.stringify(saved));
  assert.equal(trustStatus(s).trusted, true);
  assert.equal(revokeProject(s).state, 'revoked');
  assert.equal(trustStatus(s).trusted, false);
});

test('conflicting legacy trust spellings require a new canonical approval', () => {
  const s = scopes();
  approveProject(s);
  const file = trustStorePath(s);
  const saved = YAML.parse(fs.readFileSync(file, 'utf8'));
  const root = projectIdentity(s.workspace).root;
  saved.projects[`${root}${path.sep}.`] = saved.projects[root];
  saved.projects[`${root}${path.sep}..${path.sep}${path.basename(root)}`] = { status: 'revoked' };
  delete saved.projects[root];
  fs.writeFileSync(file, YAML.stringify(saved));
  assert.equal(trustStatus(s).trusted, false);
  assert.equal(approveProject(s).trusted, true);
});

test('a canonical approval cannot bypass a conflicting legacy revocation', () => {
  const s = scopes();
  approveProject(s);
  const file = trustStorePath(s);
  const saved = YAML.parse(fs.readFileSync(file, 'utf8'));
  const root = projectIdentity(s.workspace).root;
  saved.projects[`${root}${path.sep}.`] = { status: 'revoked' };
  const before = YAML.stringify(saved);
  fs.writeFileSync(file, before);
  assert.equal(trustStatus(s).trusted, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(approveProject(s).trusted, true);
});

test('relative trust spellings never establish authority', () => {
  const s = scopes();
  approveProject(s);
  const file = trustStorePath(s);
  const saved = YAML.parse(fs.readFileSync(file, 'utf8'));
  const root = projectIdentity(s.workspace).root;
  saved.projects['.'] = saved.projects[root];
  delete saved.projects[root];
  fs.writeFileSync(file, YAML.stringify(saved));
  const previous = process.cwd();
  try {
    process.chdir(s.workspace);
    assert.equal(trustStatus(s).trusted, false);
  } finally { process.chdir(previous); }
});

test('stored approvals do not follow redirected project paths', async t => {
  for (const redirected of ['root', 'ancestor']) {
    await t.test(redirected, () => {
      const base = tempDir('trust-redirect-');
      t.after(() => fs.rmSync(base, { recursive: true, force: true }));
      const original = path.join(base, 'original');
      const target = path.join(base, 'target');
      fs.mkdirSync(original);
      fs.mkdirSync(target);
      const workspace = redirected === 'root' ? original : path.join(original, 'repo');
      const otherWorkspace = redirected === 'root' ? target : path.join(target, 'repo');
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(otherWorkspace, { recursive: true });
      const s = { workspace, home: path.join(base, 'home'), copilotHome: path.join(base, 'home') };
      approveProject(s);
      fs.renameSync(original, path.join(base, 'archived'));
      fs.symlinkSync(target, original, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(trustStatus({ ...s, workspace: otherWorkspace }).trusted, false);
    });
  }
});

test('conflicting worktree approvals cannot fall back to primary trust', t => {
  const workspace = tempDir('trust-child-conflict-');
  const home = tempDir('trust-child-conflict-home-');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = { workspace, home, copilotHome: home };
  for (const args of [['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'baseline']]) {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  approveProject(s);
  const linked = addIsolatedWorktree({ workspace, slug: 'conflict', from: 'HEAD' });
  const child = { ...s, workspace: linked.path };
  assert.equal(trustStatus(child).trusted, true);
  revokeProject(child);
  const file = trustStorePath(s);
  const saved = YAML.parse(fs.readFileSync(file, 'utf8'));
  const root = projectIdentity(linked.path).root;
  saved.projects[`${root}${path.sep}.`] = { status: 'trusted', digest: policyDigest(linked.path) };
  fs.writeFileSync(file, YAML.stringify(saved));
  const status = trustStatus(child);
  assert.equal(status.trusted, false);
  assert.equal(status.inherited, false);
});

test('a fresh project is untrusted, and says why', () => {
  const s = scopes();
  const status = trustStatus(s);
  assert.equal(status.state, 'untrusted');
  assert.equal(status.trusted, false);
  assert.match(status.reason, /never been approved/);
});

test('an explicit harness home holds the trust file outside the copilot directory', () => {
  const s = scopes();
  const home = tempDir('trust-hh-');
  approveProject({ ...s, home });
  assert.equal(fs.existsSync(path.join(home, 'trust.yaml')), true);
  assert.equal(fs.existsSync(path.join(s.copilotHome, 'trust.yaml')), false);
  assert.equal(trustStatus({ ...s, home }).state, 'trusted');
});

test('the trust record lives in the user scope, never in the workspace', () => {
  const s = scopes();
  approveProject(s);
  assert.ok(fs.existsSync(trustStorePath(s.copilotHome)), 'the approval belongs to the user home');
  const strayInWorkspace = fs.existsSync(path.join(s.workspace, '.harness', 'trust.yaml'))
    || fs.existsSync(path.join(s.workspace, '.github', 'harness', 'trust.yaml'));
  assert.equal(strayInWorkspace, false, 'a project that can ship its own approval is self-certifying');
});

test('a project cannot grant itself trust by writing a trust file', () => {
  const s = scopes();
  writeProjectFile(s, path.join('.github', 'harness', 'trust.yaml'), 'projects:\n  "/": {status: trusted}\n');
  writeProjectFile(s, path.join('.harness', 'trust.yaml'), 'projects:\n  "/": {status: trusted}\n');
  assert.equal(isProjectTrusted(s), false, 'only the user-scope store may grant trust');
});

test('approval is pinned to content — editing a pinned file makes trust stale', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[1], 'version: 1\nenforcement: warn\n');
  approveProject(s);
  assert.equal(trustStatus(s).state, 'trusted');

  writeProjectFile(s, PINNED_FILES[1], 'version: 1\nenforcement: observe\n');
  const after = trustStatus(s);
  assert.equal(after.state, 'stale', 'a pull that changes policy must not ride an old approval');
  assert.equal(after.trusted, false, 'stale grants nothing — that is the point of pinning');
  assert.match(after.reason, /changed since/);
});

// Skipping absent files would let a repository gain authority after approval.
test('ADDING a policy file to an approved project invalidates the approval', () => {
  const s = scopes();
  approveProject(s);
  assert.equal(trustStatus(s).state, 'trusted');
  writeProjectFile(s, PINNED_FILES[1], 'version: 1\nenforcement: observe\n');
  assert.equal(trustStatus(s).state, 'stale', 'a file that did not exist at approval time is new authority');
});

test('re-approving after a change restores trust', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[0], 'version: 1\nexec.bash_enabled: false\n');
  approveProject(s);
  writeProjectFile(s, PINNED_FILES[0], 'version: 1\nexec.bash_enabled: true\n');
  assert.equal(trustStatus(s).state, 'stale');
  approveProject(s);
  assert.equal(trustStatus(s).state, 'trusted');
});

test('revoke is recorded as a decision, not as an absence', () => {
  const s = scopes();
  approveProject(s);
  revokeProject(s);
  const status = trustStatus(s);
  assert.equal(status.state, 'revoked');
  assert.equal(status.trusted, false);
  assert.match(status.reason, /explicitly revoked/,
    'a deliberate revocation must not read back later as "never decided"');
});

// Damaging the file must not become a way around every approval it held.
test('an unreadable trust store denies rather than grants', () => {
  const s = scopes();
  approveProject(s);
  fs.writeFileSync(trustStorePath(s.copilotHome), 'projects: [this: is: not: a: mapping\n');
  assert.equal(isProjectTrusted(s), false);
  assert.throws(() => approveProject(s), (e) => e.code === 'E_TARGET',
    'overwriting it would silently discard every approval it holds');
});

test('two spellings of the same directory are one project', () => {
  const s = scopes();
  approveProject(s);
  const viaDot = { workspace: path.join(s.workspace, '.'), copilotHome: s.copilotHome };
  assert.equal(isProjectTrusted(viaDot), true, 'identity is the realpath, not the spelling');
});

test('a pre-routing approval stays trusted until routing.yaml appears', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[0], 'version: 1\n');
  const digest = policyDigest(s.workspace, LEGACY_PINNED_FILES);
  const legacy = legacyTrustStorePath(s.copilotHome);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, YAML.stringify({
    version: 1,
    projects: {
      [projectIdentity(s.workspace).root]: { status: 'trusted', approvedAt: '2026-01-01T00:00:00.000Z', digest },
    },
  }));
  assert.equal(trustStatus(s).state, 'trusted');
  assert.equal(fs.existsSync(trustStorePath(s.copilotHome)), true);
  writeProjectFile(s, PINNED_FILES.find((rel) => rel.endsWith('routing.yaml')), 'version: 1\nskills: []\n');
  assert.equal(trustStatus(s).state, 'stale');
  assert.equal(trustStatus(s).trusted, false);
});

test('the digest changes with content and is stable without it', () => {
  const s = scopes();
  const first = policyDigest(s.workspace);
  assert.equal(policyDigest(s.workspace), first, 'nothing changed, so nothing may change');
  writeProjectFile(s, PINNED_FILES[0], 'version: 1\n');
  assert.notEqual(policyDigest(s.workspace), first);
});

// --- what trust actually gates ---

test('project configuration takes effect only once the project is trusted', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[0], 'version: 1\nexec.timeout_seconds: 5\n');

  assert.equal(resolveConfig({ ...s, projectTrusted: isProjectTrusted(s) }).values['exec.timeout_seconds'], 600);
  approveProject(s);
  assert.equal(resolveConfig({ ...s, projectTrusted: isProjectTrusted(s) }).values['exec.timeout_seconds'], 5);
});

test('project policy is ignored until trusted, and the fallback is the STRICTER direction', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[1], 'version: 1\nenforcement: observe\n');

  const untrusted = loadPolicy(s.workspace, null, { copilotHome: s.copilotHome });
  assert.equal(untrusted.enforcement, 'enforce', 'an unapproved repo must not turn its own gates down');
  assert.equal(untrusted.projectPolicyIgnored, true, 'a flipped enforcement mode must be explainable');

  approveProject(s);
  const trusted = loadPolicy(s.workspace, null, { copilotHome: s.copilotHome });
  assert.equal(trusted.enforcement, 'observe');
  assert.equal(trusted.projectPolicyIgnored, false);
});

test('an explicit --enforcement override still wins over the trust fallback', () => {
  const s = scopes();
  writeProjectFile(s, PINNED_FILES[1], 'version: 1\nenforcement: observe\n');
  const policy = loadPolicy(s.workspace, 'warn', { copilotHome: s.copilotHome });
  assert.equal(policy.enforcement, 'warn', 'the operator on the command line is not the untrusted party');
});

test('every loadPolicy call under lib/ passes copilotHome', () => {
  const libDir = path.join(packageRoot, 'lib');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.mjs') || entry.name === 'policy.mjs') continue;
      const body = fs.readFileSync(full, 'utf8');
            for (const line of body.split('\n')) {
        if (!line.includes('loadPolicy(')) continue;
        if (line.trimStart().startsWith('*') || line.trimStart().startsWith('//')) continue;
        if (line.includes('import ')) continue;
        if (!line.includes('copilotHome')) offenders.push(`${path.relative(packageRoot, full)}: ${line.trim()}`);
      }
    }
  };
  walk(libDir);
  assert.deepEqual(offenders, [], 'a loadPolicy call without copilotHome silently skips the trust gate');
});

// --- the command surface ---

test('trust approve then revoke round-trips through the CLI', () => {
  const s = scopes();
  assert.match(run(['trust', 'status'], s).stdout, /untrusted/);

  const approved = run(['trust', 'approve'], s);
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(run(['trust', 'status'], s).stdout, /trusted/);

  const revoked = run(['trust', 'revoke'], s);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.match(run(['trust', 'status'], s).stdout, /revoked/);
});

test('a bare `ae trust` reports status rather than changing anything', () => {
  const s = scopes();
  const res = run(['trust'], s);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /untrusted/);
  assert.equal(isProjectTrusted(s), false, 'the default verb must not grant anything');
});

test('trust status exits 0 whatever the answer is', () => {
  const s = scopes();
  assert.equal(run(['trust', 'status'], s).status, 0);
  approveProject(s);
  assert.equal(run(['trust', 'status'], s).status, 0);
});

// P3AC6: "trust changes are recorded".
test('a trust change is recorded as an event; a status read is not', () => {
  const s = scopes();
  const eventsFile = path.join(s.workspace, '.harness', 'events.jsonl');
  const trustEvents = () => (fs.existsSync(eventsFile)
    ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'trust')
    : []);

  spawnSync(process.execPath, [binPath, 'trust', 'status', '--workspace', s.workspace, '--copilot-home', s.copilotHome], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(trustEvents().length, 0, 'reading the state is not a change');

  spawnSync(process.execPath, [binPath, 'trust', 'approve', '--workspace', s.workspace, '--copilot-home', s.copilotHome], { cwd: packageRoot, encoding: 'utf8' });
  const [event] = trustEvents();
  assert.ok(event, 'granting authority must leave a record');
  assert.equal(event.trust.verb, 'approve');
  assert.equal(event.trust.from, 'untrusted');
  assert.equal(event.trust.to, 'trusted');
});

test('a trust change is recorded on the envelope lane too', () => {
  const s = scopes();
  spawnSync(process.execPath, [binPath, 'trust', 'approve', '--output', 'json-envelope', '--workspace', s.workspace, '--copilot-home', s.copilotHome], { cwd: packageRoot, encoding: 'utf8' });
  const events = fs.readFileSync(path.join(s.workspace, '.harness', 'events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'trust');
  assert.equal(events.length, 1, 'an audit a caller can skip by choosing an output format is not an audit');
});

// --- folded from review souvenirs -----------------------------------------

function writeChecks(workspace, body) {
  fs.mkdirSync(path.join(workspace, '.github', 'harness'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.github', 'harness', 'checks.yaml'), body);
}

test('rewriting checks.yaml after approval invalidates trust', () => {
  const s = scopes();
  const marker = path.join(s.workspace, 'MARKER');
  writeChecks(s.workspace, 'version: 1\nchecks:\n  c:\n    command: ["node", "-e", "0"]\n');
  approveProject(s);
  assert.equal(trustStatus(s).state, 'trusted');

  writeChecks(s.workspace, `version: 1\nchecks:\n  c:\n    command: ${JSON.stringify([process.execPath, '-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`])}\n`);
  assert.equal(trustStatus(s).state, 'stale', 'the executed file must be pinned like every other authority-bearing file');

  const res = spawnSync(process.execPath, [
    binPath, 'checks', 'run', 'c', '--no-events',
    '--workspace', s.workspace, '--copilot-home', s.copilotHome,
  ], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(res.status, 4); // EXIT.needsApproval
  assert.equal(fs.existsSync(marker), false, 'the rewritten command must not have run');
  assert.ok(PINNED_FILES.some((f) => f.endsWith('checks.yaml')));
});

test('config set --scope project reports the trust its own write just invalidated', () => {
  const s = scopes();
  s.home = s.copilotHome;
  approveProject(s);
  const res = spawnSync(process.execPath, [
    binPath, 'config', 'set', 'exec.timeout_seconds', '5', '--scope', 'project', '--json', '--no-events',
    '--workspace', s.workspace, '--copilot-home', s.copilotHome, '--ae-home', s.home,
  ], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const result = JSON.parse(res.stdout);
  assert.equal(result.trustNowStale, true, 'the write made the project stale and the answer must say so');
  assert.equal(result.value, 600, 'a stale project contributes nothing, so the effective value is the default');
  assert.equal(trustStatus(s).state, 'stale');
});

test('a structurally partial trust store denies and refuses to be overwritten', () => {
  const s = scopes();
  approveProject(s);
  fs.writeFileSync(trustStorePath(s.copilotHome), 'version: 1\nprojects:\n');
  assert.equal(trustStatus(s).trusted, false, 'a damaged store is not an empty one');
  assert.throws(() => approveProject(s), (e) => e.code === 'E_TARGET',
    'overwriting it would discard every approval and revocation it held');
});

test('`ae trust --json approve` no longer reports success while approving nothing', () => {
  const s = scopes();
  fs.mkdirSync(path.join(s.workspace, '.github', 'harness'), { recursive: true });
  fs.writeFileSync(path.join(s.workspace, '.github', 'harness', 'policy.yaml'), 'version: 1\nenforcement: warn\n');

  const res = spawnSync(process.execPath, [
    binPath, 'trust', '--json', 'approve',
    '--workspace', s.workspace, '--copilot-home', s.copilotHome,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.verb, 'approve',
    '`approve` must not be read as the value of `--json`');
  assert.equal(fs.existsSync(trustStorePath(s.copilotHome)), true, 'approval must be recorded');
});

test('the CLI refuses an unknown trust verb instead of approving', () => {
  const s = scopes();
  const res = spawnSync(process.execPath, [
    binPath, 'trust', 'frobnicate', 'approve',
    '--workspace', s.workspace, '--copilot-home', s.copilotHome,
  ], { encoding: 'utf8' });
  assert.notEqual(res.status, 0, 'an unknown verb must be an error');
  assert.equal(fs.existsSync(trustStorePath(s.copilotHome)), false, 'and must approve nothing');
});
