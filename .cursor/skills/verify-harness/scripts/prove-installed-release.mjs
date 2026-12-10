import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FLOW_CLASSES_FIXTURE = ['positive', 'malformed-input', 'boundary', 'dependency-failure', 'concurrency', 'old-state', 'abuse', 'cross-boundary'];
// Scripted spec-flow-analyzer ledger: every class left as a gap through line 1 of the first changed non-prose file.
function scriptedFlowLedger(packet, reviewer) {
  const file = reviewer === 'spec-flow-analyzer' && (packet?.scope?.changedFiles || []).find(name => !/\.(?:md|markdown|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i.test(name));
  return file ? { flow_ledger: FLOW_CLASSES_FIXTURE.map(flow_class => ({ flow_class, entry: `scripted ${file}`, input: `${flow_class} fixture input`, path: [`${file}:1`], expected: 'Scripted fixture expectation', observed: 'Not traced by the scripted fixture', verdict: 'gap', test: null })) } : {};
}
import { createHash } from 'node:crypto';

assert.equal(process.argv.length, 2, 'Run this check from the repository checkout without arguments.');
assert.equal(process.platform, 'darwin', 'This proof requires the currently supported macOS experiment sandbox.');
assert.ok(process.env.HARNESS_CHECK_ARTIFACT_DIR, 'The verification controller must provide HARNESS_CHECK_ARTIFACT_DIR.');
const artifactRoot = fs.realpathSync(path.resolve(process.env.HARNESS_CHECK_ARTIFACT_DIR));
assert.ok(fs.statSync(artifactRoot).isDirectory(), 'The verification controller must create its artifact directory.');
const repoRoot = fs.realpathSync(process.cwd());
const packageDirectory = path.join(repoRoot, 'packages/ae');
const sourceManifest = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'));
assert.equal(sourceManifest.name, 'ae-harness');
const version = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(sourceManifest.version);
assert.ok(version && (Number(version[1]) > 0 || Number(version[2]) >= 11), 'Installed proof requires Harness 0.11.0 or later.');
const sha = value => createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const output = path.join(artifactRoot, 'drive');
const buildRoot = path.join(artifactRoot, 'build');
fs.mkdirSync(output); fs.mkdirSync(buildRoot);
let tarball, sourceCommit;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-installed-release-')));
const prefix = path.join(root, 'installed'), home = path.join(root, 'harness'), copilotHome = path.join(root, 'copilot');
const primary = path.join(root, 'primary'), workspace = path.join(root, 'issue');
const env = { ...process.env, HOME: root, USERPROFILE: root, AE_HOME: home, HARNESS_HOME: home, COPILOT_HOME: copilotHome, HARNESS_NO_EVENTS: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0', npm_config_cache: path.join(root, 'npm-cache') };
for (const name of Object.keys(env)) if (name.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_TRACE2', 'GIT_TRACE2_EVENT', 'GIT_TRACE2_PERF'].includes(name)) delete env[name];
let commandNumber = 0, bin, plan;
const receipts = [];
const measurements = [];
const summary = { version: 1, startedAt: new Date().toISOString(), source: { repoRoot, packageVersion: sourceManifest.version },
  platform: { os: process.platform, arch: process.arch, osRelease: os.release(), node: process.version, nodePath: fs.realpathSync(process.execPath) },
  proofKind: 'Installed package and hydrated CLI scripted acceptance. No native editor or model quality claim.',
  limitations: ['Windows native editor acceptance is deferred to the user.', 'Native editor activation remains unverified.', 'No model calls occur in this proof.'],
  output, temporaryRoot: root, commands: receipts };

function run(executable, args, { cwd = root, timeout = 60_000, expected = 0, input } = {}) {
  const started = Date.now();
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, input });
  const file = `${String(++commandNumber).padStart(3, '0')}-${path.basename(executable).replace(/[^a-zA-Z0-9.-]/g, '-')}.json`;
  const receipt = { executable, args, cwd, elapsedMs: Date.now() - started, exitCode: result.status, signal: result.signal,
    error: result.error?.message, stdout: result.stdout || '', stderr: result.stderr || '' };
  fs.writeFileSync(path.join(output, file), JSON.stringify(receipt, null, 2) + '\n');
  receipts.push({ file, executable, args, exitCode: result.status, elapsedMs: receipt.elapsedMs });
  if (expected === 'nonzero') {
    assert.equal(result.error, undefined, `${args.join(' ')} failed to execute: ${result.error?.message}`);
    assert.ok(Number.isInteger(result.status) && result.status > 0, `${args.join(' ')} must return a normal nonzero exit code; received ${result.status} (${result.signal || 'no signal'})`);
  }
  else assert.equal(result.status, expected, `${args.join(' ')}\n${result.stdout}\n${result.stderr}\n${result.error || ''}`);
  return result;
}

const git = (cwd, ...args) => run('git', ['-c', 'core.fsmonitor=false', ...args], { cwd }).stdout.trim();
const raw = (args, { at = workspace, ...options } = {}) => run(process.execPath, [bin, ...args, '--workspace', at, path.basename(bin) === 'harness.mjs' ? '--harness-home' : '--ae-home', home, '--copilot-home', copilotHome, '--json', '--no-events'], { cwd: at, ...options });
const invoke = (...args) => JSON.parse(raw(args).stdout);
const decision = value => {
  const file = path.join(root, 'decision.json');
  fs.writeFileSync(file, JSON.stringify(value) + '\n');
  return file;
};
const revision = () => sha(fs.readFileSync(plan));
const update = (id, action, extra = {}) => invoke('plan-update', '--plan', plan, '--file', decision({ version: 1, id, expect: revision(), action, ...extra }));

function filesBelow(directory) {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath || entry.path, entry.name)).sort();
}

function hook(filePath) {
  const hookPath = path.join(copilotHome, 'hooks/require-plan-gate.mjs');
  const result = run(process.execPath, [hookPath], { cwd: workspace, input: JSON.stringify({ workspace, tool_name: 'replace_string_in_file', tool_input: { filePath } }) });
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

try {
  sourceCommit = git(repoRoot, 'rev-parse', 'HEAD'); assert.match(sourceCommit, /^[a-f0-9]{40}$/);
  summary.source.commit = sourceCommit;
  summary.source.porcelain = git(repoRoot, 'status', '--porcelain=v1', '--untracked-files=normal');
  summary.source.dirty = Boolean(summary.source.porcelain);
  const packed = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', buildRoot, './packages/ae'], { cwd: repoRoot, timeout: 120_000 }).stdout);
  assert.equal(packed.length, 1); assert.equal(packed[0].name, sourceManifest.name); assert.equal(packed[0].version, sourceManifest.version);
  assert.equal(path.basename(packed[0].filename), packed[0].filename, 'Pack filename must remain inside the artifact build directory.');
  tarball = path.join(buildRoot, packed[0].filename); assert.ok(fs.statSync(tarball).isFile());
  summary.tarball = { path: tarball, sha256: sha(fs.readFileSync(tarball)), bytes: fs.statSync(tarball).size, npmIntegrity: packed[0].integrity, bundled: packed[0].bundled };
  run('npm', ['install', '--prefix', prefix, '--offline', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', tarball], { timeout: 120_000 });
  const packageRoot = path.join(prefix, 'node_modules/ae-harness');
  const manifest = json(path.join(packageRoot, 'package.json'));
  assert.equal(manifest.version, sourceManifest.version);
  bin = path.join(packageRoot, 'bin/ae.mjs');
  assert.equal(run(process.execPath, [bin, '--version']).stdout.trim(), manifest.version);
  fs.mkdirSync(workspace);
  raw(['install', '--target', 'cli'], { at: workspace });
  assert.equal(run(process.execPath, [path.join(copilotHome, '.ae-bin/bin/ae.mjs'), '--version']).stdout.trim(), manifest.version);
  assert.equal(json(path.join(copilotHome, '.harness-lock.json')).version, manifest.version);
  assert.match(fs.readFileSync(path.join(copilotHome, '.ae-bin/config/plan-schema.v4.yaml'), 'utf8'), /^version: 4\s/m);
  summary.freshInstall = { version: manifest.version, matchedPackage: true, schema4: true };
  fs.rmSync(workspace, { recursive: true });
  bin = path.join(copilotHome, '.ae-bin/bin/ae.mjs');
  env.AE_BIN = bin; env.HARNESS_BIN = bin;
  assert.equal(run(process.execPath, [bin, '--version']).stdout.trim(), manifest.version);
  assert.equal(run(process.execPath, [path.join(copilotHome, 'bin/harness'), '--version']).stdout.trim(), manifest.version);
  const installedRoot = path.join(copilotHome, '.ae-bin');
  assert.match(fs.readFileSync(path.join(installedRoot, 'config/plan-schema.v4.yaml'), 'utf8'), /^version: 4\s/m);
  const skills = filesBelow(path.join(copilotHome, 'skills')).filter(file => path.basename(file) === 'SKILL.md');
  const agents = filesBelow(path.join(copilotHome, 'agents')).filter(file => file.endsWith('.agent.md'));
  const instructions = filesBelow(path.join(copilotHome, 'instructions')).filter(file => file.endsWith('.instructions.md'));
  const publicSkills = skills.filter(file => !/^user-invocable: false\s*$/m.test(fs.readFileSync(file, 'utf8'))).map(file => path.basename(path.dirname(file))).sort();
  // Compare against the source corpus so adding a primitive cannot silently break this proof.
  const corpus = path.join(packageDirectory, 'corpus');
  const sourceSkills = fs.readdirSync(path.join(corpus, 'skills'), { withFileTypes: true }).filter(entry => entry.isDirectory() && fs.existsSync(path.join(corpus, 'skills', entry.name, 'SKILL.md'))).length;
  const sourceAgents = fs.readdirSync(path.join(corpus, 'agents')).filter(name => name.endsWith('.agent.md')).length;
  const sourceInstructions = fs.readdirSync(path.join(corpus, 'instructions')).filter(name => name.endsWith('.instructions.md')).length;
  assert.equal(skills.length, sourceSkills); assert.equal(agents.length, sourceAgents); assert.equal(instructions.length, sourceInstructions);
  assert.deepEqual(publicSkills, ['engineer', 'harness-doctor', 'project-readme', 'triage-issues']);
  assert.equal(agents.filter(file => !/^user-invocable: false\s*$/m.test(fs.readFileSync(file, 'utf8'))).length, 1);
  const installedHooks = json(path.join(copilotHome, 'hooks/hooks.json'));
  for (const entries of Object.values(installedHooks.hooks || {})) for (const entry of entries) for (const command of entry.hooks || [entry]) if (command.cwd) assert.equal(command.cwd, path.join(copilotHome, 'hooks'));
  const hooks = filesBelow(path.join(copilotHome, 'hooks'));
  for (const file of hooks) assert.equal(fs.readFileSync(file).includes(Buffer.from(repoRoot)), false, `Source checkout path leaked into ${file}`);
  summary.package = { name: manifest.name, version: manifest.version, npmRoot: packageRoot, hydratedRoot: installedRoot, binSha256: sha(fs.readFileSync(bin)), schema4Sha256: sha(fs.readFileSync(path.join(installedRoot, 'config/plan-schema.v4.yaml'))), yamlVersion: json(path.join(installedRoot, 'node_modules/yaml/package.json')).version };
  summary.corpus = { skills: skills.length, agents: agents.length, instructions: instructions.length, publicSkills, publicAgents: agents.filter(file => !/^user-invocable: false\s*$/m.test(fs.readFileSync(file, 'utf8'))).map(file => path.basename(file)) };
  fs.mkdirSync(primary); git(primary, 'init', '-b', 'main');
  git(primary, 'config', 'user.name', 'Installed Release Acceptance'); git(primary, 'config', 'user.email', 'installed-release@example.invalid');
  raw(['init-repo'], { at: primary });
  fs.mkdirSync(path.join(primary, 'src'), { recursive: true });
  fs.writeFileSync(path.join(primary, 'src/app.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(primary, '.ae-project/policy.yaml'), JSON.stringify({ version: 1, enforcement: 'enforce', gate_ttl_minutes: 30, evidence_ttl_hours: 24, exemptions: [], waivers: [] }));
  const checks = { 'app-behavior': { command: [process.execPath, '-e', "const fs=require('fs');process.exit(fs.readFileSync('src/app.js','utf8').includes('value = 2')?0:1);"], proof: 'behavior' } };
  fs.writeFileSync(path.join(primary, '.ae-project/checks.yaml'), JSON.stringify({ version: 1, checks }));
  git(primary, 'add', '.'); git(primary, 'commit', '-m', 'Configure installed acceptance');
  git(primary, 'worktree', 'add', '-b', 'feature/installed-release', workspace, 'main');
  invoke('trust', 'approve');
  const creation = { version: 1, format: 'full', slug: 'installed-release', type: 'feat', title: 'Deliver change using the installed package', goal: 'Complete a verified delivery lifecycle.', status: 'planned', risk: 'green', scope: ['src/app.js'], check: 'app-behavior', outputs: ['src/app.js'], acceptance: ['src/app.js exports value = 2.'], constraints: ['Preserve unrelated work.'], phases: [{ title: 'Implement and verify', tasks: ['Update src/app.js to export value = 2.'] }] };
  plan = invoke('plan-new', '--file', decision(creation)).path;
  assert.equal(path.extname(plan), '.hplan'); assert.match(fs.readFileSync(plan, 'utf8'), /^plan_schema: 4\s/m);
  update('start', 'start'); assert.equal(invoke('gate', '--plan', plan, '--phase', 'implement').pass, true);
  assert.equal(hook('src/app.js').continue, true);
  fs.writeFileSync(path.join(workspace, 'src/app.js'), 'export const value = 2;\n');
  update('progress', 'progress', { progress: { tasks: ['P1T1'], criteria: ['AC1'], phase: 1 } });
  const packet = invoke('review', 'prepare', '--plan', plan, '--base', 'HEAD');
  const results = packet.required.map(reviewer => ({ ...scriptedFlowLedger(packet, reviewer), reviewer, status: 'completed', findings: [], residual_risks: ['Scripted installed-package fixture does not measure model quality or native editor activation.'], testing_gaps: [], provenance: { kind: 'same-context', method: 'Read and execute the installed acceptance fixture.' } }));
  invoke('review', 'assemble', '--plan', plan, '--packet', packet.id, '--file', decision({ packet: packet.id, results }));
  const proof = invoke('verify', '--plan', plan, '--base', 'HEAD');
  assert.equal(proof.outcome, 'passed');
  invoke('compound', '--plan', plan, '--learning-decision', decision({ operation: 'no-learning', decision: 'no-learning', rationale: 'Disposable installed acceptance is preserved in its receipt.' }));
  update('complete', 'complete'); assert.match(fs.readFileSync(plan, 'utf8'), /^status: done\s/m);
  assert.equal(invoke('status', '--validate-evidence', '--plan', plan).pass, true);
  assert.equal(invoke('status', '--validate-completion', '--plan', plan).pass, true);
  fs.cpSync(home, path.join(output, 'harness-records'), { recursive: true });
  fs.copyFileSync(plan, path.join(output, 'completed-plan.hplan'));
  fs.copyFileSync(path.join(workspace, proof.evidencePath), path.join(output, 'final-evidence.json'));
  assert.equal(json(path.join(output, 'final-evidence.json')).version, 7);
  summary.final = { planStatus: 'done', evidenceVersion: 7, outcome: proof.outcome };
  const migratedHome = path.join(root, 'migrated-home');
  const migration = JSON.parse(run(process.execPath, [bin, 'migrate', '--from-home', home, '--ae-home', migratedHome, '--json', '--no-events']).stdout);
  const migratedPlan = path.join(migratedHome, path.relative(home, plan));
  assert.equal(sha(fs.readFileSync(migratedPlan)), sha(fs.readFileSync(plan)));
  assert.ok(migration.files > 0); assert.equal(migration.backup, home);
  assert.equal(JSON.parse(run(process.execPath, [bin, 'migrate', '--from-home', home, '--ae-home', migratedHome, '--json', '--no-events']).stdout).unchanged, true);
  summary.homeMigration = { files: migration.files, bytes: migration.bytes, sourcePreserved: true, completedPlanUnchanged: true, replayUnchanged: true };
  summary.outcome = 'passed';
} catch (error) {
  summary.outcome = 'failed'; summary.error = { name: error.name, message: String(error.message).slice(0, 4096), stack: String(error.stack).slice(0, 16 * 1024) };
  process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  summary.cleanedTemporaryRoot = !fs.existsSync(root); summary.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(summary, null, 2) + '\n');
  const artifact = JSON.stringify(summary, null, 2) + '\n';
  assert.ok(Buffer.byteLength(artifact) <= 1024 * 1024, 'The installed-release artifact must remain within one MiB.');
  fs.writeFileSync(path.join(artifactRoot, 'installed-release.json'), artifact, { flag: 'wx' });
  console.log(JSON.stringify({ outcome: summary.outcome, receipt: path.join(output, 'receipt.json'), error: summary.error?.message }));
}
