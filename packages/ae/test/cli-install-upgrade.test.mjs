import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { applyRetired, syncAssetsToTarget } from '../lib/sync.mjs';
import { parsePlanFrontmatter } from '../lib/plan-parse.mjs';
import { scanPlansForGate } from '../lib/gate.mjs';
import { CONTEXT_PACK_MAX_BYTES, buildContextPack } from '../lib/context-pack.mjs';
import { extractGoalFromPlan } from '../lib/plan-goal.mjs';
import { loadPlan } from '../lib/plan-parse.mjs';
import { createEvidenceBinding, readEvidence, validateEvidence, writeEvidence } from '../lib/evidence.mjs';
import { ensureHarnessDir } from '../lib/session.mjs';
import { installGlobalHarnessShim, globalHarnessShimPath, INSTALL_FIX_HINT } from '../lib/global-bin.mjs';
import { installHarnessBin } from '../lib/install-harness-bin.mjs';
import { recordSkillUsage } from '../lib/telemetry.mjs';
import { mergeVSCodeSettings, parseVSCodeSettings } from '../lib/vscode-settings.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import { validatePlanScope } from '../lib/plan-scope.mjs';
import { listCommands } from '../lib/registry.mjs';
import { HELP_COMMAND_ORDER } from '../bin/ae.mjs';
import YAML from 'yaml';
import { approveProject } from '../lib/trust.mjs';
import { getCorpusRoot } from '../lib/commands.mjs';
import { tempDir, runHarness, writePlan, packageRoot, binPath, cliHarnessHome } from './helpers/index.mjs';
import { eventPath } from '../lib/events.mjs';
import {
  writeKnowledgeSolution,
  runIndex,
  writeProductSolution,
  writeChecks,
  writeVersionedPlan,
  initGit,
  runHook,
  runHookWithPolicy,
  hookResponse,
  assertHookBlocked,
  recordSuccessfulEdit,
  primitiveAnalysis,
} from './helpers/cli-fixtures.mjs';

function readEvents(workspace) {
  const eventsPath = eventPath(workspace, { home: cliHarnessHome() });
  if (!fs.existsSync(eventsPath)) return [];
  return fs
    .readFileSync(eventsPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('preserved knowledge files are not reported as harness-owned', () => {
  const assetsRoot = tempDir('harness-assets-');
  const targetRoot = tempDir('harness-target-');
  const rel = path.join('knowledge', 'solutions', '.gitkeep');
  fs.mkdirSync(path.dirname(path.join(assetsRoot, rel)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(targetRoot, rel)), { recursive: true });
  fs.writeFileSync(path.join(assetsRoot, rel), '', 'utf8');
  fs.writeFileSync(path.join(targetRoot, rel), '', 'utf8');

  const stats = syncAssetsToTarget(
    assetsRoot,
    targetRoot,
    {
      dryRun: false,
      preserveKnowledge: true,
      verbose: false,
    },
    () => {}
  );

  assert.equal(stats.skipped, 1);
  assert.deepEqual(stats.files, []);
});

test('hook install registers one flat command with the selected runtime roots', () => {
  const assetsRoot = tempDir('harness-assets-');
  const targetRoot = tempDir('harness-target-');
  const hooksDir = path.join(assetsRoot, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'gate.mjs'), 'console.log(JSON.stringify({ home: process.env.AE_HOME, skills: process.env.AE_SKILLS_HOME }));\n');
  fs.writeFileSync(
    path.join(hooksDir, 'hooks.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node gate.mjs', cwd: 'hooks', timeout: 20 }] }],
      },
    })
  );

  const aeHome = path.join(targetRoot, 'selected state');
  const skillsHome = path.join(targetRoot, 'selected skills');
  syncAssetsToTarget(assetsRoot, targetRoot, { harnessHome: aeHome, skillsHome }, () => {});

  const installed = JSON.parse(fs.readFileSync(path.join(targetRoot, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(installed.version, 1);
  assert.equal(installed.hooks.PreToolUse.length, 1);
  const [hook] = installed.hooks.PreToolUse;
  assert.equal(hook.type, 'command');
  assert.equal(hook.cwd, path.join(targetRoot, 'hooks'));
  assert.equal(hook.timeoutSec, 20);
  assert.equal(hook.env.COPILOT_HOME, targetRoot);
  assert.equal(hook.env.AE_BIN, path.join(targetRoot, '.ae-bin', 'bin', 'ae.mjs'));
  assert.equal(hook.env.HARNESS_BIN, hook.env.AE_BIN);
  assert.equal(hook.env.HARNESS_HOME, aeHome);
  assert.equal(hook.env.HARNESS_SKILLS_HOME, skillsHome);
  const launched = spawnSync(hook.command, { shell: true, cwd: hook.cwd, env: { ...process.env, ...hook.env }, encoding: 'utf8' });
  assert.equal(launched.status, 0, launched.stderr);
  assert.deepEqual(JSON.parse(launched.stdout), { home: aeHome, skills: skillsHome });
});

test('VS Code doctor distinguishes a missing installed hook bundle from package assets', async () => {
  const copilotHome = tempDir('harness-copilot-');
  const assetsRoot = tempDir('harness-assets-');
  const workspace = tempDir('harness-workspace-');
  const sourceHooks = path.join(packageRoot, 'corpus', 'hooks');
  fs.cpSync(sourceHooks, path.join(assetsRoot, 'hooks'), { recursive: true });
  const settingsPath = path.join(tempDir('harness-vscode-'), 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(mergeVSCodeSettings({}, { copilotHome })));

  const result = await runDoctor({
    copilotHome,
    assetsRoot,
    pkgRoot: packageRoot,
    flags: { workspace, host: 'vscode' },
    vscodeSettingsPaths: [settingsPath],
  });

  assert.equal(fs.existsSync(path.join(assetsRoot, 'hooks', 'hooks.json')), true);
  assert.equal(fs.existsSync(path.join(copilotHome, 'hooks')), false);
  assert.equal(result.checks.find((check) => check.id === 'V1')?.pass, false);
});

test('retired cleanup refuses paths outside copilot home', () => {
  const parent = tempDir('harness-parent-');
  const copilotHome = path.join(parent, 'copilot');
  const outside = path.join(parent, 'outside-retired');
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'do not delete', 'utf8');

  const stats = applyRetired(
    copilotHome,
    ['../outside-retired'],
    { files: ['../outside-retired'] },
    { dryRun: false },
    () => {}
  );

  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true);
  assert.equal(stats.removed, 0);
  assert.equal(stats.skipped, 1);
});

test('uninstall refuses lock paths outside copilot home', () => {
  const parent = tempDir('harness-parent-');
  const copilotHome = path.join(parent, 'copilot');
  const outside = path.join(parent, 'outside-uninstall');
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'do not delete', 'utf8');
  fs.writeFileSync(
    path.join(copilotHome, '.harness-lock.json'),
    JSON.stringify({ files: ['../outside-uninstall'] }, null, 2),
    'utf8'
  );

  const result = runHarness(['uninstall', '--copilot-home', copilotHome]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true);
});

test('install creates global harness shim', () => {
  const copilotHome = tempDir('harness-copilot-');
  const workspace = tempDir('harness-workspace-');
  const plan = writeVersionedPlan(workspace);
  installHarnessBin(packageRoot, copilotHome, { dryRun: false, verbose: false }, () => {});
  installGlobalHarnessShim(copilotHome, { dryRun: false, verbose: false }, () => {});
  const shim = globalHarnessShimPath(copilotHome);
  assert.ok(fs.existsSync(shim));
  const result = spawnSync(process.execPath, [shim, 'help'], {
    encoding: 'utf8',
    env: { ...process.env, COPILOT_HOME: copilotHome },
  });
  assert.equal(result.status, 0, result.stderr);
  const validate = spawnSync(
    process.execPath,
    [shim, 'validate-plan', '--plan', plan, '--workspace', workspace, '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, COPILOT_HOME: copilotHome },
    }
  );
  assert.equal(validate.status, 0, validate.stderr);
  assert.equal(JSON.parse(validate.stdout).pass, true);
});

test('getCorpusRoot is the packaged corpus and does not rebuild hooks', () => {
  const source = path.join(packageRoot, 'corpus', 'hooks', 'lib', 'tool-payload.mjs');
  const before = fs.readFileSync(source);
  const mtime = fs.statSync(source).mtimeMs;
  const root = getCorpusRoot();
  assert.equal(root, path.join(packageRoot, 'corpus'));
  assert.equal(fs.readFileSync(source).equals(before), true);
  assert.equal(fs.statSync(source).mtimeMs, mtime);
  assert.match(before.toString('utf8'), /unwrapShellSegments/);
  assert.equal(fs.existsSync(path.join(packageRoot, 'assets')), false);
  assert.equal(fs.existsSync(path.join(packageRoot, '..', '..', 'scripts', 'build-harness-assets.mjs')), false);
});

test('global harness shim embeds INSTALL_FIX_HINT via JSON.stringify, keeping the generated shim syntactically valid', () => {
  const copilotHome = tempDir('shim-quoting-home-');
  installGlobalHarnessShim(copilotHome, { dryRun: false, verbose: false }, () => {});
  const shim = globalHarnessShimPath(copilotHome);
  const src = fs.readFileSync(shim, 'utf8');
  assert.ok(
    src.includes(`' + ${JSON.stringify(INSTALL_FIX_HINT)});`),
    'the fix-hint line must be embedded via JSON.stringify concatenation, not raw ${...} interpolation into a single-quoted string'
  );
  const check = spawnSync(process.execPath, ['--check', shim], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);

    const result = spawnSync(process.execPath, [shim, 'help'], {
    encoding: 'utf8',
    env: { ...process.env, COPILOT_HOME: copilotHome },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /E_NO_RUNTIME/);
  assert.match(result.stderr, /ae install/);
});

test('resolve finds monorepo harness bin', () => {
  const repoRoot = path.resolve(packageRoot, '../..');
  const result = runHarness(['resolve', '--workspace', repoRoot, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.ok(body.bin);
  assert.ok(body.agentCommand);
});

test('init-repo creates harness runner', () => {
  const workspace = tempDir('harness-workspace-');
  const copilotHome = tempDir('harness-copilot-home-');
  const harnessHome = tempDir('harness-home-');
  const result = runHarness(['init-repo', '--shared', '--workspace', workspace, '--copilot-home', copilotHome], {
    env: { HARNESS_HOME: harnessHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(workspace, '.harness', 'run.mjs')), false);
  assert.ok(fs.existsSync(path.join(workspace, '.ae-project', 'checks.yaml')));
  assert.ok(fs.existsSync(path.join(workspace, '.ae-project', 'policy.yaml')));
});

test('ae --version and -V print the package version and exit 0', () => {
  const expected = JSON.parse(
    fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
  ).version;
  for (const flag of ['--version', '-V']) {
    const res = runHarness([flag]);
    assert.equal(res.status, 0, `${flag}: ${res.stderr}`);
    assert.equal(res.stdout.trim(), expected, `${flag} prints the package version`);
  }
});

test('-v still means --verbose, never version', () => {
  const workspace = tempDir('vflag-ws-');
  const copilotHome = tempDir('vflag-home-');
  const res = runHarness(['status', '-v', '--workspace', workspace, '--copilot-home', copilotHome]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /home/, '-v runs status verbosely rather than printing a bare version');
});

test('doctor H9 detects a harness installed but never hydrated by upgrade', () => {
  const workspace = tempDir('lockdrift-ws-');
  const copilotHome = tempDir('lockdrift-home-');
  const h9 = () => {
    const res = runHarness(['doctor', '--workspace', workspace, '--copilot-home', copilotHome, '--json']);
    return JSON.parse(res.stdout).checks.find((c) => c.id === 'H9');
  };

  assert.equal(runHarness(['upgrade', '--workspace', workspace, '--copilot-home', copilotHome, '--target', 'cli']).status, 0);
  assert.equal(h9().pass, true, 'a freshly upgraded home is current');

  const lockPath = path.join(copilotHome, '.harness-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  fs.writeFileSync(lockPath, JSON.stringify({ ...lock, version: '0.0.1-old' }));
  const drifted = h9();
  assert.equal(drifted.pass, false, 'a home hydrated by an older harness is not current');
  assert.match(drifted.hint, /run: ae upgrade/);
});

test('Java and AWS migration primitive plans explicitly compare the installed domain skills', () => {
  const workspace = tempDir('harness-workspace-');
  const withoutDomainComparison = primitiveAnalysis
    .replace('Existing /java skill', 'Java guidance')
    .replace('Existing /aws skill', 'AWS guidance');
  let plan = writeVersionedPlan(workspace, {
    impacted: ['packages/ae/corpus/skills/example/SKILL.md'],
    skillsUsed: ['engineer', 'create-primitive'],
    technicalNotes: withoutDomainComparison,
    intent: 'Create a Java and AWS upgrade migration skill',
  });
  let result = runHarness(['gate', '--plan', plan, '--workspace', workspace, '--json']);
  assert.equal(result.status, 1, result.stderr);
  let body = JSON.parse(result.stdout);
  assert.equal(body.checks.find((check) => check.id === 'PR8')?.pass, false);
  assert.match(body.nextTools.join('\n'), /create-primitive\/SKILL\.md/i);

  plan = writeVersionedPlan(workspace, {
    impacted: ['packages/ae/corpus/skills/example/SKILL.md'],
    skillsUsed: ['engineer', 'create-primitive'],
    technicalNotes: primitiveAnalysis,
    intent: 'Create a Java and AWS upgrade migration skill',
  });
  result = runHarness(['gate', '--plan', plan, '--workspace', workspace, '--json']);
  assert.equal(result.status, 0, result.stderr);
  body = JSON.parse(result.stdout);
  assert.equal(body.checks.find((check) => check.id === 'PR8')?.pass, true);
});

test('upgrade purges retired prompt wrappers and single-entry retirements from hydrated homes', async () => {
  const { loadRetired, applyRetired } = await import('../lib/sync.mjs');
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const retired = loadRetired(pkgRoot);
  for (const expected of ['prompts', 'skills/btw', 'skills/start', 'skills/work-on-task', 'agents/pipeline-navigator.agent.md']) {
    assert.ok(retired.includes(expected), `retired.json missing ${expected}`);
  }

  // Old hydrated home: wrappers + retired skill + retired agent present and lock-tracked.
  const home = tempDir('harness-old-home-');
  const oldFiles = ['prompts/engineer.prompt.md', 'skills/btw/SKILL.md', 'agents/pipeline-navigator.agent.md'];
  for (const rel of oldFiles) {
    const full = path.join(home, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'legacy\n');
  }
  const userPrompt = path.join(home, 'prompts', 'user-owned.prompt.md');
  fs.writeFileSync(userPrompt, 'keep me\n');
  // Real pre-0.5 locks recorded shipped leaves, not their parent directories.
  const previousLock = { files: oldFiles };
  const stats = applyRetired(home, retired, previousLock, {}, () => {});
  assert.ok(stats.removed >= 3, `expected purge, removed=${stats.removed}`);
  assert.equal(fs.existsSync(path.join(home, 'prompts', 'engineer.prompt.md')), false, 'lock-tracked wrapper must be purged');
  assert.equal(fs.readFileSync(userPrompt, 'utf8'), 'keep me\n', 'untracked content under a directory tombstone must survive');
  assert.equal(fs.existsSync(path.join(home, 'skills', 'btw')), false);
  assert.equal(fs.existsSync(path.join(home, 'agents', 'pipeline-navigator.agent.md')), false);
});

test('applyRetired does not wipe untracked siblings when the lock named the directory tombstone', () => {
  const home = tempDir('retired-dir-lock-');
  fs.mkdirSync(path.join(home, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'prompts', 'engineer.prompt.md'), 'legacy\n');
  fs.writeFileSync(path.join(home, 'prompts', 'user-owned.prompt.md'), 'keep me\n');
  const stats = applyRetired(home, ['prompts'], { files: ['prompts'] }, {}, () => {});
  assert.equal(stats.removed, 0);
  assert.equal(fs.readFileSync(path.join(home, 'prompts', 'user-owned.prompt.md'), 'utf8'), 'keep me\n');
  assert.equal(fs.existsSync(path.join(home, 'prompts', 'engineer.prompt.md')), true);
});
