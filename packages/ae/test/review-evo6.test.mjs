import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readReviewRecord } from '../lib/review.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function fixture(t, { exitCode = 0 } = {}) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-rev-evo6-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot-home');
  fs.mkdirSync(path.join(workspace, '.ae-project'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'tests'), { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });

  const git = args => {
    const r = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(workspace, 'src', 'flags.py'), 'def is_enabled(v):\n    return v == "1"\n');
  fs.writeFileSync(path.join(workspace, 'src', 'unrelated.py'), 'def nope():\n    return 0\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'test_flags.py'), 'def test_is_enabled():\n    assert True\n');
  fs.writeFileSync(path.join(workspace, 'tests', 'test_unrelated.py'), 'def test_nope():\n    assert True\n');
  fs.writeFileSync(
    path.join(workspace, '.ae-project', 'checks.yaml'),
    `version: 1\nchecks:\n  repo-check:\n    command: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(`process.exit(${exitCode})`)}]\n    timeout_seconds: 30\n    proof: behavior\n`,
  );
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  const env = { ...process.env, HOME: root, HARNESS_HOME: home };
  const ae = (args, input) => spawnSync(process.execPath, [binPath, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env,
    ...(input !== undefined ? { input: typeof input === 'string' ? input : JSON.stringify(input) } : {}),
  });
  const trust = ae(['trust', 'approve', '--workspace', workspace, '--ae-home', home, '--copilot-home', copilotHome, '--json']);
  assert.equal(trust.status, 0, trust.stderr || trust.stdout);
  return { root, workspace, home, copilotHome, git, ae };
}

function createStartedPlan(f) {
  const res = f.ae(['plan-new', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--file', '-', '--start', '--compact', '--json'], {
    version: 1,
    format: 'short',
    slug: 'flags-fix',
    goal: 'Handle env flags cleanly',
    acceptance: ['Handles truthy/falsy variants'],
    constraints: ['Minimal diff'],
    scope: ['src/flags.py'],
    check: 'repo-check',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.gate.pass, true);
  assert.ok(parsed.path, 'plan-new --compact should return path');
  return parsed.path;
}

function fillTemplate(template, existingTest) {
  const out = structuredClone(template);
  for (const r of out.results) {
    r.status = 'completed';
    if (Array.isArray(r.flow_ledger)) {
      if (r.not_applicable) r.not_applicable = [...negativeClasses];
      r.flow_ledger = r.flow_ledger.map(row => ({
        ...row,
        entry: 'is_enabled',
        ...(row.flow_class === 'positive'
          ? {
              input: 'os.environ=true',
              path: ['src/flags.py:1'],
              expected: 'True',
              observed: 'True',
              verdict: existingTest ? 'pass' : 'gap',
              test: existingTest ? `${existingTest}: test_is_enabled` : null,
              finding: null,
            }
          : {}),
      }));
    }
  }
  return out;
}

const negativeClasses = ['malformed-input', 'boundary', 'dependency-failure', 'concurrency', 'old-state', 'abuse', 'cross-boundary'];

test('tracked short plans show pending work before finish and never infer progress from edits', t => {
  const f = fixture(t);
  const home = ['--ae-home', f.home, '--copilot-home', f.copilotHome];
  const begin = f.ae(['begin', '--file', '-', ...home], {
    version: 1, format: 'short', goal: 'Handle env flags', acceptance: ['Recognize true'],
    constraints: ['Keep existing flags'], scope: ['src/flags.py'], check: 'repo-check',
    phases: [{ title: 'Flags', tasks: ['Recognize true', 'Exercise both inputs'] }],
  });
  assert.equal(begin.status, 0, begin.stderr + begin.stdout);
  const created = JSON.parse(begin.stdout);
  assert.deepEqual(created.pendingTasks.ids, ['P1T1', 'P1T2']);
  assert.match(created.nextAction, /progress/);
  const args = ['--plan', created.path, ...home];
  const review = () => JSON.parse(f.ae(['review', ...args]).stdout);
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def is_enabled(v):\n    return v in ("true", "1")\n');
  const packet = review();
  assert.deepEqual(packet.pendingTasks, created.pendingTasks);
  assert.match(packet.nextAction, /ae_plan_update/);
  const decision = fillTemplate(packet.assembleTemplate, 'tests/test_flags.py');
  decision.learning_decision = { operation: 'flags', decision: 'no-learning', rationale: 'Local rule' };
  const finish = () => f.ae(['finish', ...args, '--file', '-'], decision);
  const incomplete = finish();
  assert.notEqual(incomplete.status, 0);
  assert.deepEqual(JSON.parse(incomplete.stdout).pendingTasks, created.pendingTasks);
  const progress = (id, expect, tasks) => f.ae(['plan-update', ...args, '--file', '-', '--json', '--compact'],
    { action: 'progress', version: 1, id, expect, progress: { tasks } });
  const partial = progress('implemented', created.revision, ['P1T1']);
  assert.equal(partial.status, 0, partial.stderr + partial.stdout);
  const value = JSON.parse(partial.stdout);
  assert.ok(partial.stdout.length < 1500);
  assert.deepEqual(value.pendingTasks.ids, ['P1T2']);
  assert.equal(value.pendingTasks.expect, value.revision);
  assert.notEqual(progress('stale', created.revision, ['P1T2']).status, 0);
  assert.deepEqual(review().pendingTasks, value.pendingTasks);
  const completed = progress('tested', value.revision, ['P1T2']);
  assert.equal(completed.status, 0, completed.stderr + completed.stdout);
  const ready = review();
  assert.equal(ready.pendingTasks, undefined);
  assert.match(ready.nextAction, /ae_finish/);
  const replay = JSON.parse(progress('implemented', created.revision, ['P1T1']).stdout);
  assert.equal(replay.current, false);
  assert.equal(replay.pendingTasks, undefined);
  decision.packet = ready.assembleTemplate.packet;
  const done = finish();
  assert.equal(done.status, 0, done.stderr + done.stdout);
  assert.equal(JSON.parse(done.stdout).terminal, true);
});

test('begin and review scale evidence to risk without changing the required checks', t => {
  const f = fixture(t);
  const begin = text => {
    const res = f.ae(['begin', '--query', text, '--ae-home', f.home, '--copilot-home', f.copilotHome]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.deepEqual(data.checkReadiness.checks, ['repo-check']);
    return data.guidance.kind;
  };
  assert.equal(begin('Correct a typo in README.md'), 'prose');
  assert.equal(begin('Fix the local parser'), 'focused');
  assert.equal(begin('Change a public API used by several clients'), 'shared');
  assert.equal(begin('Redesign module boundaries'), 'architecture');
  assert.equal(begin('Avoid duplicate payments on retry'), 'consequential');
  assert.equal(begin('Extract material claims from source documents'), 'sources');
  createStartedPlan(f);
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def retry_payment():\n    return charge()\n');
  const review = JSON.parse(f.ae(['review', '--ae-home', f.home, '--copilot-home', f.copilotHome]).stdout);
  assert.equal(review.guidance.kind, 'consequential');
  assert.equal(review.flowLedgerRequired, true);
  assert.ok(review.required.includes('spec-flow-analyzer'));
});

test('guided review accounts for each negative class and binds a unique current packet', t => {
  const f = fixture(t);
  const plan = createStartedPlan(f);
  const args = ['--plan', plan, '--ae-home', f.home, '--copilot-home', f.copilotHome];
  const file = path.join(f.workspace, 'src/flags.py');
  const review = () => JSON.parse(f.ae(['review', ...args]).stdout);
  const finish = input => f.ae(['finish', ...args, '--file', '-'], input);
  const first = 'def is_enabled(v):\n    return v in ("true", "1")\n';
  fs.writeFileSync(file, first);
  const packet = review();
  assert.equal(packet.pendingTasks, undefined);
  assert.deepEqual(packet.changedLines, ['src/flags.py:2']);
  assert.equal(packet.assembleTemplate.packet, packet.id.slice(0, 16));
  const row = packet.assembleTemplate.results.find(r => r.flow_ledger);
  assert.equal(row.flow_ledger.length, 1);
  assert.deepEqual(row.not_applicable, []);
  assert.deepEqual(packet.flowClasses, ['positive', ...negativeClasses]);
  assert.match(packet.flowLedgerRules, /no ranges/);
  assert.match(packet.flowLedgerRules, /same entry/);
  assert.match(packet.flowLedgerRules, /all 8/);
  assert.match(packet.flowLedgerRules, /tests\/test_flags\.py/);
  assert.match(packet.nextAction, /ae finish --file -/);
  const lesson = packet.assembleTemplate.learning_decision;
  assert.match(lesson.operation, /^[a-z0-9-]+$/);
  assert.match(lesson.decision, /publish/);
  assert.match(lesson.decision, /no-learning/);
  assert.equal(lesson.rationale, '');
  const input = { ...fillTemplate(packet.assembleTemplate, packet.relatedTests[0]),
    learning_decision: { operation: 'skip', decision: 'no-learning', rationale: 'Covered by the specification' } };
  const flow = input.results.find(r => r.flow_ledger);
  flow.not_applicable = negativeClasses.slice(1);
  const incomplete = finish(input);
  assert.notEqual(incomplete.status, 0);
  assert.match(JSON.parse(incomplete.stdout).nextAction, /ae finish --file -/);
  assert.match(incomplete.stdout, /missing flow classes: malformed-input/);
  for (const bad of ['all', ['extra'], ['positive'], ['boundary', 'boundary'], ['abuse: '], [{ flow_class: 'boundary', reason: 'No input', verdict: 'pass' }]]) {
    flow.not_applicable = bad;
    assert.notEqual(finish(input).status, 0);
  }
  flow.not_applicable = negativeClasses;
  for (const id of ['latest', packet.id.slice(0, 8), 'f'.repeat(16)]) {
    assert.notEqual(finish({ ...input, packet: id }).status, 0);
  }
  flow.flow_ledger.push({ ...flow.flow_ledger[0], flow_class: 'boundary' });
  assert.notEqual(finish(input).status, 0);
  flow.not_applicable = [
    'malformed-input: The caller validates input.',
    { flow_class: 'concurrency', reason: 'This is a pure function.' },
    'dependency-failure', 'old-state', 'abuse', 'cross-boundary',
  ];
  flow.flow_ledger[1].entry = 'another_function';
  assert.notEqual(finish(input).status, 0, 'one set of exclusions cannot cover multiple entries');
  delete flow.flow_ledger[1].entry;
  flow.flow_ledger[1].input = 'empty flag';
  fs.writeFileSync(file, first + '# changed\n');
  const second = review();
  assert.notEqual(second.id, packet.id);
  assert.notEqual(finish(input).status, 0);
  fs.writeFileSync(file, first);
  assert.equal(review().id, packet.id);
  const done = finish(input);
  assert.equal(done.status, 0, done.stderr || done.stdout);
  assert.equal(JSON.parse(done.stdout).terminal, true);
  const record = readReviewRecord(f.workspace, JSON.parse(done.stdout).recordPath, { home: f.home });
  assert.equal(record.flow_ledger.length, 8);
  assert.equal(record.flow_ledger.find(row => row.flow_class === 'boundary').entry, 'is_enabled');
  assert.equal(record.flow_ledger.find(r => r.flow_class === 'concurrency').observed, 'This is a pure function.');
  assert.equal(record.flow_ledger.find(r => r.flow_class === 'malformed-input').observed, 'The caller validates input.');
  const replay = finish({ ...input, packet: packet.id });
  assert.equal(replay.status, 0, replay.stderr || replay.stdout);
  assert.equal(JSON.parse(replay.stdout).completed.completion, JSON.parse(done.stdout).completed.completion);
});

test('guided review surfaces out-of-plan edits before asking for completed results', t => {
  const f = fixture(t);
  createStartedPlan(f);
  fs.writeFileSync(path.join(f.workspace, 'src/unrelated.py'), 'raise RuntimeError()\n');
  const res = f.ae(['review', '--ae-home', f.home, '--copilot-home', f.copilotHome]);
  assert.equal(res.status, 0, res.stderr);
  const packet = JSON.parse(res.stdout);
  assert.deepEqual(packet.scopeViolations, ['src/unrelated.py']);
  assert.match(packet.nextAction, /scope.*amendment.*ae review/);
  assert.doesNotMatch(packet.nextAction, /ae finish/);
});

test('inconclusive guided verification identifies an unavailable check without blaming the patch', t => {
  const f = fixture(t);
  createStartedPlan(f);
  const args = ['--ae-home', f.home, '--copilot-home', f.copilotHome];
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def is_enabled(v):\n    return v == "true"\n');
  const packet = JSON.parse(f.ae(['review', ...args]).stdout);
  const input = { ...fillTemplate(packet.assembleTemplate, packet.relatedTests[0]),
    learning_decision: { operation: 'skip', decision: 'no-learning', rationale: 'Local rule' } };
  fs.mkdirSync(path.join(f.copilotHome, 'harness'), { recursive: true });
  const config = path.join(f.copilotHome, 'harness/config.yaml');
  fs.writeFileSync(config, '"exec.bash_enabled": invalid\n');
  const result = f.ae(['finish', ...args, '--file', '-'], input);
  assert.notEqual(result.status, 0);
  const blocked = JSON.parse(result.stdout);
  assert.equal(blocked.verify.outcome, 'inconclusive');
  assert.deepEqual(blocked.verify.failedChecks, []);
  assert.equal(blocked.verify.blockedChecks[0].id, 'repo-check');
  assert.equal(blocked.verify.blockedChecks[0].status, 'unavailable');
  assert.match(blocked.verify.blockedChecks[0].message, /configuration/);
  assert.match(blocked.nextAction, /ae config validate/);
  assert.equal(blocked.verify.nextAction, blocked.nextAction);
  assert.equal(blocked.completed, undefined);
  assert.equal(blocked.compound, undefined);
  fs.unlinkSync(config);
  const retried = f.ae(['finish', ...args, '--file', '-'], input);
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.equal(JSON.parse(retried.stdout).terminal, true);
});

test('failed guided verification returns the relevant recovery without a second verify command', t => {
  const f = fixture(t, { exitCode: 1 });
  createStartedPlan(f);
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def is_enabled(v):\n    return bool(v)\n');
  const args = ['--ae-home', f.home, '--copilot-home', f.copilotHome];
  const packet = JSON.parse(f.ae(['review', ...args]).stdout);
  const input = { ...fillTemplate(packet.assembleTemplate, packet.relatedTests[0]),
    learning_decision: { operation: 'skip', decision: 'no-learning', rationale: 'Trivial change' } };
  const result = f.ae(['finish', ...args, '--file', '-'], input);
  assert.notEqual(result.status, 0);
  const r = JSON.parse(result.stdout);
  assert.equal(r.verify.outcome, 'failed');
  assert.match(r.nextAction, /ae review.*ae finish --file -/);
  assert.doesNotMatch(r.nextAction, /ae verify|ae review assemble/);
  assert.equal(r.verify.nextAction, r.nextAction);
  assert.notEqual(r.terminal, true);
});

test('review help distinguishes the active plan from explicit standalone preparation', t => {
  const f = fixture(t);
  const opts = ['--ae-home', f.home, '--copilot-home', f.copilotHome];
  const help = f.ae(['help', 'review']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /active plan/i);
  assert.match(help.stdout, /ae review prepare.*standalone|standalone.*ae review prepare/i);

  const guided = f.ae(['review', ...opts]);
  assert.equal(guided.status, 2);
  assert.match(guided.stderr + guided.stdout, /ae review prepare/);
  const standalone = f.ae(['review', 'prepare', '--json', ...opts]);
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.equal(JSON.parse(standalone.stdout).plan, null);
  const finish = f.ae(['finish', '--file', '-', ...opts], {});
  assert.equal(finish.status, 2);
  assert.doesNotMatch(finish.stderr + finish.stdout, /ae review prepare/);
});

test('begin, review and finish manage the active plan without bypassing its gate or review packet', t => {
  const f = fixture(t);
  const call = (args, input) => f.ae([...args, '--ae-home', f.home, '--copilot-home', f.copilotHome], input);
  const success = res => {
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const start = success(call(['begin', '--query', 'Handle environment flags in flags.py']));
  assert.equal(start.step, 'orient');
  assert.equal(start.trust.trusted, true);
  assert.deepEqual(start.checkReadiness.checks, ['repo-check']);
  assert.ok(start.sources.includes('src/flags.py'));
  assert.ok(start.tests.includes('tests/test_flags.py'));
  assert.match(start.nextAction, /ae begin --file -/);
  assert.notEqual(call(['begin', '--query', 'x', '--file', '-'], {}).status, 0);
  assert.notEqual(call(['review']).status, 0);
  assert.notEqual(call(['finish', '--file', '-'], {}).status, 0);
  const started = success(call(['begin', '--file', '-'], {
    version: 1, format: 'short', slug: 'env-flags', goal: 'Handle environment flags',
    acceptance: ['Accept true'], constraints: ['Keep existing behavior'], scope: ['src/flags.py'], check: 'repo-check',
  }));
  assert.equal(started.step, 'implement');
  assert.equal(started.gate.pass, true);
  assert.ok(started.path);
  assert.match(started.nextAction, /ae review/);
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def is_enabled(v):\n    return v in ("true", "1")\n');
  const review = success(call(['review']));
  assert.equal(review.plan, started.path);
  assert.deepEqual(review.changedFiles, ['src/flags.py']);
  assert.match(review.nextAction, /ae finish --file -/);
  const learning_decision = { operation: 'learn', decision: 'no-learning', rationale: 'Routine flag update' };
  const finish = input => call(['finish', '--file', '-'], input);
  assert.notEqual(finish(review.assembleTemplate).status, 0);
  assert.notEqual(finish({ ...review.assembleTemplate, learning_decision }).status, 0);
  const input = { ...fillTemplate(review.assembleTemplate, review.relatedTests[0]), learning_decision };
  assert.notEqual(finish({ ...input, packet: 'f'.repeat(64) }).status, 0);
  const receipt = success(finish(input));
  assert.equal(receipt.terminal, true);
  assert.equal(receipt.verify.outcome, 'passed');
  assert.equal(receipt.completed.ok, true);
  assert.equal(success(finish(input)).completed.completion, receipt.completed.completion);
});

test('begin returns a failed gate without granting implementation on an untrusted command', t => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.workspace, '.ae-project', 'checks.yaml'), '\n# changed\n');
  const res = f.ae(['begin', '--ae-home', f.home, '--copilot-home', f.copilotHome, '--file', '-'], {
    version: 1, format: 'short', slug: 'env-flags', goal: 'Handle flags', acceptance: ['Accept true'],
    constraints: ['Keep existing behavior'], scope: ['src/flags.py'], check: 'repo-check',
  });
  assert.equal(res.status, 1, res.stdout || res.stderr);
  assert.equal(JSON.parse(res.stdout).gate.pass, false);
});

test('begin and review surface a discriminating example only when relevant to the decision', t => {
  const f = fixture(t);
  const command = args => JSON.parse(f.ae([...args, '--ae-home', f.home, '--copilot-home', f.copilotHome]).stdout);
  const orient = query => command(['begin', '--query', query]);
  assert.equal(orient('Fix a spelling error in README').challenge, undefined);
  const selection = orient('Choose the closest matching option when two candidates compete').challenge;
  assert.equal(selection.kind, 'selection');
  assert.match(selection.question, /opposite|different/);
  assert.match(selection.question, /tie/i);
  assert.equal(orient('Retry a failed write after a timeout').challenge.kind, 'recovery');
  assert.equal(orient('Summarize material claims from the attached documents').challenge.kind, 'grounding');
  assert.equal(orient('Compute conversion rates and totals by audience').challenge.kind, 'calculation');
  assert.equal(orient('Update tie_breaker for equal results').challenge.kind, 'selection');
  assert.equal(orient('Change rankingPolicy behavior').challenge.kind, 'selection');
  assert.equal(orient('Review request_retry decisions').challenge.kind, 'recovery');
  createStartedPlan(f);
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def preferred(items):\n    return max(items, key=lambda item: item.priority)\n');
  const review = command(['review']);
  assert.equal(review.challenge.kind, 'selection');
  assert.equal(review.decisionAgent, undefined);
});

test('review prepare --compact surfaces relatedTests and evo6 diff-triggered probeHints', t => {
  const f = fixture(t);
  const plan = createStartedPlan(f);
  fs.writeFileSync(
    path.join(f.workspace, 'src', 'flags.py'),
    [
      'import os',
      'def is_enabled(v=None, retry=0, max_retries=3):',
      '    if v is None:',
      '        return None',
      '    if retry >= max_retries:',
      '        return False',
      '    raw = os.environ.get("FLAG_ENABLED", v)',
      '    return str(raw).lower() in ("1", "true")',
      '',
    ].join('\n'),
  );
  const res = f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--base', 'HEAD', '--compact', '--json']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const pkt = JSON.parse(res.stdout);
  assert.equal(pkt.relatedTests[0], 'tests/test_flags.py');
  assert.equal(pkt.existingTestFiles[0], 'tests/test_flags.py');
  const joined = pkt.probeHints.join('\n');
  assert.match(joined, /tests\/test_flags\.py/);
  assert.match(pkt.recommendedTestCmd, /pytest.*tests\/test_flags\.py/);
  assert.match(joined, /FULL related test file/);
  assert.match(joined, /Root-cause challenge/);
  assert.match(joined, /Flag-parsing check/);
  assert.match(joined, /Boundary check/);
});

test('evo7 plan-new --start --compact emits zero-friction nextAction and review prepare filters rubi_tests + triggers root-cause on __len__ workaround', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.workspace, 'sympy/integrals/rubi/rubi_tests/tests'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, 'sympy/integrals/rubi/rubi_tests/tests/test_flags.py'), 'def test_noise():\n    assert True\n');
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'class Box:\n    def __len__(self):\n        return 0\n');
  f.git(['add', '.']);
  f.git(['commit', '-qm', 'add box and rubi noise']);

  const createdRes = f.ae(['plan-new', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--file', '-', '--start', '--compact', '--json'], {
    version: 1,
    format: 'short',
    slug: 'evo7-next-action',
    goal: 'Fix Box.__len__',
    acceptance: ['len matches iter'],
    constraints: ['Minimal diff'],
    scope: ['src/flags.py'],
    check: 'repo-check',
  });
  assert.equal(createdRes.status, 0, createdRes.stderr || createdRes.stdout);
  const created = JSON.parse(createdRes.stdout);
  assert.match(created.nextAction || '', /ae review prepare/);
  assert.match(created.nextAction || '', /do NOT run standalone ae verify/i);

  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'class Box:\n    def __len__(self):\n        return sum(1 for _ in self)\n');
  const prepRes = f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', created.path, '--base', 'HEAD', '--compact', '--json']);
  assert.equal(prepRes.status, 0, prepRes.stderr || prepRes.stdout);
  const pkt = JSON.parse(prepRes.stdout);
  assert.ok(pkt.relatedTests.every(tf => !tf.includes('rubi_tests')));
  assert.match(pkt.recommendedTestCmd, /pytest tests\/test_flags\.py/);
  assert.match(pkt.probeHints.join('\n'), /Root-cause challenge/);
});

test('review assemble --verify --complete validates flags and completes plan atomically', t => {
  const f = fixture(t);
  const plan = createStartedPlan(f);
  fs.writeFileSync(
    path.join(f.workspace, 'src', 'flags.py'),
    'def is_enabled(v):\n    return str(v).strip().lower() in ("1", "true", "yes")\n',
  );
  const prepRes = f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--base', 'HEAD', '--compact', '--json']);
  assert.equal(prepRes.status, 0, prepRes.stderr || prepRes.stdout);
  const pkt = JSON.parse(prepRes.stdout);
  const filled = fillTemplate(pkt.assembleTemplate, pkt.relatedTests[0]);

  // Missing --verify must fail exit 2.
  const noVerify = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'trivial' },
  });
  assert.equal(noVerify.status, 2);

  // Missing learning_decision must fail exit 2.
  const noLd = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], filled);
  assert.equal(noLd.status, 2);

  const untouched = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...pkt.assembleTemplate,
    learning_decision: { operation: 'op-template', decision: 'no-learning', rationale: 'unchecked' },
  });
  assert.equal(untouched.status, 1, untouched.stdout);
  const blocked = JSON.parse(untouched.stdout);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.verify, undefined);
  assert.equal(blocked.completed, undefined);

  // Happy path completes review + verify + compound + plan complete in 1 call.
  const okRes = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'straightforward fix' },
  });
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
  const ok = JSON.parse(okRes.stdout);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.verify.outcome, 'passed');
  assert.equal(ok.compound.pass, true);
  assert.equal(ok.completed.ok, true);
});

test('completion retries preserve one receipt and never rerun checks or replace a decision', t => {
  const f = fixture(t);
  const plan = createStartedPlan(f);
  const common = ['--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--compact', '--json'];
  fs.writeFileSync(path.join(f.workspace, 'src/flags.py'), 'def is_enabled(v):\n    return v in ("true", "1")\n');
  const prepared = f.ae(['review', 'prepare', '--base', 'HEAD', ...common]);
  assert.equal(prepared.status, 0, prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const review = fillTemplate(packet.assembleTemplate, packet.relatedTests[0]);
  const learning = { operation: 'fix-flags', decision: 'no-learning', rationale: 'Local convention only' };
  const assemble = input => f.ae(['review', 'assemble', ...common, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--file', '-'], input);
  const compound = decision => f.ae(['compound', ...common, '--learning-decision', '-', '--complete'], decision);
  const input = { ...review, learning_decision: learning };
  const first = assemble(input);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const receipt = JSON.parse(first.stdout);
  const stored = () => fs.readdirSync(f.home, { recursive: true })
    .map(file => file.split(path.sep).join('/'))
    .filter(file => /(?:evidence|learning|completions|operations|reviews)\/.*\.json$/.test(file))
    .map(file => [file, fs.statSync(path.join(f.home, file)).mtimeMs]).sort();
  const before = stored();
  assert.ok(before.some(([file]) => file.includes('evidence/history/')));
  const retry = compound(learning);
  assert.equal(retry.status, 0, retry.stderr || retry.stdout);
  assert.equal(receipt.terminal, true);
  assert.equal(receipt.nextAction, null);
  assert.match(receipt.completed.completion, /^[a-f0-9]{64}$/);
  for (const replay of [retry, assemble(input)]) {
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    const result = JSON.parse(replay.stdout);
    assert.equal(result.terminal, true);
    assert.equal(result.completed.replayed, true);
    assert.equal(result.completed.completion, receipt.completed.completion);
    assert.equal(result.completed.revision, receipt.completed.revision);
  }
  assert.notEqual(compound({ ...learning, rationale: 'Different' }).status, 0);
  assert.notEqual(compound({ ...learning, operation: 'other' }).status, 0);
  const changed = structuredClone(input);
  changed.results[0].residual_risks = ['Unresolved issue'];
  assert.notEqual(assemble(changed).status, 0);
  assert.equal(compound(learning).status, 0);
  fs.appendFileSync(path.join(f.workspace, 'src/flags.py'), '\n');
  assert.notEqual(compound(learning).status, 0);
  assert.notEqual(assemble(input).status, 0);
  assert.deepEqual(stored(), before);
});

test('review assemble --verify --complete refuses compound/complete when verify fails', t => {
  const f = fixture(t, { exitCode: 1 });
  const plan = createStartedPlan(f);
  fs.writeFileSync(
    path.join(f.workspace, 'src', 'flags.py'),
    'def is_enabled(v):\n    return False\n',
  );
  const prepRes = f.ae(['review', 'prepare', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--base', 'HEAD', '--compact', '--json']);
  assert.equal(prepRes.status, 0, prepRes.stderr || prepRes.stdout);
  const pkt = JSON.parse(prepRes.stdout);
  const filled = fillTemplate(pkt.assembleTemplate, pkt.relatedTests[0]);

  const failRes = f.ae(['review', 'assemble', '--workspace', f.workspace, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--plan', plan, '--packet', 'latest', '--base', 'HEAD', '--verify', '--complete', '--compact', '--file', '-', '--json'], {
    ...filled,
    learning_decision: { operation: 'op-c1', decision: 'no-learning', rationale: 'should not run' },
  });
  assert.equal(failRes.status, 1);
  const fail = JSON.parse(failRes.stdout);
  assert.equal(fail.status, 'ok');
  assert.notEqual(fail.verify.outcome, 'passed');
  assert.equal(fail.compound, undefined);
  assert.equal(fail.completed, undefined);
});
