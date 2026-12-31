import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkoutRuntimeDir, projectStoreDir } from '../lib/project-layout.mjs';
import { loadPlan } from '../lib/plan-parse.mjs';
import { validateReview, reviewReadinessEvidence, recordHash, currentReviewScope, nativeReviewPacketBinding, prepareReview, assembleReview } from '../lib/review.mjs';
import { validateReviewTour } from '../lib/review-tour.mjs';
import { reviewHash, packetCoversMandatoryReviewers, reviewBudget, discoverReviewChecks } from '../lib/review-preparation.mjs';
import { proofPrerequisites } from '../lib/completion.mjs';
import { reviewCoverageFacts } from '../lib/report-facts.mjs';
import { configureDiscovery, discoveryPolicy } from '../lib/capability-catalog.mjs';
import { harnessControlCommand } from '../corpus/hooks/lib/tool-payload.mjs';
import { initGit, writeVersionedPlan } from './helpers/cli-fixtures.mjs';
import { approveProject } from '../lib/trust.mjs';
import { runHarness } from './helpers/index.mjs';
import { proofPolicyDigest } from '../lib/evidence.mjs';
import { observeNativeSpecialist } from '../lib/native-specialist-observation.mjs';
import { writeSession } from '../lib/session.mjs';
import { decisionPolicyFromDiscovery } from '../lib/decision-agent.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLOW_CLASSES = ['positive', 'malformed-input', 'boundary', 'dependency-failure', 'concurrency', 'old-state', 'abuse', 'cross-boundary'];
const ledger = () => FLOW_CLASSES.map(flow_class => ({ flow_class, entry: 'value export', input: `${flow_class} input`, path: ['src/example.js:1'], expected: 'Export the value', observed: 'Exports the value', verdict: 'gap', test: null }));
const clean = reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) });

function fixture(t, { configured = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  if (configured) {
    fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
    configureDiscovery({ workspace, home, copilotHome, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  }
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepare = () => {
    const result = cli('prepare', '--plan', plan, '--base', 'HEAD');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const assemble = packet => {
    const file = path.join(dir, 'results.json');
    fs.writeFileSync(file, JSON.stringify({ packet: packet.id, results: packet.required.map(clean) }));
    return cli('assemble', '--plan', plan, '--packet', packet.id, '--file', file);
  };
  return { dir, workspace, home, copilotHome, plan, cli, prepare, assemble };
}

function tourInput(packet) {
  const source = { path: 'src/example.js', line: 1, symbol: 'run' };
  return {
    schema: 1,
    packet: packet.id,
    purpose: 'Return the stored value',
    before: 'The value was missing.',
    after: 'The function returns the stored value.',
    context: {
      summary: 'The request reads the exported value.',
      components: [
        { id: 'request', label: 'Request', role: 'changed', source },
        { id: 'store', label: 'Store', role: 'context', source },
      ],
      edges: [{ from: 'request', to: 'store', claim: 'Reads the stored value', kind: 'observed', evidence: [source] }],
    },
    readingOrder: [{ step: 'Read the exported function.', component: 'request', code: [source] }],
    verification: [{ claim: 'The exported function returns the stored value.', refs: [source] }],
    risks: [],
    questions: ['Is the returned value the intended contract?'],
  };
}

test('Unicode paths remain bound to tracked and untracked review sources', t => {
  const f = fixture(t);
  git(f.workspace, ['config', 'core.quotePath', 'true']);
  const tracked = 'src/café.js', untracked = 'src/日本語.js';
  fs.writeFileSync(path.join(f.workspace, tracked), 'original\n');
  git(f.workspace, ['add', tracked]);
  git(f.workspace, ['commit', '-qm', 'add source']);
  for (const rel of [tracked, untracked]) fs.writeFileSync(path.join(f.workspace, rel), 'changed\n');
  const packet = f.prepare();
  for (const rel of [tracked, untracked]) {
    assert.ok(packet.scope.changedFiles.includes(rel), JSON.stringify(packet.scope.changedFiles));
    assert.equal(packet.preparation.refs.find(ref => ref.path === rel)?.state, 'regular');
  }
  const file = path.join(f.dir, 'tour.json');
  const input = tourInput(packet);
  input.readingOrder[0].code.push({ path: tracked, line: 1 });
  fs.writeFileSync(file, JSON.stringify(input));
  const omitted = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.match(omitted.stderr + omitted.stdout, /reading order omits/);
  input.readingOrder[0].code.push({ path: untracked, line: 1 });
  fs.writeFileSync(file, JSON.stringify(input));
  assert.equal(f.cli('tour', '--packet', packet.id, '--file', file).status, 0);
  for (const rel of [tracked, untracked]) {
    fs.writeFileSync(path.join(f.workspace, rel), 'new revision\n');
    assert.equal(f.assemble(packet).status, 2);
    assert.equal(f.cli('tour', '--packet', packet.id, '--file', file).status, 2);
    fs.writeFileSync(path.join(f.workspace, rel), 'changed\n');
  }
});

test('selected document tour must cover every selected product document', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.workspace, 'spec.md'), 'Spec\n');
  const prepared = f.cli('prepare', '--domain', 'document', '--file', 'spec.md');
  assert.equal(prepared.status, 0, prepared.stderr);
  const packet = JSON.parse(prepared.stdout);
  const input = tourInput(packet);
  const file = path.join(f.dir, 'tour.json');
  const run = () => {
    fs.writeFileSync(file, JSON.stringify(input));
    return f.cli('tour', '--packet', packet.id, '--file', file);
  };
  assert.equal(run().status, 2);
  input.context.components[0].source = { path: 'spec.md', line: 1 };
  const omitted = run();
  assert.match(omitted.stderr + omitted.stdout, /reading order omits/);
  input.readingOrder[0].code.push(input.context.components[0].source);
  assert.equal(run().status, 0);
});

test('a changed tour component must refer to a reviewed change', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const input = tourInput(packet);
  input.context.components[0].source = { path: '.gitignore', line: 1 };
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(input));
  assert.equal(f.cli('tour', '--packet', packet.id, '--file', file).status, 2);
});

test('CLI: review tour is a recognized verb and missing --file exits 2', t => {
  const f = fixture(t);
  const bare = f.cli('tour');
  assert.equal(bare.status, 2, bare.stderr + bare.stdout);
  assert.doesNotMatch(`${bare.stderr}${bare.stdout}`, /review requires prepare or assemble/);
  const packet = f.prepare();
  const missing = f.cli('tour', '--plan', f.plan, '--packet', packet.id);
  assert.equal(missing.status, 2, missing.stderr + missing.stdout);
  assert.match(`${missing.stderr}${missing.stdout}`, /--file|file/i);
});

test('CLI: authored review tour writes Mermaid markdown under checkout runtime', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const result = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const tour = JSON.parse(result.stdout);
  assert.equal(tour.packet, packet.id);
  assert.match(tour.markdownPath, /^reviews\/tours\/[a-f0-9]{64}\/tour\.md$/);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const markdown = fs.readFileSync(path.join(runtime, tour.markdownPath), 'utf8');
  assert.match(markdown, /```mermaid/);
  assert.match(markdown, /src\/example\.js#L1/);
  assert.equal(fs.existsSync(path.join(f.workspace, '.harness/reviews/tours')), false);
  assert.equal(tour.svgPath, undefined);
  assert.equal(fs.existsSync(path.join(runtime, path.dirname(tour.markdownPath), 'context.svg')), false);
});

test('source change stales the tour while validateReview stays independent of it', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const withoutTour = validateReview({ workspace: f.workspace, plan, copilotHome: f.copilotHome, home: f.home });
  assert.equal(withoutTour.pass, true, withoutTour.message);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const current = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(current.tour?.status, 'current');
  fs.writeFileSync(path.join(f.workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  const stale = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(stale.tour?.status, 'stale');
  assert.equal(validateReview({ workspace: f.workspace, plan, copilotHome: f.copilotHome, home: f.home }).pass, false);
});

test('configured catalog readiness reports tour status without a new tour failure', t => {
  const f = fixture(t, { configured: true });
  const packet = f.prepare();
  assert.equal(packet.adaptive?.independentReview, true);
  const readiness = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(readiness.tour?.status, 'missing');
  assert.equal(readiness.failures.some(message => /tour/i.test(message)), false);
  assert.ok(readiness.failures.some(message => /verify|verification/i.test(message)));
});

test('code-review human handoff names ae review tour and keeps the source-linked summary', () => {
  const skill = fs.readFileSync(path.join(packageRoot, 'corpus/skills/code-review/SKILL.md'), 'utf8');
  const schema = fs.readFileSync(path.join(packageRoot, 'corpus/skills/code-review/references/tour-schema.md'), 'utf8');
  assert.match(skill, /source-linked summary/i);
  assert.match(skill, /ae review tour --packet <id> --file - --json/);
  assert.match(skill, /Do not write the tour JSON to a product file/);
  assert.match(skill, /tour-schema\.md/);
  assert.match(schema, /ae review tour --packet <id> --file - --json/);
  assert.match(schema, /Do not write the tour JSON to a product file/);
});

test('documented review tour invocation without --plan authors a plan-bound packet', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const result = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).packet, packet.id);
});

test('CLI: review tour accepts the documented packet JSON on stdin', t => {
  const f = fixture(t);
  const packet = f.prepare();
  assert.equal(f.assemble(packet).status, 0);
  const result = spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', 'tour', '--packet', packet.id, '--file', '-', '--json', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home], {
    cwd: f.workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000, input: JSON.stringify(tourInput(packet)),
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).packet, packet.id);
  assert.equal(fs.existsSync(path.join(f.workspace, 'tour.json')), false);
  assert.equal(harnessControlCommand(['ae', 'review', 'tour', '--packet', packet.id, '--file', '-', '--json'], f.workspace), 'review');
});

test('review tour covers binary and bracketed changed files with file-level references', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.workspace, 'app/(auth)'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, 'src/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  fs.writeFileSync(path.join(f.workspace, 'app/(auth)/login.js'), 'export function login() { return 1; }\n');
  const packet = f.prepare();
  const source = { path: 'src/example.js', line: 1, symbol: 'run' };
  const binary = { path: 'src/logo.png' };
  const bracketed = { path: 'app/(auth)/login.js', line: 1, symbol: 'login' };
  const input = tourInput(packet);
  input.context.components.push(
    { id: 'logo', label: 'Logo', role: 'changed', source: binary },
    { id: 'login', label: 'Login', role: 'changed', source: bracketed },
  );
  input.readingOrder.push(
    { step: 'Read the logo asset.', component: 'logo', code: [binary] },
    { step: 'Read the login route.', component: 'login', code: [bracketed] },
  );
  input.verification.push({ claim: 'The logo bytes are present.', refs: [binary] });
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(input));
  const result = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const tour = JSON.parse(result.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const markdown = fs.readFileSync(path.join(runtime, tour.markdownPath), 'utf8');
  assert.match(markdown, /src\/logo\.png/);
  assert.match(markdown, /app\/%28auth%29\/login\.js#L1/);
});

test('review tour sanitizes mermaid labels and rejects malformed verification as usage', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  const labeled = tourInput(packet);
  labeled.context.components[0].label = 'Request ```html <script>';
  fs.writeFileSync(file, JSON.stringify(labeled));
  const authored = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const markdown = fs.readFileSync(path.join(runtime, JSON.parse(authored.stdout).markdownPath), 'utf8');
  const fence = markdown.split('```mermaid\n')[1].split('\n```')[0];
  assert.equal(fence.includes('```'), false);
  const malformed = tourInput(packet);
  malformed.verification = [null];
  fs.writeFileSync(file, JSON.stringify(malformed));
  const rejected = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(rejected.status, 2, rejected.stderr + rejected.stdout);
  assert.match(rejected.stderr + rejected.stdout, /verification/i);
});

test('review readiness binds a compact tour identity and treats a tampered packet as stale', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const current = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(current.tour?.status, 'current');
  assert.equal(current.tour?.sources, undefined);
  assert.equal(current.binding.tour, undefined);
  const packetPath = path.join(checkoutRuntimeDir(f.workspace, { home: f.home }), 'reviews/packets', `${packet.id}.json`);
  const original = fs.readFileSync(packetPath);
  fs.writeFileSync(packetPath, original.toString('utf8').replace(packet.id, 'b'.repeat(64)));
  const tampered = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(tampered.tour?.status, 'stale');
});

test('hook classifies ae review tour as a control command', t => {
  const f = fixture(t);
  const packet = 'a'.repeat(64);
  assert.equal(harnessControlCommand(['ae', 'review', 'tour', '--packet', packet, '--file', 'tour.json', '--json'], f.workspace), 'review');
  assert.equal(harnessControlCommand(['ae', 'domain', 'review', 'tour', '--name', 'payments', '--plan', 'accepted.md', '--packet', packet, '--file', 'tour.json', '--json'], f.workspace), null);
});

test('review tour rejects missing, directory, workspace-root, and escaping-symlink file-level sources', t => {
  const cases = [
    { path: 'src/missing.bin' },
    { path: 'src/dir-as-file', setup: workspace => fs.mkdirSync(path.join(workspace, 'src/dir-as-file')) },
    { path: '.' },
    { path: 'src/escape.bin', beforeGit: (workspace, dir) => {
      const outside = path.join(dir, 'outside.bin');
      fs.writeFileSync(outside, Buffer.from([0x00, 0x01]));
      fs.symlinkSync(outside, path.join(workspace, 'src/escape.bin'), process.platform === 'win32' ? 'file' : undefined);
    } },
  ];
  for (const source of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-src-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const workspace = path.join(dir, 'product');
    const home = path.join(dir, 'home');
    const copilotHome = path.join(dir, 'copilot');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
    const plan = writeVersionedPlan(workspace);
    fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('required: []', 'required: [code-review]'));
    source.beforeGit?.(workspace, dir);
    initGit(workspace);
    fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
    source.setup?.(workspace);
    const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
    const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
    assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
    const packet = JSON.parse(prepared.stdout);
    const input = tourInput(packet);
    input.verification.push({ claim: 'The named product file is present.', refs: [{ path: source.path }] });
    const file = path.join(dir, 'tour.json');
    fs.writeFileSync(file, JSON.stringify(input));
    const result = cli('tour', '--packet', packet.id, '--file', file);
    assert.equal(result.status, 2, `${source.path}: ${result.stderr}${result.stdout}`);
    assert.match(result.stderr + result.stdout, /absent|unsafe|unreadable|regular product file/i);
    assert.doesNotMatch(result.stderr + result.stdout, /source scope is stale/);
  }
});

test('documented tour schema example authors a plan-bound packet', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const schema = fs.readFileSync(path.join(packageRoot, 'corpus/skills/code-review/references/tour-schema.md'), 'utf8');
  const example = JSON.parse(schema.split('```json\n')[1].split('\n```')[0]);
  example.packet = packet.id;
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(example));
  const result = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).packet, packet.id);
});

test('malformed tour pointer is stale and malformed packet scope still reports compact tour status', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const pointerPath = path.join(runtime, 'reviews/tours/latest', `${packet.id}.json`);
  fs.writeFileSync(pointerPath, '{not-json');
  const malformedPointer = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(malformedPointer.tour?.status, 'stale');
  assert.equal(malformedPointer.tour?.sources, undefined);
  fs.writeFileSync(pointerPath, JSON.stringify({ id: JSON.parse(authored.stdout).id, recordPath: `reviews/tours/${JSON.parse(authored.stdout).id}/record.json` }));
  const packetPath = path.join(runtime, 'reviews/packets', `${packet.id}.json`);
  const stored = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
  const originalScope = stored.scope;
  stored.scope = 'broken';
  fs.writeFileSync(packetPath, JSON.stringify(stored));
  const malformedScope = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(typeof malformedScope.tour?.status, 'string');
  assert.notEqual(malformedScope.tour.status, 'current');
  assert.equal(malformedScope.tour.sources, undefined);
  stored.scope = { ...originalScope, base: '--bad' };
  fs.writeFileSync(packetPath, JSON.stringify(stored));
  const badBase = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(typeof badBase.tour?.status, 'string');
  assert.notEqual(badBase.tour.status, 'current');
  assert.equal(badBase.tour.sources, undefined);
});

test('a dangling tour pointer is stale', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const pointer = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/tours/latest', `${packet.id}.json`), 'utf8'));
  fs.rmSync(path.join(runtime, pointer.recordPath));
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'stale');
});

test('tour context refs cannot traverse a directory symlink or name .git', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'linked-src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('required: []', 'required: [code-review]'));
  fs.writeFileSync(path.join(workspace, 'linked-src/helper.js'), 'export function helper() { return 1; }\n');
  fs.symlinkSync('linked-src', path.join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const file = path.join(dir, 'tour.json');
  const aliasInput = tourInput(packet);
  aliasInput.context.components[1].source = { path: 'alias/helper.js', line: 1, symbol: 'helper' };
  aliasInput.context.edges[0].evidence = [{ path: 'alias/helper.js', line: 1, symbol: 'helper' }];
  fs.writeFileSync(file, JSON.stringify(aliasInput));
  const alias = cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(alias.status, 2, alias.stderr + alias.stdout);
  assert.match(alias.stderr + alias.stdout, /absent|unsafe|unreadable|regular product file/i);
  const gitInput = tourInput(packet);
  gitInput.context.components[1].source = { path: '.git/config' };
  gitInput.context.edges[0].evidence = [{ path: '.git/config' }];
  fs.writeFileSync(file, JSON.stringify(gitInput));
  const gitRef = cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(gitRef.status, 2, gitRef.stderr + gitRef.stdout);
  assert.match(gitRef.stderr + gitRef.stdout, /absent|unsafe|unreadable|regular product file/i);
});

test('malformed packet base cannot leave optional-review readiness true', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-ready-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const before = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(before.ready, true, JSON.stringify(before));
  assert.equal(before.binding?.packet, packet.id);
  const packetPath = path.join(checkoutRuntimeDir(workspace, { home }), 'reviews/packets', `${packet.id}.json`);
  const stored = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
  stored.scope = { ...stored.scope, base: '--bad' };
  fs.writeFileSync(packetPath, JSON.stringify(stored));
  const after = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  assert.ok(after.failures.some(message => /safe git ref|packet scope|invalid|missing or tampered/i.test(message)), JSON.stringify(after));
  assert.equal(after.binding?.scope, null);
  assert.equal(typeof after.tour?.status, 'string');
});

test('corrupt tour artifacts are stale and boolean component ids are rejected', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const pointerPath = path.join(runtime, 'reviews/tours/latest', `${packet.id}.json`);
  const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  fs.writeFileSync(pointerPath, 'x'.repeat(1024 * 1024 + 8));
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'stale');
  fs.rmSync(pointerPath);
  fs.mkdirSync(pointerPath);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'stale');
  fs.rmSync(pointerPath, { recursive: true, force: true });
  fs.writeFileSync(pointerPath, JSON.stringify(pointer));
  const recordPath = path.join(runtime, pointer.recordPath);
  fs.writeFileSync(recordPath, '{corrupt');
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'stale');
  const booleanIds = tourInput(packet);
  booleanIds.context.components[0].id = true;
  booleanIds.readingOrder[0].component = true;
  booleanIds.context.edges[0].from = true;
  fs.writeFileSync(file, JSON.stringify(booleanIds));
  const rejected = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(rejected.status, 2, rejected.stderr + rejected.stdout);
  assert.doesNotMatch(`${rejected.stderr}${rejected.stdout}`, /value\.replace is not a function/);
});

test('domain review parser does not name an unreachable tour verb', () => {
  const source = fs.readFileSync(path.join(packageRoot, 'corpus/hooks/lib/tool-payload.mjs'), 'utf8');
  assert.doesNotMatch(source, /\['assemble', 'tour'\]\.includes\(reviewVerb\)/);
  assert.equal(harnessControlCommand(['ae', 'domain', 'review', 'tour', '--name', 'demo', '--plan', 'plan.md', '--packet', 'a'.repeat(64), '--file', 'tour.json'], process.cwd()), null);
});

test('malformed packet scopes cannot leave optional-review readiness true', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-scopes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  const before = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(before.ready, true, JSON.stringify(before));
  const packetPath = path.join(checkoutRuntimeDir(workspace, { home }), 'reviews/packets', `${packet.id}.json`);
  const original = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
  const shapes = {
    empty: {},
    zero: { base: 0 },
    files: { files: original.scope?.changedFiles || ['src/example.js'] },
    missingBase: Object.fromEntries(Object.entries(original.scope).filter(([key]) => key !== 'base')),
  };
  for (const [name, scope] of Object.entries(shapes)) {
    const stored = JSON.parse(JSON.stringify(original));
    stored.scope = scope;
    fs.writeFileSync(packetPath, JSON.stringify(stored));
    const after = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
    assert.equal(after.ready, false, `${name}: ${JSON.stringify(after)}`);
    assert.equal(after.binding?.scope, null, `${name}: ${JSON.stringify(after.binding)}`);
    assert.equal(typeof after.tour?.status, 'string', name);
    assert.notEqual(after.tour.status, 'current', name);
  }
});

test('optional-review readiness fails when a referenced packet is corrupt or missing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-missing-packet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan }).ready, true);
  const packetPath = path.join(checkoutRuntimeDir(workspace, { home }), 'reviews/packets', `${packet.id}.json`);
  fs.writeFileSync(packetPath, '{corrupt');
  const corrupt = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(corrupt.ready, false, JSON.stringify(corrupt));
  assert.ok(corrupt.failures.some(message => /packet is missing or tampered/i.test(message)), JSON.stringify(corrupt));
  assert.equal(corrupt.binding?.scope, null);
  assert.equal(corrupt.binding?.packet, null);
  assert.equal(corrupt.tour?.status, 'stale');
  fs.rmSync(packetPath);
  const missing = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(missing.ready, false, JSON.stringify(missing));
  assert.ok(missing.failures.some(message => /packet is missing or tampered/i.test(message)), JSON.stringify(missing));
  assert.equal(missing.binding?.scope, null);
  assert.equal(missing.tour?.status, 'stale');
});

test('optional-review readiness rejects a tampered packet hash', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-hash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan }).ready, true);
  const packetPath = path.join(checkoutRuntimeDir(workspace, { home }), 'reviews/packets', `${packet.id}.json`);
  const stored = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
  stored.required = ['code-review'];
  fs.writeFileSync(packetPath, JSON.stringify(stored));
  const after = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  assert.equal(after.binding?.scope, null);
  assert.equal(after.tour?.status, 'stale');
});

function optionalReviewFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-optional-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan }).ready, true);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const recordPath = path.join(runtime, 'reviews/records', `${latest.id}.json`);
  return { workspace, home, copilotHome, plan, packet, runtime, latestPath, recordPath };
}

function rewriteOptionalRecord(f, mutate) {
  const record = JSON.parse(fs.readFileSync(f.recordPath, 'utf8'));
  mutate(record);
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(f.runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  f.recordPath = path.join(f.runtime, 'reviews/records', `${nextId}.json`);
}

test('optional-review readiness fails when a v2 packet reference is missing or malformed', t => {
  for (const packet of [null, '', 1]) {
    const f = optionalReviewFixture(t);
    rewriteOptionalRecord(f, record => { record.packet = packet; });
    const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
    assert.equal(after.ready, false, JSON.stringify({ packet, after }));
    assert.equal(after.binding?.scope, null, JSON.stringify({ packet, after }));
    assert.equal(after.tour?.status, 'stale', JSON.stringify({ packet, after }));
  }
});

test('optional-review readiness fails when the latest review pointer or record is missing or corrupt', t => {
  const missing = optionalReviewFixture(t);
  fs.rmSync(missing.recordPath);
  const afterMissing = reviewReadinessEvidence({ workspace: missing.workspace, home: missing.home, copilotHome: missing.copilotHome, planPath: missing.plan });
  assert.equal(afterMissing.ready, false, JSON.stringify(afterMissing));
  assert.equal(afterMissing.binding?.scope, null);
  assert.equal(afterMissing.tour?.status, 'stale');

  const corruptRecord = optionalReviewFixture(t);
  fs.writeFileSync(corruptRecord.recordPath, '{corrupt');
  const afterCorruptRecord = reviewReadinessEvidence({ workspace: corruptRecord.workspace, home: corruptRecord.home, copilotHome: corruptRecord.copilotHome, planPath: corruptRecord.plan });
  assert.equal(afterCorruptRecord.ready, false, JSON.stringify(afterCorruptRecord));
  assert.equal(afterCorruptRecord.binding?.scope, null);
  assert.equal(afterCorruptRecord.tour?.status, 'stale');

  const corruptPointer = optionalReviewFixture(t);
  fs.writeFileSync(corruptPointer.latestPath, '{corrupt');
  const afterCorruptPointer = reviewReadinessEvidence({ workspace: corruptPointer.workspace, home: corruptPointer.home, copilotHome: corruptPointer.copilotHome, planPath: corruptPointer.plan });
  assert.equal(afterCorruptPointer.ready, false, JSON.stringify(afterCorruptPointer));
  assert.equal(afterCorruptPointer.binding?.scope, null);
  assert.equal(afterCorruptPointer.tour?.status, 'stale');
});

test('optional-review readiness rejects tampered records, dangling pointers, and incomplete packet scope', t => {
  const dangling = optionalReviewFixture(t);
  fs.rmSync(dangling.latestPath);
  fs.symlinkSync(path.join(dangling.runtime, 'missing-latest.json'), dangling.latestPath);
  const afterDangling = reviewReadinessEvidence({ workspace: dangling.workspace, home: dangling.home, copilotHome: dangling.copilotHome, planPath: dangling.plan });
  assert.equal(afterDangling.ready, false, JSON.stringify(afterDangling));
  assert.equal(afterDangling.binding?.scope, null);
  assert.equal(afterDangling.binding?.review, null);
  assert.equal(afterDangling.binding?.packet, null);
  assert.equal(afterDangling.tour?.status, 'stale');

  const hashMismatch = optionalReviewFixture(t);
  const mutated = JSON.parse(fs.readFileSync(hashMismatch.recordPath, 'utf8'));
  mutated.findings = [{ severity: 'P1', title: 'tampered' }];
  fs.writeFileSync(hashMismatch.recordPath, `${JSON.stringify(mutated, null, 2)}\n`);
  const afterHash = reviewReadinessEvidence({ workspace: hashMismatch.workspace, home: hashMismatch.home, copilotHome: hashMismatch.copilotHome, planPath: hashMismatch.plan });
  assert.equal(afterHash.ready, false, JSON.stringify(afterHash));
  assert.equal(afterHash.binding?.scope, null);
  assert.equal(afterHash.binding?.review, null);
  assert.equal(afterHash.binding?.packet, null);
  assert.equal(afterHash.tour?.status, 'stale');

  const pointerMismatch = optionalReviewFixture(t);
  const copied = JSON.parse(fs.readFileSync(pointerMismatch.recordPath, 'utf8'));
  const otherId = 'a'.repeat(64);
  fs.writeFileSync(path.join(pointerMismatch.runtime, 'reviews/records', `${otherId}.json`), `${JSON.stringify(copied, null, 2)}\n`);
  fs.writeFileSync(pointerMismatch.latestPath, `${JSON.stringify({ version: copied.version, id: otherId }, null, 2)}\n`);
  const afterPointer = reviewReadinessEvidence({ workspace: pointerMismatch.workspace, home: pointerMismatch.home, copilotHome: pointerMismatch.copilotHome, planPath: pointerMismatch.plan });
  assert.equal(afterPointer.ready, false, JSON.stringify(afterPointer));
  assert.equal(afterPointer.binding?.scope, null);
  assert.equal(afterPointer.tour?.status, 'stale');

  const downgrade = optionalReviewFixture(t);
  const downgraded = JSON.parse(fs.readFileSync(downgrade.recordPath, 'utf8'));
  downgraded.version = 1;
  delete downgraded.packet;
  fs.writeFileSync(downgrade.recordPath, `${JSON.stringify(downgraded, null, 2)}\n`);
  const afterDowngrade = reviewReadinessEvidence({ workspace: downgrade.workspace, home: downgrade.home, copilotHome: downgrade.copilotHome, planPath: downgrade.plan });
  assert.equal(afterDowngrade.ready, false, JSON.stringify(afterDowngrade));
  assert.equal(afterDowngrade.binding?.scope, null);
  assert.equal(afterDowngrade.tour?.status, 'stale');

  const planMismatch = optionalReviewFixture(t);
  const mismatched = JSON.parse(fs.readFileSync(planMismatch.recordPath, 'utf8'));
  mismatched.plan = 'other-plan.md';
  fs.writeFileSync(planMismatch.recordPath, `${JSON.stringify(mismatched, null, 2)}\n`);
  const afterPlan = reviewReadinessEvidence({ workspace: planMismatch.workspace, home: planMismatch.home, copilotHome: planMismatch.copilotHome, planPath: planMismatch.plan });
  assert.equal(afterPlan.ready, false, JSON.stringify(afterPlan));
  assert.equal(afterPlan.binding?.scope, null);
  assert.equal(afterPlan.tour?.status, 'stale');

  const broken = optionalReviewFixture(t);
  const unsupported = JSON.parse(fs.readFileSync(broken.recordPath, 'utf8'));
  unsupported.version = 3;
  fs.writeFileSync(broken.recordPath, `${JSON.stringify(unsupported, null, 2)}\n`);
  const afterBroken = reviewReadinessEvidence({ workspace: broken.workspace, home: broken.home, copilotHome: broken.copilotHome, planPath: broken.plan });
  assert.equal(afterBroken.ready, false, JSON.stringify(afterBroken));
  assert.equal(afterBroken.binding?.review, null);
  assert.equal(afterBroken.binding?.packet, null);

  const incomplete = optionalReviewFixture(t);
  const packet = JSON.parse(fs.readFileSync(path.join(incomplete.runtime, 'reviews/packets', `${incomplete.packet.id}.json`), 'utf8'));
  packet.scope = { base: null };
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(incomplete.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  const record = JSON.parse(fs.readFileSync(incomplete.recordPath, 'utf8'));
  record.packet = nextPacket;
  record.scope = { base: null };
  const { id: recordId, recordedAt, ...recordValue } = record;
  const nextRecord = reviewHash(recordValue);
  record.id = nextRecord;
  fs.writeFileSync(path.join(incomplete.runtime, 'reviews/records', `${nextRecord}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(incomplete.latestPath, `${JSON.stringify({ version: record.version, id: nextRecord }, null, 2)}\n`);
  const afterIncomplete = reviewReadinessEvidence({ workspace: incomplete.workspace, home: incomplete.home, copilotHome: incomplete.copilotHome, planPath: incomplete.plan });
  assert.equal(afterIncomplete.ready, false, JSON.stringify(afterIncomplete));
  assert.equal(afterIncomplete.binding?.scope, null);
  assert.equal(afterIncomplete.tour?.status, 'stale');
});

test('optional-review readiness rejects malformed scope values, version mismatches, and a dangling latest directory', t => {
  const malformed = optionalReviewFixture(t);
  const packet = JSON.parse(fs.readFileSync(path.join(malformed.runtime, 'reviews/packets', `${malformed.packet.id}.json`), 'utf8'));
  packet.scope = { ...packet.scope, contractVersion: null, changedFiles: [123], workspaceDigest: null };
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(malformed.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  rewriteOptionalRecord(malformed, record => { record.packet = nextPacket; record.scope = packet.scope; });
  const afterMalformed = reviewReadinessEvidence({ workspace: malformed.workspace, home: malformed.home, copilotHome: malformed.copilotHome, planPath: malformed.plan });
  assert.equal(afterMalformed.ready, false, JSON.stringify(afterMalformed));
  assert.equal(afterMalformed.binding?.scope, null);
  assert.equal(afterMalformed.tour?.status, 'stale');

  const pointer = optionalReviewFixture(t);
  const v1 = JSON.parse(fs.readFileSync(pointer.recordPath, 'utf8'));
  v1.version = 1;
  delete v1.packet;
  const { id: v1Id, recordedAt, ...v1Value } = v1;
  const nextV1 = recordHash(v1Value);
  v1.id = nextV1;
  fs.writeFileSync(path.join(pointer.runtime, 'reviews/records', `${nextV1}.json`), `${JSON.stringify(v1, null, 2)}\n`);
  fs.writeFileSync(pointer.latestPath, `${JSON.stringify({ version: 2, id: nextV1 }, null, 2)}\n`);
  const afterPointer = reviewReadinessEvidence({ workspace: pointer.workspace, home: pointer.home, copilotHome: pointer.copilotHome, planPath: pointer.plan });
  assert.equal(afterPointer.ready, false, JSON.stringify(afterPointer));
  assert.equal(afterPointer.binding?.scope, null);
  assert.equal(afterPointer.tour?.status, 'stale');

  const versioned = optionalReviewFixture(t);
  const badPacket = JSON.parse(fs.readFileSync(path.join(versioned.runtime, 'reviews/packets', `${versioned.packet.id}.json`), 'utf8'));
  badPacket.version = 99;
  const nextBad = recordHash({ version: badPacket.version, plan: badPacket.plan, scope: badPacket.scope, required: badPacket.required });
  badPacket.id = nextBad;
  fs.writeFileSync(path.join(versioned.runtime, 'reviews/packets', `${nextBad}.json`), `${JSON.stringify(badPacket, null, 2)}\n`);
  rewriteOptionalRecord(versioned, record => { record.packet = nextBad; });
  const afterVersion = reviewReadinessEvidence({ workspace: versioned.workspace, home: versioned.home, copilotHome: versioned.copilotHome, planPath: versioned.plan });
  assert.equal(afterVersion.ready, false, JSON.stringify(afterVersion));
  assert.equal(afterVersion.binding?.scope, null);
  assert.equal(afterVersion.binding?.packet, null);
  assert.equal(afterVersion.tour?.status, 'stale');

  const dangling = optionalReviewFixture(t);
  const latestDir = path.join(dangling.runtime, 'reviews/latest');
  fs.rmSync(latestDir, { recursive: true, force: true });
  fs.symlinkSync(path.join(dangling.runtime, 'missing-latest-dir'), latestDir, process.platform === 'win32' ? 'junction' : 'dir');
  const afterDangling = reviewReadinessEvidence({ workspace: dangling.workspace, home: dangling.home, copilotHome: dangling.copilotHome, planPath: dangling.plan });
  assert.equal(afterDangling.ready, false, JSON.stringify(afterDangling));
  assert.equal(afterDangling.binding?.scope, null);
  assert.equal(afterDangling.tour?.status, 'stale');
});

test('readiness exception handling reports a missing referenced packet as stale', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(f.plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  record.scope = { ...record.scope, base: '--bad' };
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  fs.rmSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`));
  const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  assert.equal(after.tour?.status, 'stale', JSON.stringify(after.tour));
});

test('an unrelated review-record validation throw keeps a current tour current', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const before = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(before.tour?.status, 'current');
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(f.plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  record.scope = { ...record.scope, base: '--bad' };
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  assert.equal(after.tour?.status, 'current', JSON.stringify(after.tour));
  assert.equal(after.tour?.id, JSON.parse(authored.stdout).id);
});

test('invalid-plan readiness still reports a compact tour status', t => {
  const f = fixture(t);
  const readiness = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: 'docs/plans/missing.md' });
  assert.equal(readiness.ready, false);
  assert.equal(typeof readiness.tour?.status, 'string');
  assert.equal(readiness.tour.sources, undefined);
});

test('tour context refs reject case-variant and nested git or harness paths', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-gitcase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'vendor/.git'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'vendor/.harness'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('reviews:\n  required: []', 'reviews:\n  required: [code-review]'));
  fs.writeFileSync(path.join(workspace, 'vendor/.git/config'), '[core]\n\tbare = false\n');
  fs.writeFileSync(path.join(workspace, 'vendor/.harness/notes.md'), 'nested harness\n');
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const file = path.join(dir, 'tour.json');
  for (const sourcePath of ['.GIT/config', 'vendor/.git/config', 'vendor/.harness/notes.md']) {
    const input = tourInput(packet);
    input.context.components[1].source = { path: sourcePath };
    input.context.edges[0].evidence = [{ path: sourcePath }];
    fs.writeFileSync(file, JSON.stringify(input));
    const result = cli('tour', '--packet', packet.id, '--file', file);
    assert.equal(result.status, 2, `${sourcePath}: ${result.stderr}${result.stdout}`);
    assert.match(result.stderr + result.stdout, /absent|unsafe|unreadable|regular product file/i);
  }
});

test('tour line refs reject latin1 bytes that are not valid UTF-8', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-latin1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('reviews:\n  required: []', 'reviews:\n  required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(workspace, 'src/latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const source = { path: 'src/example.js', line: 1, symbol: 'run' };
  const latin1 = { path: 'src/latin1.txt', line: 1 };
  const input = tourInput(packet);
  input.context.components.push({ id: 'latin1', label: 'Latin1', role: 'changed', source: latin1 });
  input.readingOrder.push({ step: 'Read the latin1 file.', component: 'latin1', code: [latin1] });
  input.verification.push({ claim: 'The latin1 line is present.', refs: [latin1] });
  const file = path.join(dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(input));
  const result = cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr + result.stdout, /utf-8|utf8|encoding|unreadable|invalid/i);
});

test('a dangling latest-tour directory symlink is stale', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const latest = path.join(runtime, 'reviews/tours/latest');
  fs.renameSync(latest, path.join(runtime, 'reviews/tours/latest-real'));
  fs.symlinkSync(path.join(f.dir, 'missing-latest'), latest, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'stale');
});

test('optional-review readiness rejects array digests, garbage heads, and empty record scopes', t => {
  const rewritePacket = (f, mutate) => {
    const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
    mutate(packet);
    const { id, createdAt, ...packetValue } = packet;
    const nextPacket = reviewHash(packetValue);
    packet.id = nextPacket;
    fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
    rewriteOptionalRecord(f, record => { record.packet = nextPacket; record.scope = packet.scope; });
    return reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  };

  const arrayDigest = rewritePacket(optionalReviewFixture(t), packet => {
    packet.scope = { ...packet.scope, policyDigest: [packet.scope.policyDigest] };
  });
  assert.equal(arrayDigest.ready, false, JSON.stringify(arrayDigest));
  assert.equal(arrayDigest.binding?.scope, null);
  assert.equal(arrayDigest.tour?.status, 'stale');

  const garbageHead = rewritePacket(optionalReviewFixture(t), packet => {
    packet.scope = { ...packet.scope, head: 'not-a-git-head' };
  });
  assert.equal(garbageHead.ready, false, JSON.stringify(garbageHead));
  assert.equal(garbageHead.binding?.scope, null);
  assert.equal(garbageHead.tour?.status, 'stale');

  const emptyScope = optionalReviewFixture(t);
  rewriteOptionalRecord(emptyScope, record => { record.scope = {}; });
  const afterEmpty = reviewReadinessEvidence({ workspace: emptyScope.workspace, home: emptyScope.home, copilotHome: emptyScope.copilotHome, planPath: emptyScope.plan });
  assert.equal(afterEmpty.ready, false, JSON.stringify(afterEmpty));
  assert.equal(afterEmpty.binding?.scope, null);
  assert.equal(afterEmpty.tour?.status, 'stale');
});

test('tour validation rejects an unsupported schema and Markdown that does not match rendered input', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'current');
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const pointerPath = path.join(runtime, 'reviews/tours/latest', `${packet.id}.json`);
  const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  const recordPath = path.join(runtime, pointer.recordPath);
  const rewriteTour = mutate => {
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    mutate(record);
    const { id, recordedAt, ...value } = record;
    const nextId = reviewHash(value);
    record.id = nextId;
    fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    fs.writeFileSync(pointerPath, `${JSON.stringify({ id: nextId, recordPath: pointer.recordPath }, null, 2)}\n`);
  };
  rewriteTour(record => { record.schema = 999; });
  assert.notEqual(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'current');
  rewriteTour(record => {
    record.schema = 1;
    const markdown = '# Unrelated tour\n';
    fs.writeFileSync(path.join(runtime, record.markdownPath), markdown);
    record.markdownSha256 = crypto.createHash('sha256').update(markdown).digest('hex');
  });
  assert.notEqual(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'current');
});

test('optional-review readiness rejects missing or malformed content-v1 intentSources', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-intent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'docs/specs'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const spec = 'docs/specs/overview.md';
  fs.writeFileSync(path.join(workspace, spec), '# Example\nReturn two.\n');
  const plan = writeVersionedPlan(workspace);
  const full = path.join(workspace, plan);
  fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace('plan_schema: 1', `plan_schema: 2\nintent_source_policy: content-v1\nintent_sources:\n  - {path: ${spec}, sha256: ${crypto.createHash('sha256').update(fs.readFileSync(path.join(workspace, spec))).digest('hex')}}`));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.scope.contractVersion, 2);
  assert.equal(Array.isArray(packet.scope.intentSources), true);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan }).ready, true);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(plan)}.json`);
  const rewrite = mutate => {
    const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
    mutate(stored);
    const { id, createdAt, ...packetValue } = stored;
    const nextPacket = reviewHash(packetValue);
    stored.id = nextPacket;
    fs.writeFileSync(path.join(runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(stored, null, 2)}\n`);
    const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
    const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
    record.packet = nextPacket;
    record.scope = stored.scope;
    const { id: recordId, recordedAt, ...recordValue } = record;
    const nextRecord = reviewHash(recordValue);
    record.id = nextRecord;
    fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextRecord}.json`), `${JSON.stringify(record, null, 2)}\n`);
    fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextRecord }, null, 2)}\n`);
    return reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  };
  for (const mutate of [
    stored => { delete stored.scope.intentSources; },
    stored => { stored.scope.intentSources = [null]; },
    stored => { stored.scope.intentSources = [{ path: spec }]; },
    stored => { stored.scope.intentSources = [{ path: spec, accepted: 'nope', current: 'nope' }]; },
  ]) {
    const after = rewrite(mutate);
    assert.equal(after.ready, false, JSON.stringify(after));
    assert.equal(after.binding?.scope, null, JSON.stringify(after));
    assert.equal(after.tour?.status, 'stale', JSON.stringify(after));
  }
});

test('optional-review readiness rejects packetless v1 selected-document or malformed scope', t => {
  const writeV1 = (f, scope) => {
    const value = {
      version: 1,
      plan: f.plan,
      scope,
      required: [],
      coverage: { complete: true, missing: [], collected: 0, expected: 0 },
      findings: [],
      results: [],
    };
    const id = recordHash(value);
    fs.writeFileSync(path.join(f.runtime, 'reviews/records', `${id}.json`), `${JSON.stringify({ ...value, id, recordedAt: new Date().toISOString() }, null, 2)}\n`);
    fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: 1, id }, null, 2)}\n`);
    return reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  };
  for (const scope of [
    { mode: 'selected-document-v1' },
    { base: '--bad', contractVersion: 99, executionPhase: 123, policyDigest: ['x'], planDigest: 'bad', changedFiles: [1], workspaceDigest: 'bad', head: 'garbage' },
  ]) {
    const f = optionalReviewFixture(t);
    const after = writeV1(f, scope);
    assert.equal(after.ready, false, JSON.stringify({ scope, after }));
    assert.equal(after.binding?.scope, null, JSON.stringify({ scope, after }));
  }
});

test('an authored tour stays current through a workspace path alias', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const realWorkspace = fs.realpathSync.native(f.workspace);
  const aliasParent = path.join(f.dir, 'alias-parent');
  fs.symlinkSync(f.dir, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasWorkspace = path.join(aliasParent, 'product');
  const authored = spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', 'tour', '--packet', packet.id, '--file', file, '--workspace', realWorkspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { cwd: realWorkspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: realWorkspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'current');
  assert.notEqual(aliasWorkspace, realWorkspace);
  assert.equal(fs.existsSync(aliasWorkspace), true);
  assert.equal(reviewReadinessEvidence({ workspace: aliasWorkspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).tour?.status, 'current');
});

test('an authored tour stays current through a home path alias', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const assembled = f.assemble(packet);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const homeAlias = path.join(f.dir, 'nested', 'home-alias');
  fs.mkdirSync(path.dirname(homeAlias), { recursive: true });
  fs.symlinkSync(f.home, homeAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const currentScope = currentReviewScope(f.workspace, plan, stored.scope.base, f.copilotHome);
  assert.equal(validateReviewTour({ workspace: f.workspace, home: f.home, packet: stored, currentScope, plan, copilotHome: f.copilotHome }).pass, true);
  assert.equal(validateReviewTour({ workspace: f.workspace, home: homeAlias, packet: stored, currentScope, plan, copilotHome: f.copilotHome }).pass, true);
});

test('optional-review readiness rejects a content-v1 contract-version downgrade', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-downgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'docs/specs'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const spec = 'docs/specs/overview.md';
  fs.writeFileSync(path.join(workspace, spec), '# Example\nReturn two.\n');
  const plan = writeVersionedPlan(workspace);
  const full = path.join(workspace, plan);
  fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace('plan_schema: 1', `plan_schema: 2\nintent_source_policy: content-v1\nintent_sources:\n  - {path: ${spec}, sha256: ${crypto.createHash('sha256').update(fs.readFileSync(path.join(workspace, spec))).digest('hex')}}`));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.scope.contractVersion, 2);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan }).ready, true);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  stored.scope = { ...stored.scope, contractVersion: 1 };
  delete stored.scope.intentSources;
  const { id, createdAt, ...packetValue } = stored;
  const nextPacket = reviewHash(packetValue);
  stored.id = nextPacket;
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  record.packet = nextPacket;
  record.scope = stored.scope;
  const { id: recordId, recordedAt, ...recordValue } = record;
  const nextRecord = reviewHash(recordValue);
  record.id = nextRecord;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextRecord}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextRecord }, null, 2)}\n`);
  const after = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(after.ready, false, JSON.stringify(after));
});

test('optional-review readiness rejects malformed findings, results, and coverage', t => {
  for (const mutate of [
    record => { delete record.findings; },
    record => { delete record.results; },
    record => { delete record.coverage; },
    record => { record.findings = { severity: 'P1' }; },
  ]) {
    const f = optionalReviewFixture(t);
    rewriteOptionalRecord(f, mutate);
    const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
    assert.equal(after.ready, false, JSON.stringify(after));
  }
});

test('optional-review readiness rejects stale live scope, incomplete coverage, and open P1 findings', t => {
  const stale = optionalReviewFixture(t);
  fs.writeFileSync(path.join(stale.workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  const reverified = runHarness(['verify', '--plan', stale.plan, '--base', 'HEAD', '--workspace', stale.workspace, '--copilot-home', stale.copilotHome, '--harness-home', stale.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(reverified.status, 0, reverified.stderr + reverified.stdout);
  const afterStale = reviewReadinessEvidence({ workspace: stale.workspace, home: stale.home, copilotHome: stale.copilotHome, planPath: stale.plan });
  assert.equal(afterStale.ready, false, JSON.stringify(afterStale));

  for (const mutate of [
    record => { record.coverage = { complete: false, missing: ['code-review'], collected: 0, expected: 1 }; },
    record => { record.coverage = { complete: 'yes' }; },
    record => { record.findings = [{ severity: 'P1', title: 'open critical', file: 'src/example.js', line: 1 }]; },
  ]) {
    const f = optionalReviewFixture(t);
    rewriteOptionalRecord(f, mutate);
    const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
    assert.equal(after.ready, false, JSON.stringify(after));
  }
});

test('optional-review readiness rejects stale or missing v2 preparation', t => {
  const rewritePacket = (f, mutate) => {
    const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
    mutate(packet);
    const { id, createdAt, ...packetValue } = packet;
    const nextPacket = reviewHash(packetValue);
    packet.id = nextPacket;
    fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
    rewriteOptionalRecord(f, record => { record.packet = nextPacket; record.scope = packet.scope; });
    return { packet, after: reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }) };
  };

  const stalePrep = rewritePacket(optionalReviewFixture(t), packet => {
    packet.preparation = { ...packet.preparation, checks: [...(packet.preparation.checks || []), { name: 'injected', matched: true, ref: { path: 'injected.md', sha256: '0'.repeat(64), hashPolicy: 'content', state: 'present', origin: 'project-check' } }] };
  });
  assert.equal(stalePrep.after.ready, false, JSON.stringify(stalePrep.after));
  assert.equal(stalePrep.after.tour?.status, 'stale');

  const missingPrep = rewritePacket(optionalReviewFixture(t), packet => {
    delete packet.preparation;
  });
  assert.equal(missingPrep.after.ready, false, JSON.stringify(missingPrep.after));
  assert.equal(missingPrep.after.tour?.status, 'stale');
});

test('optional-review readiness rejects structurally incomplete v2 preparation', t => {
  const rewritePacket = (f, mutate) => {
    const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
    mutate(packet);
    const { id, createdAt, ...packetValue } = packet;
    const nextPacket = reviewHash(packetValue);
    packet.id = nextPacket;
    fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
    rewriteOptionalRecord(f, record => { record.packet = nextPacket; record.scope = packet.scope; });
    return reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  };

  for (const mutate of [
    packet => { packet.preparation = { ...packet.preparation, sources: [] }; },
    packet => { packet.preparation = { ...packet.preparation, refs: [] }; },
    packet => { packet.preparation = { ...packet.preparation, kind: 'document' }; },
  ]) {
    const after = rewritePacket(optionalReviewFixture(t), mutate);
    assert.equal(after.ready, false, JSON.stringify(after));
  }
});

test('optional-review readiness rejects spoofed corpus refs and sources', t => {
  const f = optionalReviewFixture(t);
  const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
  packet.preparation.refs = [{ origin: 'corpus', path: 'src/example.js', state: 'missing', sha256: null }];
  packet.preparation.sources = [{ origin: 'corpus', path: 'nonexistent-fake-source.md', state: 'missing', sha256: null }];
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  rewriteOptionalRecord(f, record => { record.packet = nextPacket; record.scope = packet.scope; });
  const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  const omitted = {
    schema: 1,
    packet: nextPacket,
    purpose: 'Return the stored value',
    before: 'The value was missing.',
    after: 'The function returns the stored value.',
    context: {
      summary: 'The request reads the exported value.',
      components: [{ id: 'request', label: 'Request', role: 'changed', source: { path: '.gitignore', line: 1 } }],
      edges: [{ from: 'request', to: 'request', claim: 'Reads the stored value', kind: 'observed', evidence: [{ path: '.gitignore', line: 1 }] }],
    },
    readingOrder: [{ step: 'Skip product files.', component: 'request', code: [{ path: '.gitignore', line: 1 }] }],
    verification: [{ claim: 'Skipped.', refs: [{ path: '.gitignore', line: 1 }] }],
    risks: [],
    questions: ['Is the returned value the intended contract?'],
  };
  const omittedFile = path.join(f.workspace, '..', 'tour-omitted.json');
  fs.writeFileSync(omittedFile, JSON.stringify(omitted));
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { cwd: f.workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const omittedTour = cli('tour', '--plan', f.plan, '--packet', nextPacket, '--file', omittedFile);
  assert.notEqual(omittedTour.status, 0, omittedTour.stderr + omittedTour.stdout);
});

test('optional-review readiness rejects record kind or required mismatch', t => {
  const kind = optionalReviewFixture(t);
  rewriteOptionalRecord(kind, record => { record.kind = 'document'; });
  const afterKind = reviewReadinessEvidence({ workspace: kind.workspace, home: kind.home, copilotHome: kind.copilotHome, planPath: kind.plan });
  assert.equal(afterKind.ready, false, JSON.stringify(afterKind));

  const required = optionalReviewFixture(t);
  rewriteOptionalRecord(required, record => { record.required = [...(record.required || []), 'invented-reviewer']; });
  const afterRequired = reviewReadinessEvidence({ workspace: required.workspace, home: required.home, copilotHome: required.copilotHome, planPath: required.plan });
  assert.equal(afterRequired.ready, false, JSON.stringify(afterRequired));
});

test('review readiness rejects complete coverage that omits required reviewer results', t => {
  const optional = optionalReviewFixture(t);
  rewriteOptionalRecord(optional, record => {
    record.results = [];
    record.coverage = { complete: true, missing: [], collected: 0, expected: 0 };
  });
  const optionalAfter = reviewReadinessEvidence({ workspace: optional.workspace, home: optional.home, copilotHome: optional.copilotHome, planPath: optional.plan });
  assert.equal(optionalAfter.ready, false, JSON.stringify(optionalAfter));

  const dropped = optionalReviewFixture(t);
  rewriteOptionalRecord(dropped, record => {
    record.results = record.results.slice(1);
    record.coverage = { ...record.coverage, complete: true, missing: [], collected: record.results.length };
  });
  const droppedAfter = reviewReadinessEvidence({ workspace: dropped.workspace, home: dropped.home, copilotHome: dropped.copilotHome, planPath: dropped.plan });
  assert.equal(droppedAfter.ready, false, JSON.stringify(droppedAfter));

  const required = fixture(t);
  const packet = required.prepare();
  assert.equal(required.assemble(packet).status, 0);
  const runtime = checkoutRuntimeDir(required.workspace, { home: required.home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(required.plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const recordPath = path.join(runtime, 'reviews/records', `${latest.id}.json`);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  record.results = [];
  record.coverage = { complete: true, missing: [], collected: 0, expected: 0 };
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  const plan = loadPlan(required.workspace, required.plan, { home: required.home });
  const requiredReview = validateReview({ workspace: required.workspace, home: required.home, copilotHome: required.copilotHome, plan });
  assert.equal(requiredReview.pass, false, JSON.stringify(requiredReview));
});

test('tour validation rejects unnormalized input and a relocated content directory', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const currentScope = currentReviewScope(f.workspace, plan, stored.scope.base, f.copilotHome);
  assert.equal(validateReviewTour({ workspace: f.workspace, home: f.home, packet: stored, currentScope, plan, copilotHome: f.copilotHome }).pass, true);
  const pointerPath = path.join(runtime, 'reviews/tours/latest', `${packet.id}.json`);
  const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
  const recordPath = path.join(runtime, pointer.recordPath);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));

  const extra = structuredClone(record);
  extra.input.purpose = `  ${extra.input.purpose}  `;
  extra.input.extra = 'not-in-normalized-input';
  const { id: extraId, recordedAt: extraAt, ...extraValue } = extra;
  extra.id = reviewHash(extraValue);
  fs.writeFileSync(recordPath, `${JSON.stringify(extra, null, 2)}\n`);
  fs.writeFileSync(pointerPath, `${JSON.stringify({ id: extra.id, recordPath: pointer.recordPath })}\n`);
  assert.equal(validateReviewTour({ workspace: f.workspace, home: f.home, packet: stored, currentScope, plan, copilotHome: f.copilotHome }).pass, false);

  fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(pointerPath, `${JSON.stringify({ id: record.id, recordPath: pointer.recordPath })}\n`);
  const relocatedDir = `reviews/tours/${'a'.repeat(64)}`;
  fs.mkdirSync(path.join(runtime, relocatedDir), { recursive: true });
  const relocated = structuredClone(record);
  relocated.markdownPath = `${relocatedDir}/tour.md`;
  const markdown = fs.readFileSync(path.join(runtime, record.markdownPath), 'utf8');
  relocated.markdownSha256 = crypto.createHash('sha256').update(markdown).digest('hex');
  const { id: relocatedId, recordedAt: relocatedAt, ...relocatedValue } = relocated;
  relocated.id = reviewHash(relocatedValue);
  fs.writeFileSync(path.join(runtime, relocated.markdownPath), markdown);
  fs.writeFileSync(path.join(runtime, relocatedDir, 'record.json'), `${JSON.stringify(relocated, null, 2)}\n`);
  fs.writeFileSync(pointerPath, `${JSON.stringify({ id: relocated.id, recordPath: `${relocatedDir}/record.json` })}\n`);
  assert.equal(validateReviewTour({ workspace: f.workspace, home: f.home, packet: stored, currentScope, plan, copilotHome: f.copilotHome }).pass, false);
});

function rewriteOptionalPacket(f, mutate) {
  const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
  mutate(packet);
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  rewriteOptionalRecord(f, record => {
    record.packet = nextPacket;
    record.scope = packet.scope;
    if (packet.adaptive) record.adaptive = packet.adaptive;
    else delete record.adaptive;
  });
  f.packet = packet;
  return packet;
}

test('configured adaptive handoff rejects a packet that disables independent review or omits catalog binding', t => {
  const f = optionalReviewFixture(t);
  configureDiscovery({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, input: { schema: 1, roots: [{ path: f.copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const afterConfigure = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(afterConfigure.ready, false, JSON.stringify(afterConfigure));
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, requireHandoff: true }).pass, false);
  rewriteOptionalPacket(f, packet => {
    packet.adaptive = { schema: 1, policyRevision: 'fake', independentReview: false };
    if (packet.preparation) delete packet.preparation.catalog;
  });
  const spoofed = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(spoofed.ready, false, JSON.stringify(spoofed));
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, requireHandoff: true }).pass, false);
});

test('review readiness and validation reject rehashed records with failures, blocked status, or extra invalid results', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-required-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const f = { workspace, home, copilotHome, plan: planPath, packet, runtime, latestPath, recordPath: path.join(runtime, 'reviews/records', `${latest.id}.json`) };
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, true);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const originalPath = f.recordPath;
  const snapshot = JSON.parse(fs.readFileSync(originalPath, 'utf8'));
  for (const mutate of [
    record => { record.failures = [{ reviewer: null, errors: ['Adjudication failed'] }]; },
    record => { record.status = 'blocked'; },
    record => { record.results = [...(record.results || []), { reviewer: 'code-simplicity-reviewer', status: 'invalid', errors: ['bad'] }]; },
    record => {
      record.failures = [{ reviewer: null, errors: ['Adjudication failed'] }];
      record.status = 'blocked';
      record.results = [...(record.results || []), { reviewer: 'code-simplicity-reviewer', status: 'invalid', errors: ['bad'] }];
      record.coverage = { ...(record.coverage || {}), complete: true };
    },
  ]) {
    f.recordPath = originalPath;
    rewriteOptionalRecord(f, mutate);
    const ready = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
    const validated = validateReview({ workspace, home, copilotHome, plan });
    assert.equal(ready.ready, false, JSON.stringify(ready));
    assert.equal(validated.pass, false, JSON.stringify(validated));
    fs.writeFileSync(originalPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: snapshot.version, id: snapshot.id }, null, 2)}\n`);
    f.recordPath = originalPath;
  }
});

function requiredReviewFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-required-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  return { dir, workspace, home, copilotHome, plan: planPath, packet, cli, runtime, latestPath, recordPath: path.join(runtime, 'reviews/records', `${latest.id}.json`) };
}

function rewriteRequiredPacket(f, mutatePacket, mutateRecord) {
  const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
  mutatePacket(packet);
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  rewriteOptionalRecord(f, record => {
    record.packet = nextPacket;
    record.scope = packet.scope;
    record.required = packet.required;
    if (mutateRecord) mutateRecord(record, packet);
  });
  f.packet = packet;
  return packet;
}

test('review readiness and validation reject a packet that drops a mandatory reviewer', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, true);
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  const dropped = f.packet.required.find(id => id !== 'spec-flow-analyzer') || f.packet.required[0];
  rewriteRequiredPacket(f, packet => {
    packet.required = packet.required.filter(id => id !== dropped);
  }, record => {
    record.results = (record.results || []).filter(result => result.reviewer !== dropped);
    record.coverage = { complete: true, missing: [], collected: record.results.length, expected: record.results.length };
  });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(ready.ready, false, JSON.stringify({ dropped, remaining: f.packet.required, ready }));
  assert.equal(validated.pass, false, JSON.stringify(validated));
});

test('spoofed product-ref state cannot skip tour coverage or leave review readiness current', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => {
    const ref = packet.preparation.refs.find(item => item.origin === 'product' && item.path === 'src/example.js');
    ref.state = 'missing';
  });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const tourFile = path.join(f.dir, 'tour.json');
  const source = { path: f.plan, line: 1 };
  fs.writeFileSync(tourFile, JSON.stringify({
    schema: 1,
    packet: f.packet.id,
    purpose: 'Return the stored value',
    before: 'The value was missing.',
    after: 'The function returns the stored value.',
    context: {
      summary: 'The request reads the exported value.',
      components: [
        { id: 'request', label: 'Request', role: 'changed', source },
        { id: 'store', label: 'Store', role: 'context', source },
      ],
      edges: [{ from: 'request', to: 'store', claim: 'Reads the stored value', kind: 'observed', evidence: [source] }],
    },
    readingOrder: [{ step: 'Read the plan.', component: 'request', code: [source] }],
    verification: [{ claim: 'The exported function returns the stored value.', refs: [source] }],
    risks: [],
    questions: ['Is the returned value the intended contract?'],
  }));
  const omittedTour = f.cli('tour', '--plan', f.plan, '--packet', f.packet.id, '--file', tourFile);
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.notEqual(omittedTour.status, 0, omittedTour.stdout + omittedTour.stderr);
});

test('adaptive handoff validation rejects a packetless v1 review record', t => {
  const f = requiredReviewFixture(t);
  configureDiscovery({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, input: { schema: 1, roots: [{ path: f.copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const scope = currentReviewScope(f.workspace, plan, 'HEAD', f.copilotHome);
  const value = {
    version: 1,
    plan: f.plan,
    scope,
    required: ['code-review'],
    coverage: { complete: true, missing: [], collected: 1, expected: 1 },
    findings: [],
    results: [{ reviewer: 'code-review', status: 'completed', findings: [], residual_risks: [], testing_gaps: [] }],
  };
  const id = recordHash(value);
  fs.writeFileSync(path.join(f.runtime, 'reviews/records', `${id}.json`), `${JSON.stringify({ ...value, id, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: 1, id }, null, 2)}\n`);
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, requireHandoff: true });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('a selected tracked context file stays in the mandatory reviewer set through verification', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-selected-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  fs.writeFileSync(path.join(workspace, 'src/context.py'), 'VALUE = 1\n');
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD', '--file', 'src/example.js', '--file', 'src/context.py');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const plan = loadPlan(workspace, planPath, { home });
  assert.deepEqual(packet.scope.changedFiles, ['src/example.js']);
  assert.equal(packet.preparation.refs.some(ref => ref.path === 'src/context.py'), true);
  assert.equal(packetCoversMandatoryReviewers(workspace, plan, packet), true, JSON.stringify({ required: packet.required, changedFiles: packet.scope.changedFiles, refs: packet.preparation.refs.map(ref => ref.path) }));
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('required-review validation rejects a packet bound to another plan', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => { packet.plan = 'docs/plans/other.md'; });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  const proof = proofPrerequisites({ workspace: f.workspace, plan, copilotHome: f.copilotHome, home: f.home });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stdout + verified.stderr);
  assert.equal(proof.pass, false, JSON.stringify(proof));
});

test('required-review validation rejects a record whose scope disagrees with the packet', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const liveScope = JSON.parse(fs.readFileSync(f.recordPath, 'utf8')).scope;
  rewriteRequiredPacket(f, packet => { packet.scope = { ...packet.scope, workspaceDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }; });
  rewriteOptionalRecord(f, record => { record.scope = liveScope; });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('required-review validation rejects a latest pointer whose version disagrees with the record', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const latest = JSON.parse(fs.readFileSync(f.latestPath, 'utf8'));
  fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: 1, id: latest.id }, null, 2)}\n`);
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('an empty-diff code review still covers mandatory reviewers through verification', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-empty-diff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  assert.deepEqual(packet.scope.changedFiles, []);
  assert.deepEqual(packet.preparation.refs.map(ref => ref.path), []);
  assert.equal(packetCoversMandatoryReviewers(workspace, plan, packet), true, JSON.stringify({ required: packet.required, refs: packet.preparation.refs }));
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('a fake missing preparation ref cannot drop a mandatory language reviewer', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(f.packet.required.includes('compounding-typescript-reviewer'), true, JSON.stringify(f.packet.required));
  rewriteRequiredPacket(f, packet => {
    packet.preparation.refs.push({ origin: 'product', path: 'nonexistent-fake.py', state: 'missing', sha256: null, hashPolicy: packet.preparation.refs[0]?.hashPolicy });
    packet.required = packet.required.filter(id => id !== 'compounding-typescript-reviewer');
  }, record => {
    record.results = (record.results || []).filter(result => result.reviewer !== 'compounding-typescript-reviewer');
    record.coverage = { complete: true, missing: [], collected: record.results.length, expected: record.results.length };
  });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stdout + verified.stderr);
});

test('non-canonical preparation ref aliases cannot drop mandatory reviewers', t => {
  for (const aliases of [
    Array.from({ length: 8 }, (_, index) => `${'./'.repeat(index + 1)}src/example.js`),
    ['auth/../src/example.js'],
  ]) {
    const f = requiredReviewFixture(t);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    rewriteRequiredPacket(f, packet => {
      const original = packet.preparation.refs.find(ref => ref.path === 'src/example.js');
      for (const alias of aliases) packet.preparation.refs.push({ ...original, path: alias });
      packet.required = reviewBudget(packet.preparation.refs.map(ref => ref.path));
    }, record => {
      record.results = (record.required || []).map(clean);
      record.coverage = { complete: true, missing: [], collected: record.results.length, expected: record.results.length };
    });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify({ aliases, validated }));
    assert.equal(ready.ready, false, JSON.stringify({ aliases, ready }));
    assert.notEqual(verified.status, 0, verified.stdout + verified.stderr);
  }
});

test('review readiness fails after a required review record changes following verification', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const first = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(first.pass, true, JSON.stringify(first));
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, true);
  const resultsFile = path.join(f.dir, 'reassembled.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: f.packet.id, results: (f.packet.required || []).map(reviewer => ({ ...clean(reviewer), residual_risks: ['reassembled'] })) }));
  const reassembled = f.cli('assemble', '--plan', f.plan, '--packet', f.packet.id, '--file', resultsFile);
  assert.equal(reassembled.status, 0, reassembled.stderr + reassembled.stdout);
  const after = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const proof = proofPrerequisites({ workspace: f.workspace, plan, copilotHome: f.copilotHome, home: f.home });
  assert.notEqual(after.record?.id, first.record?.id);
  assert.equal(after.pass, true, JSON.stringify(after));
  assert.equal(proof.pass, false, JSON.stringify(proof));
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('review readiness does not bind a review record observed after verification', t => {
  const f = requiredReviewFixture(t);
  const first = JSON.parse(fs.readFileSync(f.latestPath, 'utf8'));
  const firstRecord = fs.readFileSync(f.recordPath);
  const firstPointer = fs.readFileSync(f.latestPath);
  const resultsFile = path.join(f.dir, 'reassembled.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: f.packet.id, results: (f.packet.required || []).map(reviewer => ({ ...clean(reviewer), residual_risks: ['concurrent'] })) }));
  assert.equal(f.cli('assemble', '--plan', f.plan, '--packet', f.packet.id, '--file', resultsFile).status, 0);
  const second = JSON.parse(fs.readFileSync(f.latestPath, 'utf8'));
  const secondRecord = fs.readFileSync(path.join(f.runtime, 'reviews/records', `${second.id}.json`));
  const secondPointer = fs.readFileSync(f.latestPath);
  fs.writeFileSync(f.recordPath, firstRecord);
  fs.writeFileSync(f.latestPath, firstPointer);
  assert.notEqual(first.id, second.id);
  const origOpen = fs.openSync;
  let pointerOpens = 0;
  fs.openSync = function patchedOpen(file, ...rest) {
    if (path.resolve(String(file)) === f.latestPath) {
      pointerOpens += 1;
      if (pointerOpens === 2) {
        fs.writeFileSync(path.join(f.runtime, 'reviews/records', `${second.id}.json`), secondRecord);
        fs.writeFileSync(f.latestPath, secondPointer);
      }
    }
    return origOpen.call(this, file, ...rest);
  };
  let ready;
  try {
    ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  } finally {
    fs.openSync = origOpen;
  }
  assert.equal(ready.ready === true && ready.binding?.review === second.id, false, JSON.stringify(ready));
});

function caseInsensitiveWorkspace(workspace) {
  const probe = path.join(workspace, 'src/example.js');
  return fs.existsSync(probe) && fs.existsSync(path.join(workspace, 'src/EXAMPLE.js'));
}

function inflatePreparationRefs(f, aliases) {
  rewriteRequiredPacket(f, packet => {
    const original = packet.preparation.refs.find(ref => ref.path === 'src/example.js') || packet.preparation.refs[0];
    for (const alias of aliases) {
      const full = path.join(f.workspace, alias);
      const bytes = fs.readFileSync(full);
      packet.preparation.refs.push({
        ...original,
        path: alias,
        state: 'regular',
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      });
    }
    packet.required = reviewBudget(packet.preparation.refs.map(ref => ref.path));
  }, record => {
    record.results = (record.required || []).map(clean);
    record.coverage = { complete: true, missing: [], collected: record.results.length, expected: record.results.length };
  });
}

function addReviewSourceAlias(workspace) {
  // Git for Windows traverses junctions. Only the forged refs should introduce this alias.
  fs.appendFileSync(path.join(workspace, '.gitignore'), '/alias-src\n');
  const src = path.join(workspace, 'src');
  const alias = path.join(workspace, 'alias-src');
  fs.symlinkSync(src, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(src));
}

test('case-variant, reserved, and symlink-ancestor preparation refs cannot drop mandatory reviewers', t => {
  const cases = [];
  const caseFixture = requiredReviewFixture(t);
  if (caseInsensitiveWorkspace(caseFixture.workspace)) {
    cases.push({
      name: 'case-variant',
      fixture: caseFixture,
      aliases: ['Src/example.js', 'SRc/example.js', 'SRC/example.js', 'src/Example.js', 'src/EXample.js', 'src/EXAmple.js', 'src/EXAMple.js', 'src/EXAMPle.js'],
    });
  }
  const gitFixture = requiredReviewFixture(t);
  const gitAliases = ['.git/HEAD', '.git/config', '.git/description', '.git/hooks/applypatch-msg.sample', '.git/hooks/commit-msg.sample', '.git/hooks/fsmonitor-watchman.sample', '.git/hooks/post-update.sample', '.git/hooks/pre-applypatch.sample']
    .filter(rel => fs.existsSync(path.join(gitFixture.workspace, rel)));
  assert.equal(gitAliases.length >= 8, true, gitAliases.join(','));
  cases.push({ name: 'git', fixture: gitFixture, aliases: gitAliases.slice(0, 8) });

  const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-symlink-refs-'));
  t.after(() => fs.rmSync(symlinkDir, { recursive: true, force: true }));
  const symlinkWorkspace = path.join(symlinkDir, 'product');
  const symlinkHome = path.join(symlinkDir, 'home');
  const symlinkCopilot = path.join(symlinkDir, 'copilot');
  fs.mkdirSync(path.join(symlinkWorkspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(symlinkCopilot, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(symlinkWorkspace, '.gitignore'), '.harness/\n');
  const symlinkPlan = writeVersionedPlan(symlinkWorkspace);
  fs.writeFileSync(path.join(symlinkWorkspace, symlinkPlan), fs.readFileSync(path.join(symlinkWorkspace, symlinkPlan), 'utf8').replace('required: []', 'required: [code-review]'));
  for (let index = 1; index <= 8; index++) {
    fs.writeFileSync(path.join(symlinkWorkspace, 'src', `copy-${index}.js`), `export const copy${index} = ${index};\n`);
  }
  addReviewSourceAlias(symlinkWorkspace);
  initGit(symlinkWorkspace);
  fs.writeFileSync(path.join(symlinkWorkspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace: symlinkWorkspace, home: symlinkHome, copilotHome: symlinkCopilot }).trusted, true);
  const symlinkCli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', symlinkWorkspace, '--copilot-home', symlinkCopilot, '--harness-home', symlinkHome, '--json'], { cwd: symlinkWorkspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const symlinkPrepared = symlinkCli('prepare', '--plan', symlinkPlan, '--base', 'HEAD');
  assert.equal(symlinkPrepared.status, 0, symlinkPrepared.stderr + symlinkPrepared.stdout);
  const symlinkPacket = JSON.parse(symlinkPrepared.stdout);
  const symlinkResults = path.join(symlinkDir, 'results.json');
  fs.writeFileSync(symlinkResults, JSON.stringify({ packet: symlinkPacket.id, results: (symlinkPacket.required || []).map(clean) }));
  assert.equal(symlinkCli('assemble', '--plan', symlinkPlan, '--packet', symlinkPacket.id, '--file', symlinkResults).status, 0);
  const symlinkVerified = runHarness(['verify', '--plan', symlinkPlan, '--base', 'HEAD', '--workspace', symlinkWorkspace, '--copilot-home', symlinkCopilot, '--harness-home', symlinkHome, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(symlinkVerified.status, 0, symlinkVerified.stderr + symlinkVerified.stdout);
  const symlinkRuntime = checkoutRuntimeDir(symlinkWorkspace, { home: symlinkHome });
  const symlinkLatestPath = path.join(symlinkRuntime, 'reviews/latest', `${recordHash(symlinkPlan)}.json`);
  const symlinkLatest = JSON.parse(fs.readFileSync(symlinkLatestPath, 'utf8'));
  cases.push({
    name: 'symlink',
    fixture: {
      dir: symlinkDir, workspace: symlinkWorkspace, home: symlinkHome, copilotHome: symlinkCopilot, plan: symlinkPlan,
      packet: symlinkPacket, cli: symlinkCli, runtime: symlinkRuntime, latestPath: symlinkLatestPath,
      recordPath: path.join(symlinkRuntime, 'reviews/records', `${symlinkLatest.id}.json`),
    },
    aliases: Array.from({ length: 8 }, (_, index) => `alias-src/copy-${index + 1}.js`),
  });

  for (const entry of cases) {
    const plan = loadPlan(entry.fixture.workspace, entry.fixture.plan, { home: entry.fixture.home });
    inflatePreparationRefs(entry.fixture, entry.aliases);
    const validated = validateReview({ workspace: entry.fixture.workspace, home: entry.fixture.home, copilotHome: entry.fixture.copilotHome, plan });
    const ready = reviewReadinessEvidence({ workspace: entry.fixture.workspace, home: entry.fixture.home, copilotHome: entry.fixture.copilotHome, planPath: entry.fixture.plan });
    const verified = runHarness(['verify', '--plan', entry.fixture.plan, '--base', 'HEAD', '--workspace', entry.fixture.workspace, '--copilot-home', entry.fixture.copilotHome, '--harness-home', entry.fixture.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify({ name: entry.name, aliases: entry.aliases, validated }));
    assert.equal(ready.ready, false, JSON.stringify({ name: entry.name, ready }));
    assert.notEqual(verified.status, 0, verified.stdout + verified.stderr);
  }
});

test('a matching malformed review base fails closed without throwing', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => {
    packet.scope = { ...packet.scope, base: '--bad' };
  }, record => {
    record.scope = { ...record.scope, base: '--bad' };
  });
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stdout + verified.stderr);
  assert.doesNotMatch(verified.stderr, /E_UNEXPECTED/);
  assert.equal(verified.stdout.trim().startsWith('{'), true, verified.stdout + verified.stderr);
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.equal(ready.binding?.scope, null, JSON.stringify(ready));
});

test('assemble, tour, and native binding reject a packet that drops a mandatory reviewer', t => {
  const f = fixture(t);
  const packet = f.prepare();
  assert.equal(f.assemble(packet).status, 0);
  const dropped = packet.required.find(id => id !== 'spec-flow-analyzer') || packet.required[0];
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  stored.required = stored.required.filter(id => id !== dropped);
  const { id, createdAt, ...value } = stored;
  const nextId = reviewHash(value);
  stored.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${nextId}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  const resultsFile = path.join(f.dir, 'dropped.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: nextId, results: stored.required.map(clean) }));
  const assembled = f.cli('assemble', '--plan', f.plan, '--packet', nextId, '--file', resultsFile);
  assert.notEqual(assembled.status, 0, assembled.stderr + assembled.stdout);
  const tourFile = path.join(f.dir, 'tour.json');
  fs.writeFileSync(tourFile, JSON.stringify({ ...tourInput(stored), packet: nextId }));
  const toured = f.cli('tour', '--packet', nextId, '--file', tourFile);
  assert.notEqual(toured.status, 0, toured.stderr + toured.stdout);

  const configured = requiredReviewFixture(t);
  fs.writeFileSync(path.join(configured.copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace: configured.workspace, home: configured.home, copilotHome: configured.copilotHome, input: { schema: 1, roots: [{ path: configured.copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const prepared = configured.cli('prepare', '--plan', configured.plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const live = JSON.parse(prepared.stdout);
  const liveDropped = live.required.find(id => id !== 'spec-flow-analyzer') || live.required[0];
  live.required = live.required.filter(id => id !== liveDropped);
  const liveValue = (({ id: _id, createdAt: _createdAt, ...rest }) => rest)(live);
  const liveId = reviewHash(liveValue);
  live.id = liveId;
  fs.writeFileSync(path.join(configured.runtime, 'reviews/packets', `${liveId}.json`), `${JSON.stringify(live, null, 2)}\n`);
  const binding = nativeReviewPacketBinding({ workspace: configured.workspace, home: configured.home, copilotHome: configured.copilotHome, packetId: liveId });
  assert.equal(binding.current, false, JSON.stringify(binding));
});

test('dropping an expected reviewer definition cannot assemble, validate, or ready a packet', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => {
    packet.preparation.sources = packet.preparation.sources.filter(source => source.path !== 'agents/spec-flow-analyzer.agent.md');
  });
  fs.writeFileSync(path.join(f.dir, 'results.json'), JSON.stringify({ packet: f.packet.id, results: (f.packet.required || []).map(clean) }));
  const assembled = f.cli('assemble', '--plan', f.plan, '--packet', f.packet.id, '--file', path.join(f.dir, 'results.json'));
  assert.notEqual(assembled.status, 0, assembled.stderr + assembled.stdout);
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, false);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
});

test('malformed finding entries fail closed without throwing', t => {
  for (const findings of [[null], [{}], [{ severity: 'P1' }]]) {
    const required = requiredReviewFixture(t);
    const plan = loadPlan(required.workspace, required.plan, { home: required.home });
    rewriteOptionalRecord(required, record => { record.findings = findings; });
    let validated;
    assert.doesNotThrow(() => { validated = validateReview({ workspace: required.workspace, home: required.home, copilotHome: required.copilotHome, plan }); });
    assert.equal(validated.pass, false, JSON.stringify({ findings, validated }));
    const requiredReady = reviewReadinessEvidence({ workspace: required.workspace, home: required.home, copilotHome: required.copilotHome, planPath: required.plan });
    assert.equal(requiredReady.ready, false, JSON.stringify({ findings, requiredReady }));

    const optional = optionalReviewFixture(t);
    rewriteOptionalRecord(optional, record => { record.findings = findings; });
    const optionalReady = reviewReadinessEvidence({ workspace: optional.workspace, home: optional.home, copilotHome: optional.copilotHome, planPath: optional.plan });
    assert.equal(optionalReady.ready, false, JSON.stringify({ findings, optionalReady }));
  }
});

test('non-array preparation sources fail closed without throwing', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => { packet.preparation.sources = { broken: true }; });
  fs.writeFileSync(path.join(f.dir, 'results.json'), JSON.stringify({ packet: f.packet.id, results: (f.packet.required || []).map(clean) }));
  const assembled = f.cli('assemble', '--plan', f.plan, '--packet', f.packet.id, '--file', path.join(f.dir, 'results.json'));
  assert.notEqual(assembled.status, 0, assembled.stderr + assembled.stdout);
  assert.doesNotMatch(assembled.stderr + assembled.stdout, /is not a function|E_UNEXPECTED/);
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.doesNotMatch(verified.stderr + verified.stdout, /is not a function|E_UNEXPECTED/);
});

test('optional-review validation rejects tampered declaredRequired obligations', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalRecord(f, record => { record.declaredRequired = ['code-review']; });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('malformed preparation source paths fail closed without throwing', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => {
    packet.preparation.sources = [...packet.preparation.sources, { origin: 'corpus', path: null, state: 'missing', sha256: null }];
  });
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.doesNotMatch(verified.stderr + verified.stdout, /ERR_INVALID_ARG_TYPE|E_UNEXPECTED/);
});

test('malformed document preparation checks fail closed without throwing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-document-checks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs').replace('required: []', 'required: [design]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD', '--domain', 'document');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${record.packet}.json`), 'utf8'));
  stored.preparation.checks = [null];
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  record.packet = stored.id;
  const { id: _id, recordedAt, ...value } = record;
  record.id = reviewHash(value);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: record.id }, null, 2)}\n`);
  const plan = loadPlan(workspace, planPath, { home });
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace, home, copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.doesNotMatch(verified.stderr + verified.stdout, /Cannot read properties of null|E_UNEXPECTED/);
});

test('tour line refs accept a captured source larger than four mebibytes', t => {
  const f = fixture(t);
  const line = 'export function run() { return 1; }\n';
  const pad = '// padding to exceed the four mebibyte line-count reread cap\n';
  const repeats = Math.ceil((5 * 1024 * 1024) / pad.length);
  fs.writeFileSync(path.join(f.workspace, 'src/example.js'), line + pad.repeat(repeats));
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const result = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test('review tour rejects line refs past the physical source lines', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const file = path.join(f.dir, 'tour.json');
  const extra = tourInput(packet);
  extra.context.components[0].source.line = 2;
  delete extra.context.components[0].source.symbol;
  fs.writeFileSync(file, JSON.stringify(extra));
  const extraLine = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.notEqual(extraLine.status, 0, extraLine.stderr + extraLine.stdout);
  assert.match(extraLine.stderr + extraLine.stdout, /source line is invalid/);
  fs.writeFileSync(path.join(f.workspace, 'src/empty.js'), '');
  const emptyPacket = f.prepare();
  const empty = tourInput(emptyPacket);
  empty.readingOrder[0].code.push({ path: 'src/empty.js' });
  empty.verification[0].refs.push({ path: 'src/empty.js', line: 1 });
  fs.writeFileSync(file, JSON.stringify(empty));
  const emptyLine = f.cli('tour', '--plan', f.plan, '--packet', emptyPacket.id, '--file', file);
  assert.notEqual(emptyLine.status, 0, emptyLine.stderr + emptyLine.stdout);
  assert.match(emptyLine.stderr + emptyLine.stdout, /source line is invalid/);
});

const finding = (fields = {}) => ({ file: 'src/example.js', line: 1, title: 'Missing guard', description: 'The input is unchecked.', suggested_fix: 'Validate the input.', severity: 'P1', confidence: 0.9, autofix_class: 'manual', evidence: ['src/example.js:1'], ...fields });

function git(workspace, args) {
  const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  assert.equal(result.status, 0, result.stderr || result.stdout || args.join(' '));
  return result.stdout.trim();
}

function rewriteLatestReview(workspace, home, planPath, mutate) {
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  mutate(record);
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  return { runtime, latestPath, recordPath: path.join(runtime, 'reviews/records', `${nextId}.json`), record };
}

test('verify rejects a review whose base covers fewer changed files than the verify base', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-base-mismatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace, { impacted: ['src/example.js', 'src/other.js'] });
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 1;\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'add other']);
  const older = git(workspace, ['rev-parse', 'HEAD~1']);
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 2;\n');
  git(workspace, ['add', 'src/other.js']);
  git(workspace, ['commit', '-qm', 'change other']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.deepEqual(packet.scope.changedFiles, ['src/example.js']);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const sameBase = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(sameBase.status, 0, sameBase.stderr + sameBase.stdout);
  const wide = runHarness(['verify', '--plan', planPath, '--base', older, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(wide.status, 0, wide.stderr + wide.stdout);
  const parsed = JSON.parse(wide.stdout);
  const reviews = (parsed.checks || []).find(check => check.id === 'required-reviews');
  const scope = (parsed.checks || []).find(check => check.id === 'scope');
  assert.equal(reviews?.status, 'failed', JSON.stringify(parsed));
  assert.deepEqual(scope?.changedFiles, ['src/example.js', 'src/other.js']);
});

test('required review keeps a stripped raw P1 visible to verify and readiness', t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const packet = f.prepare();
  const resultsFile = path.join(f.dir, 'p1.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map((reviewer, index) => ({ ...clean(reviewer), findings: index === 0 ? [finding()] : [] })) }));
  assert.equal(f.cli('assemble', '--plan', f.plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const honest = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(honest.critical.length > 0, true, JSON.stringify(honest));
  const honestVerify = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(honestVerify.status, 0, honestVerify.stderr + honestVerify.stdout);
  const honestParsed = JSON.parse(honestVerify.stdout);
  assert.equal((honestParsed.checks || []).find(check => check.id === 'critical-findings')?.status, 'failed', honestVerify.stdout);
  const rewritten = rewriteLatestReview(f.workspace, f.home, f.plan, record => {
    record.findings = [];
    if (record.counts) record.counts = { ...record.counts, P1: 0 };
  });
  assert.deepEqual(rewritten.record.findings, []);
  assert.equal((rewritten.record.results || []).some(result => (result.raw?.findings || []).some(item => item?.severity === 'P1' && item?.confidence >= 0.5)), true, JSON.stringify(rewritten.record.results));
  const stripped = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(stripped.critical.length > 0 || stripped.pass === false, true, JSON.stringify(stripped));
  const strippedVerify = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(strippedVerify.status, 0, strippedVerify.stderr + strippedVerify.stdout);
  const strippedParsed = JSON.parse(strippedVerify.stdout);
  const strippedFailed = (strippedParsed.checks || []).filter(check => check.status === 'failed');
  assert.equal(strippedFailed.some(check => check.id === 'critical-findings' || check.id === 'required-reviews'), true, strippedVerify.stdout);
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('optional review verify fails when the retained record is missing or corrupt', t => {
  const missing = optionalReviewFixture(t);
  fs.rmSync(missing.recordPath);
  const missingPlan = loadPlan(missing.workspace, missing.plan, { home: missing.home });
  const missingReview = validateReview({ workspace: missing.workspace, home: missing.home, copilotHome: missing.copilotHome, plan: missingPlan });
  assert.equal(missingReview.pass, false, JSON.stringify(missingReview));
  const missingVerify = runHarness(['verify', '--plan', missing.plan, '--base', 'HEAD', '--workspace', missing.workspace, '--copilot-home', missing.copilotHome, '--harness-home', missing.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(missingVerify.status, 0, missingVerify.stderr + missingVerify.stdout);
  assert.equal(proofPrerequisites({ workspace: missing.workspace, home: missing.home, copilotHome: missing.copilotHome, plan: missingPlan }).pass, false);

  const corrupt = optionalReviewFixture(t);
  fs.writeFileSync(corrupt.recordPath, '{corrupt');
  const corruptPlan = loadPlan(corrupt.workspace, corrupt.plan, { home: corrupt.home });
  const corruptReview = validateReview({ workspace: corrupt.workspace, home: corrupt.home, copilotHome: corrupt.copilotHome, plan: corruptPlan });
  assert.equal(corruptReview.pass, false, JSON.stringify(corruptReview));
  const corruptVerify = runHarness(['verify', '--plan', corrupt.plan, '--base', 'HEAD', '--workspace', corrupt.workspace, '--copilot-home', corrupt.copilotHome, '--harness-home', corrupt.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(corruptVerify.status, 0, corruptVerify.stderr + corruptVerify.stdout);
});

test('optional P1 review still fails verify after the retained record is deleted', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-p1-delete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map((reviewer, index) => ({ ...clean(reviewer), findings: index === 0 ? [finding()] : [] })) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  const honest = validateReview({ workspace, home, copilotHome, plan });
  assert.equal(honest.critical.length > 0, true, JSON.stringify(honest));
  const honestVerify = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(honestVerify.status, 0, honestVerify.stderr + honestVerify.stdout);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latest = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), 'utf8'));
  fs.rmSync(path.join(runtime, 'reviews/records', `${latest.id}.json`));
  const deleted = validateReview({ workspace, home, copilotHome, plan });
  assert.equal(deleted.pass, false, JSON.stringify(deleted));
  const deletedVerify = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(deletedVerify.status, 0, deletedVerify.stderr + deletedVerify.stdout);
  assert.equal(proofPrerequisites({ workspace, home, copilotHome, plan }).pass, false);
  assert.equal(reviewCoverageFacts({ workspace, home, copilotHome, plan }).pass, false);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, false);
});

test('malformed review findings do not mark a current tour stale', t => {
  const f = fixture(t);
  const packet = f.prepare();
  assert.equal(f.assemble(packet).status, 0);
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(tourInput(packet)));
  const authored = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(authored.status, 0, authored.stderr + authored.stdout);
  const before = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(before.tour?.status, 'current', JSON.stringify(before));
  rewriteLatestReview(f.workspace, f.home, f.plan, record => { delete record.findings; });
  const after = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(after.ready, false, JSON.stringify(after));
  assert.equal(after.tour?.status, 'current', JSON.stringify(after));
});

test('stale optional review does not fail verify solely because retained scope changed', t => {
  const f = optionalReviewFixture(t);
  fs.writeFileSync(path.join(f.workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('stale optional review does not fail verify solely because a captured base ref was deleted', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-deleted-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  git(workspace, ['branch', 'oldbase']);
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'oldbase');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  git(workspace, ['branch', '-D', 'oldbase']);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const ready = reviewReadinessEvidence({ workspace, home, copilotHome, planPath: plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('stale optional review does not fail verify solely because a newly matched review check appeared', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-new-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n.github/checks/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verifiedBefore = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verifiedBefore.status, 0, verifiedBefore.stderr + verifiedBefore.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile).status, 0);
  fs.mkdirSync(path.join(workspace, '.github/checks'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.github/checks/new.md'), '---\nname: new-coverage\n---\nRead the changed files.\n');
  const f = { workspace, home, copilotHome, plan };
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('required review still fails verify after a captured base ref is deleted', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-deleted-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  git(workspace, ['branch', 'oldbase']);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'oldbase');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const baseline = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(baseline.status, 0, baseline.stderr + baseline.stdout);
  git(workspace, ['branch', '-D', 'oldbase']);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('malformed preparation impact fails closed without throwing', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteRequiredPacket(f, packet => { packet.preparation.impact = { seeds: [{ dependents: [null] }] }; });
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.doesNotMatch(verified.stderr + verified.stdout, /Cannot read properties of null|E_UNEXPECTED/);
  assert.equal(verified.stdout.trim().startsWith('{'), true, verified.stdout + verified.stderr);
});

test('omitted-base verify rejects a required review whose recorded base covers a different changed-file set', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-omitted-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace, { impacted: ['src/example.js', 'src/other.js'] });
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 1;\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'add other']);
  const older = git(workspace, ['rev-parse', 'HEAD~1']);
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 2;\n');
  git(workspace, ['add', 'src/other.js']);
  git(workspace, ['commit', '-qm', 'change other']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', older);
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.deepEqual(packet.scope.changedFiles, ['src/example.js', 'src/other.js']);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(reviewCoverageFacts({ workspace, home, copilotHome, plan }).state, 'current');
  const omitted = runHarness(['verify', '--plan', planPath, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(omitted.status, 0, omitted.stderr + omitted.stdout);
  const omittedParsed = JSON.parse(omitted.stdout);
  assert.equal((omittedParsed.checks || []).find(check => check.id === 'required-reviews')?.status, 'failed', omitted.stdout);
  assert.deepEqual((omittedParsed.checks || []).find(check => check.id === 'scope')?.changedFiles, ['src/example.js']);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, false);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: null }).pass, false);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: 'HEAD' }).pass, false);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: older }).pass, true);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, false);
  assert.equal(proofPrerequisites({ workspace, home, copilotHome, plan }).pass, false);
  const withOlder = runHarness(['verify', '--plan', planPath, '--base', older, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(withOlder.status, 0, withOlder.stderr + withOlder.stdout);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: older }).pass, true);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, true);
  assert.equal(proofPrerequisites({ workspace, home, copilotHome, plan }).pass, true);
  assert.equal(reviewCoverageFacts({ workspace, home, copilotHome, plan }).pass, true);
});

test('same-commit non-HEAD review bases do not deadlock omitted-base verify or completion', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-same-head-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  git(workspace, ['branch', 'same-head']);
  git(workspace, ['tag', 'same-head-tag']);
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'same-head');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.scope.base, 'same-head');
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  const withRef = runHarness(['verify', '--plan', planPath, '--base', 'same-head', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(withRef.status, 0, withRef.stderr + withRef.stdout);
  const omitted = runHarness(['verify', '--plan', planPath, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(omitted.status, 0, omitted.stderr + omitted.stdout);
  const withHead = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(withHead.status, 0, withHead.stderr + withHead.stdout);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: 'HEAD' }).pass, true);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: 'same-head' }).pass, true);
  assert.equal(validateReview({ workspace, home, copilotHome, plan, base: 'same-head-tag' }).pass, true);
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, true);
  assert.equal(proofPrerequisites({ workspace, home, copilotHome, plan }).pass, true);
  assert.equal(reviewCoverageFacts({ workspace, home, copilotHome, plan }).pass, true);
});

test('optional review verify rejects structurally malformed retained findings and flow hops', t => {
  const malformedFinding = optionalReviewFixture(t);
  rewriteOptionalRecord(malformedFinding, record => {
    const bad = finding({ file: '../outside.js', severity: 'P2', title: 'Escaped finding path' });
    record.findings = [bad];
    for (const result of record.results || []) if (result.raw) result.raw.findings = [bad];
  });
  const malformedPlan = loadPlan(malformedFinding.workspace, malformedFinding.plan, { home: malformedFinding.home });
  const malformedValidated = validateReview({ workspace: malformedFinding.workspace, home: malformedFinding.home, copilotHome: malformedFinding.copilotHome, plan: malformedPlan });
  assert.equal(malformedValidated.pass, false, JSON.stringify(malformedValidated));
  const malformedVerified = runHarness(['verify', '--plan', malformedFinding.plan, '--base', 'HEAD', '--workspace', malformedFinding.workspace, '--copilot-home', malformedFinding.copilotHome, '--harness-home', malformedFinding.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(malformedVerified.status, 0, malformedVerified.stderr + malformedVerified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: malformedFinding.workspace, home: malformedFinding.home, copilotHome: malformedFinding.copilotHome, planPath: malformedFinding.plan }).ready, false);

  const absoluteFinding = optionalReviewFixture(t);
  rewriteOptionalRecord(absoluteFinding, record => {
    const bad = finding({ file: '/etc/passwd', severity: 'P2', title: 'Absolute finding path' });
    record.findings = [bad];
    for (const result of record.results || []) if (result.raw) result.raw.findings = [bad];
  });
  const absolutePlan = loadPlan(absoluteFinding.workspace, absoluteFinding.plan, { home: absoluteFinding.home });
  assert.equal(validateReview({ workspace: absoluteFinding.workspace, home: absoluteFinding.home, copilotHome: absoluteFinding.copilotHome, plan: absolutePlan }).pass, false);
  const absoluteVerified = runHarness(['verify', '--plan', absoluteFinding.plan, '--base', 'HEAD', '--workspace', absoluteFinding.workspace, '--copilot-home', absoluteFinding.copilotHome, '--harness-home', absoluteFinding.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(absoluteVerified.status, 0, absoluteVerified.stderr + absoluteVerified.stdout);

  const malformedHop = optionalReviewFixture(t);
  rewriteOptionalRecord(malformedHop, record => {
    const flow = (record.results || []).find(result => result.reviewer === 'spec-flow-analyzer');
    assert.equal(Boolean(flow?.raw?.flow_ledger), true, JSON.stringify(record.results));
    flow.raw.flow_ledger[0].path = ['../outside.js:1'];
  });
  const hopPlan = loadPlan(malformedHop.workspace, malformedHop.plan, { home: malformedHop.home });
  assert.equal(validateReview({ workspace: malformedHop.workspace, home: malformedHop.home, copilotHome: malformedHop.copilotHome, plan: hopPlan }).pass, false);
  const hopVerified = runHarness(['verify', '--plan', malformedHop.plan, '--base', 'HEAD', '--workspace', malformedHop.workspace, '--copilot-home', malformedHop.copilotHome, '--harness-home', malformedHop.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(hopVerified.status, 0, hopVerified.stderr + hopVerified.stdout);

  const staleLine = optionalReviewFixture(t);
  rewriteOptionalRecord(staleLine, record => {
    const stale = finding({ line: 999, severity: 'P2', title: 'Stale retained line' });
    record.findings = [stale];
    for (const result of record.results || []) if (result.raw) result.raw.findings = [stale];
  });
  const stalePlan = loadPlan(staleLine.workspace, staleLine.plan, { home: staleLine.home });
  assert.equal(validateReview({ workspace: staleLine.workspace, home: staleLine.home, copilotHome: staleLine.copilotHome, plan: stalePlan }).pass, true);
  const staleVerified = runHarness(['verify', '--plan', staleLine.plan, '--base', 'HEAD', '--workspace', staleLine.workspace, '--copilot-home', staleLine.copilotHome, '--harness-home', staleLine.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(staleVerified.status, 0, staleVerified.stderr + staleVerified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: staleLine.workspace, home: staleLine.home, copilotHome: staleLine.copilotHome, planPath: staleLine.plan }).ready, false);
});

test('omitted-base prepare and HEAD verify treat a null recorded base as the default HEAD comparison', t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const prepared = f.cli('prepare', '--plan', f.plan);
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.scope.base, null);
  assert.equal(f.assemble(packet).status, 0);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const omitted = runHarness(['verify', '--plan', f.plan, '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(omitted.status, 0, omitted.stderr + omitted.stdout);
  const withHead = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(withHead.status, 0, withHead.stderr + withHead.stdout);
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, base: 'HEAD' }).pass, true);
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, base: null }).pass, true);
});

test('required review consume-time validation rejects a stripped flow ledger', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  rewriteLatestReview(f.workspace, f.home, f.plan, record => {
    const flow = (record.results || []).find(result => result.reviewer === 'spec-flow-analyzer');
    assert.equal(Boolean(flow?.raw?.flow_ledger), true, JSON.stringify(record.results));
    delete flow.raw.flow_ledger;
  });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
});

test('required review consume-time validation keeps a malformed raw P1 from passing verify', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  rewriteLatestReview(f.workspace, f.home, f.plan, record => {
    record.findings = [];
    if (record.counts) record.counts = { ...record.counts, P1: 0 };
    for (const result of record.results || []) {
      if (result.raw) result.raw.findings = [finding({ confidence: null, evidence: [] })];
    }
  });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass === false || validated.critical.length > 0, true, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
  assert.equal(proofPrerequisites({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, false);
});

test('required review consume-time validation rejects non-string residual risks and testing gaps', t => {
  for (const field of ['residual_risks', 'testing_gaps']) {
    const f = requiredReviewFixture(t);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    rewriteLatestReview(f.workspace, f.home, f.plan, record => {
      for (const result of record.results || []) {
        if (result.raw) result.raw[field] = [1];
      }
    });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    assert.equal(validated.pass, false, JSON.stringify({ field, validated }));
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
    assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
  }
});

test('optional review verify rejects structurally invalid captured packet scope', t => {
  for (const mutate of [
    packet => { packet.scope = { ...packet.scope, policyDigest: [packet.scope.policyDigest] }; },
    packet => { packet.scope = { ...packet.scope, head: 'not-a-git-head' }; },
  ]) {
    const f = optionalReviewFixture(t);
    rewriteOptionalPacket(f, mutate);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
    assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
  }
});

function rewriteEvidenceVerifiedAt(workspace, home, verifiedAt) {
  const runtime = checkoutRuntimeDir(workspace, { home });
  const evidenceDir = path.join(runtime, 'evidence');
  for (const name of fs.readdirSync(evidenceDir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(evidenceDir, name);
    const evidence = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!evidence.verifiedAt) continue;
    evidence.verifiedAt = verifiedAt;
    fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
  }
}

test('readiness and review facts honor a policy evidence TTL longer than the default', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-ttl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.mkdirSync(path.join(workspace, '.ae-project'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.ae-project/policy.yaml'), 'version: 1\nenforcement: enforce\ngate_ttl_minutes: 30\nevidence_ttl_hours: 48\nexemptions: []\nwaivers: []\n');
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  rewriteEvidenceVerifiedAt(workspace, home, new Date(Date.now() - 30 * 3600e3).toISOString());
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, true);
  assert.equal(reviewCoverageFacts({ workspace, home, copilotHome, plan }).pass, true);
  assert.equal(proofPrerequisites({ workspace, home, copilotHome, plan }).pass, true);
});

test('optional review verify rejects an aggregate-only escaped finding path', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalRecord(f, record => {
    record.findings = [finding({ file: '../outside.js', severity: 'P2', title: 'Escaped aggregate finding path' })];
  });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
});

test('optional review verify rejects structurally malformed retained covering tests', t => {
  for (const covering of ['../outside.test.mjs', '/tmp/outside.test.mjs', 'src/example.js']) {
    const f = optionalReviewFixture(t);
    rewriteOptionalRecord(f, record => {
      const flow = (record.results || []).find(result => result.reviewer === 'spec-flow-analyzer');
      assert.equal(Boolean(flow?.raw?.flow_ledger), true, JSON.stringify(record.results));
      flow.raw.flow_ledger[0].test = covering;
    });
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    assert.equal(validated.pass, false, JSON.stringify({ covering, validated }));
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
    assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
  }
  const missing = optionalReviewFixture(t);
  rewriteOptionalRecord(missing, record => {
    const flow = (record.results || []).find(result => result.reviewer === 'spec-flow-analyzer');
    assert.equal(Boolean(flow?.raw?.flow_ledger), true, JSON.stringify(record.results));
    flow.raw.flow_ledger[0].test = 'test/missing.test.mjs';
  });
  const missingPlan = loadPlan(missing.workspace, missing.plan, { home: missing.home });
  assert.equal(validateReview({ workspace: missing.workspace, home: missing.home, copilotHome: missing.copilotHome, plan: missingPlan }).pass, true);
  const missingVerified = runHarness(['verify', '--plan', missing.plan, '--base', 'HEAD', '--workspace', missing.workspace, '--copilot-home', missing.copilotHome, '--harness-home', missing.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(missingVerified.status, 0, missingVerified.stderr + missingVerified.stdout);
});

test('optional review validation accepts a current v1 empty required record', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-v1-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const plan = loadPlan(workspace, planPath, { home });
  const scope = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  const value = {
    version: 1,
    plan: planPath,
    scope,
    required: [],
    coverage: { complete: true, missing: [], collected: 0, expected: 0 },
    findings: [],
    results: [],
  };
  const id = recordHash(value);
  const runtime = checkoutRuntimeDir(workspace, { home });
  fs.mkdirSync(path.join(runtime, 'reviews/records'), { recursive: true });
  fs.mkdirSync(path.join(runtime, 'reviews/latest'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${id}.json`), `${JSON.stringify({ ...value, id, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), `${JSON.stringify({ version: 1, id }, null, 2)}\n`);
  const validated = validateReview({ workspace, home, copilotHome, plan });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  assert.equal(reviewReadinessEvidence({ workspace, home, copilotHome, planPath }).ready, true);
});

test('empty-required readiness binds the verified evidence base after an older-base verify', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-empty-required-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace, { impacted: ['src/example.js', 'src/other.js'] });
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 1;\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'add other']);
  const older = git(workspace, ['rev-parse', 'HEAD~1']);
  fs.writeFileSync(path.join(workspace, 'src/other.js'), 'export const other = 2;\n');
  git(workspace, ['add', 'src/other.js']);
  git(workspace, ['commit', '-qm', 'change other']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const olderVerify = runHarness(['verify', '--plan', planPath, '--base', older, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(olderVerify.status, 0, olderVerify.stderr + olderVerify.stdout);
  const noRecord = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
  assert.deepEqual(noRecord.binding?.scope?.changedFiles, ['src/example.js', 'src/other.js'], JSON.stringify(noRecord));

  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.deepEqual(packet.scope.changedFiles, ['src/example.js']);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const headReady = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
  assert.equal(headReady.ready, false, JSON.stringify(headReady));

  const runtime = checkoutRuntimeDir(workspace, { home });
  const plan = loadPlan(workspace, planPath, { home });
  const headScope = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  const value = {
    version: 1,
    plan: planPath,
    scope: headScope,
    required: [],
    coverage: { complete: true, missing: [], collected: 0, expected: 0 },
    findings: [],
    results: [],
  };
  const id = recordHash(value);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${id}.json`), `${JSON.stringify({ ...value, id, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), `${JSON.stringify({ version: 1, id }, null, 2)}\n`);
  const v1Ready = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
  assert.equal(v1Ready.ready, false, JSON.stringify(v1Ready));
});

test('malformed document preparation refs fail closed without throwing', t => {
  for (const refs of [[null], { broken: true }]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-document-refs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const workspace = path.join(dir, 'product');
    const home = path.join(dir, 'home');
    const copilotHome = path.join(dir, 'copilot');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
    fs.writeFileSync(path.join(workspace, 'README.md'), '# Product\n\nCurrent behavior.\n');
    const planPath = writeVersionedPlan(workspace);
    fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
    initGit(workspace);
    fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
    assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
    const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
    const prepared = cli('prepare', '--domain', 'document', '--file', 'README.md', '--base', 'HEAD', '--plan', planPath);
    assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
    const packet = JSON.parse(prepared.stdout);
    const resultsFile = path.join(dir, 'results.json');
    fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map((reviewer, index) => ({ ...clean(reviewer), findings: index === 0 ? [finding({ file: 'README.md', evidence: ['README.md:1'] })] : [] })) }));
    assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
    const runtime = checkoutRuntimeDir(workspace, { home });
    const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
    const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
    const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
    const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${record.packet}.json`), 'utf8'));
    stored.preparation.refs = refs;
    const { id, createdAt, ...packetValue } = stored;
    stored.id = reviewHash(packetValue);
    fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
    record.packet = stored.id;
    const { id: _id, recordedAt, ...value } = record;
    record.id = reviewHash(value);
    fs.writeFileSync(path.join(runtime, 'reviews/records', `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: record.id }, null, 2)}\n`);
    const plan = loadPlan(workspace, planPath, { home });
    let validated;
    assert.doesNotThrow(() => { validated = validateReview({ workspace, home, copilotHome, plan }); }, JSON.stringify(refs));
    assert.equal(validated.pass, false, JSON.stringify({ refs, validated }));
    const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
    assert.doesNotMatch(verified.stderr + verified.stdout, /Cannot read properties of null|is not a function|E_UNEXPECTED/);
    assert.doesNotThrow(() => reviewReadinessEvidence({ workspace, home, copilotHome, planPath }), JSON.stringify(refs));
  }
});

test('non-array document scope files fail closed without throwing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-document-scope-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Product\n\nCurrent behavior.\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--domain', 'document', '--file', 'README.md', '--base', 'HEAD', '--plan', planPath);
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${record.packet}.json`), 'utf8'));
  stored.scope = { ...stored.scope, files: { broken: true } };
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  record.packet = stored.id;
  record.scope = stored.scope;
  const { id: _id, recordedAt, ...value } = record;
  record.id = reviewHash(value);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: record.id }, null, 2)}\n`);
  const plan = loadPlan(workspace, planPath, { home });
  let validated;
  assert.doesNotThrow(() => { validated = validateReview({ workspace, home, copilotHome, plan }); });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.doesNotMatch(verified.stderr + verified.stdout, /map is not a function|E_UNEXPECTED/);
});

test('optional review rejects a record that claims adaptive metadata the packet does not have', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalRecord(f, record => {
    record.adaptive = { schema: 1, policyRevision: 'forged', independentReview: true };
  });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  assert.equal(ready.ready, false, JSON.stringify(ready));
});

test('optional review rejects a packet whose declaredRequired disagrees with the record', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalPacket(f, packet => { packet.declaredRequired = ['code-review']; });
  rewriteOptionalRecord(f, record => { record.declaredRequired = []; });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional adaptive review rejects a record that omits packet adaptive metadata', async t => {
  const f = optionalReviewFixture(t);
  fs.writeFileSync(path.join(f.copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, input: { schema: 1, roots: [{ path: f.copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const packet = prepareReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, base: 'HEAD' });
  assert.equal(packet.adaptive?.independentReview, true, JSON.stringify(packet.adaptive));
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  const sessionId = 'observed-review-session-c1d';
  writeSession(f.workspace, { sessionId, activePlan: plan.path }, false, { home: f.home });
  const observed = await observeNativeSpecialist({
    workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, configured: true,
    policy: decisionPolicyFromDiscovery(discoveryPolicy({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome })),
    payload: {
      cwd: f.workspace, session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: `review-${packet.id}`,
      tool_input: { subagent_type: 'acme-reviewer', prompt: `Review packet ${packet.id}` },
      tool_response: { content: JSON.stringify({ schema: 1, packet: packet.id, results }) }, success: true,
    },
  });
  assert.equal(observed.reviewObserved, true, observed.reason);
  const assembled = assembleReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(assembled.coverage.complete, true, JSON.stringify(assembled.coverage));
  const latest = JSON.parse(fs.readFileSync(f.latestPath, 'utf8'));
  f.recordPath = path.join(f.runtime, 'reviews/records', `${latest.id}.json`);
  f.packet = packet;
  rewriteOptionalRecord(f, record => { delete record.adaptive; });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional verify rejects a changed-file preparation ref whose digest is not the captured hash', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalPacket(f, packet => {
    const ref = packet.preparation.refs.find(entry => entry.path === 'src/example.js');
    assert.ok(ref, JSON.stringify(packet.preparation.refs));
    ref.sha256 = '0'.repeat(64);
  });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional verify rejects a changed-file preparation ref marked missing while the file still exists', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalPacket(f, packet => {
    const ref = packet.preparation.refs.find(entry => entry.path === 'src/example.js');
    assert.ok(ref, JSON.stringify(packet.preparation.refs));
    ref.state = 'missing';
    ref.sha256 = null;
  });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional verify rejects plan-bound document refs that keep only a path', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-document-path-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Product\n\nCurrent behavior.\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verifiedBefore = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verifiedBefore.status, 0, verifiedBefore.stderr + verifiedBefore.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--domain', 'document', '--file', 'README.md', '--base', 'HEAD', '--plan', planPath);
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${record.packet}.json`), 'utf8'));
  stored.preparation.refs = stored.preparation.refs.map(ref => ({ path: ref.path }));
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  record.packet = stored.id;
  const { id: _id, recordedAt, ...value } = record;
  record.id = reviewHash(value);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: record.id }, null, 2)}\n`);
  const plan = loadPlan(workspace, planPath, { home });
  const validated = validateReview({ workspace, home, copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional review of a deleted prose file still assembles and does not fail verify', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-deleted-prose-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Product\n\nCurrent behavior.\n');
  const plan = writeVersionedPlan(workspace, { impacted: ['README.md'] });
  initGit(workspace);
  fs.unlinkSync(path.join(workspace, 'README.md'));
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verifiedBefore = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verifiedBefore.status, 0, verifiedBefore.stderr + verifiedBefore.stdout);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.preparation.refs.some(ref => ref.path === 'README.md' && ref.state === 'missing' && ref.sha256 === null), true, JSON.stringify(packet.preparation.refs));
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const verified = runHarness(['verify', '--plan', plan, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('required verify rejects a review whose symbolic base moved to a different commit', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-moved-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('reviews:\n  required: []', 'reviews:\n  required: [code-review]'));
  initGit(workspace);
  git(workspace, ['branch', 'oldbase', 'HEAD']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  git(workspace, ['add', 'src/example.js']);
  git(workspace, ['commit', '-qm', 'first change']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 2; }\n');
  git(workspace, ['add', 'src/example.js']);
  git(workspace, ['commit', '-qm', 'second change']);
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'oldbase');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  assert.equal(packet.scope.base, 'oldbase');
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: packet.required.map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const verifiedBefore = runHarness(['verify', '--plan', planPath, '--base', 'oldbase', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verifiedBefore.status, 0, verifiedBefore.stderr + verifiedBefore.stdout);
  git(workspace, ['branch', '-f', 'oldbase', 'HEAD~1']);
  const plan = loadPlan(workspace, planPath, { home });
  const validated = validateReview({ workspace, home, copilotHome, plan, base: 'oldbase' });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'oldbase', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('in-process standalone document review binds the selected home policy digest', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-document-home-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Product\n');
  initGit(workspace);
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const prior = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME, COPILOT_HOME: process.env.COPILOT_HOME };
  delete process.env.AE_HOME;
  delete process.env.HARNESS_HOME;
  delete process.env.COPILOT_HOME;
  t.after(() => {
    if (prior.AE_HOME === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prior.AE_HOME;
    if (prior.HARNESS_HOME === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prior.HARNESS_HOME;
    if (prior.COPILOT_HOME === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = prior.COPILOT_HOME;
  });
  const digestWithHome = proofPolicyDigest(workspace, copilotHome, home);
  const packet = prepareReview({ workspace, home, copilotHome, kind: 'document', files: ['README.md'], base: 'HEAD' });
  assert.equal(packet.scope.policyDigest, digestWithHome);
  const assembled = assembleReview({ workspace, home, copilotHome, packetId: packet.id, input: { packet: packet.id, results: packet.required.map(clean) } });
  assert.equal(assembled.coverage.complete, true, JSON.stringify(assembled.coverage));
  const authority = path.join(projectStoreDir(workspace, { home }), 'authority');
  fs.mkdirSync(authority, { recursive: true });
  fs.writeFileSync(path.join(authority, 'policy.yaml'), 'version: 1\nenforcement: warn\nevidence_ttl_hours: 48\n');
  assert.notEqual(proofPolicyDigest(workspace, copilotHome, home), digestWithHome);
  assert.throws(() => assembleReview({ workspace, home, copilotHome, packetId: packet.id, input: { packet: packet.id, results: packet.required.map(clean) } }), /stale/);
});

test('optional verify still passes after committing deletion of a selected context file when the dirty digest is unchanged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-context-delete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'src/context.js'), 'export const context = 1;\n');
  const planPath = writeVersionedPlan(workspace, { impacted: ['src/example.js', 'src/context.js'] });
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD', '--file', 'src/example.js', '--file', 'src/context.js');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  const before = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  git(workspace, ['rm', '-q', 'src/context.js']);
  git(workspace, ['commit', '-qm', 'delete context']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  const after = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  assert.deepEqual(after.changedFiles, before.changedFiles);
  assert.equal(after.workspaceDigest, before.workspaceDigest);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional verify still passes after committing a selected context file when the dirty digest is unchanged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-context-commit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  fs.writeFileSync(path.join(workspace, 'src/context.js'), 'export const context = 1;\n');
  const planPath = writeVersionedPlan(workspace, { impacted: ['src/example.js', 'src/context.js'] });
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD', '--file', 'src/example.js', '--file', 'src/context.js');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  const before = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  fs.writeFileSync(path.join(workspace, 'src/context.js'), 'export const context = 2;\n');
  git(workspace, ['add', 'src/context.js']);
  git(workspace, ['commit', '-qm', 'commit context change']);
  const after = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  assert.deepEqual(after.changedFiles, before.changedFiles);
  assert.equal(after.workspaceDigest, before.workspaceDigest);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional retained reviews accept historical scopes that omit baseCommit', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalPacket(f, packet => { delete packet.scope.baseCommit; });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);

  const v1 = optionalReviewFixture(t);
  const v1Plan = loadPlan(v1.workspace, v1.plan, { home: v1.home });
  const originScope = { ...currentReviewScope(v1.workspace, v1Plan, 'HEAD', v1.copilotHome) };
  delete originScope.baseCommit;
  const value = { version: 1, plan: v1.plan, scope: originScope, required: [], coverage: { complete: true, missing: [], collected: 0, expected: 0 }, findings: [], results: [] };
  const id = recordHash(value);
  fs.writeFileSync(path.join(v1.runtime, 'reviews/records', `${id}.json`), `${JSON.stringify({ ...value, id, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(v1.latestPath, `${JSON.stringify({ version: 1, id }, null, 2)}\n`);
  assert.equal(validateReview({ workspace: v1.workspace, home: v1.home, copilotHome: v1.copilotHome, plan: v1Plan }).pass, true);
  const v1Verified = runHarness(['verify', '--plan', v1.plan, '--base', 'HEAD', '--workspace', v1.workspace, '--copilot-home', v1.copilotHome, '--harness-home', v1.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(v1Verified.status, 0, v1Verified.stderr + v1Verified.stdout);
});

test('required reviews still reject historical scopes that omit baseCommit', t => {
  const f = requiredReviewFixture(t);
  rewriteRequiredPacket(f, packet => { delete packet.scope.baseCommit; });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional adaptive packets that omit baseCommit can still observe and assemble', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-adaptive-legacy-commit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace, home, copilotHome, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ workspace, home, copilotHome, plan, base: 'HEAD' });
  assert.equal(packet.adaptive?.independentReview, true);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  delete stored.scope.baseCommit;
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  assert.equal(nativeReviewPacketBinding({ workspace, home, copilotHome, packetId: stored.id }).current, true);
  const results = stored.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  writeSession(workspace, { sessionId: 'observed-review-session-docs-legacy', activePlan: plan.path }, false, { home });
  const observed = await observeNativeSpecialist({
    workspace, home, copilotHome, configured: true,
    policy: decisionPolicyFromDiscovery(discoveryPolicy({ workspace, home, copilotHome })),
    payload: {
      cwd: workspace, session_id: 'observed-review-session-docs-legacy', hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: `review-${stored.id}`,
      tool_input: { subagent_type: 'acme-reviewer', prompt: `Review packet ${stored.id}` },
      tool_response: { content: JSON.stringify({ schema: 1, packet: stored.id, results }) }, success: true,
    },
  });
  assert.equal(observed.reviewObserved, true, observed.reason);
  const assembled = assembleReview({ workspace, home, copilotHome, plan, packetId: stored.id, input: { packet: stored.id, results } });
  assert.equal(assembled.coverage.complete, true, JSON.stringify(assembled.coverage));
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
});

test('required adaptive packets that omit baseCommit still fail closed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-required-adaptive-legacy-commit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace, home, copilotHome, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ workspace, home, copilotHome, plan, base: 'HEAD' });
  assert.equal(packet.adaptive?.independentReview, true);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  delete stored.scope.baseCommit;
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  assert.equal(nativeReviewPacketBinding({ workspace, home, copilotHome, packetId: stored.id }).current, false);
});

test('an unassembled packet that omits baseCommit can still assemble against the current scope', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-legacy-unassembled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${packet.id}.json`), 'utf8'));
  delete stored.scope.baseCommit;
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: stored.id, results: (stored.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', planPath, '--packet', stored.id, '--file', resultsFile);
  assert.equal(assembled.status, 0, assembled.stderr + assembled.stdout);
  const latest = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  const packetAfter = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), 'utf8'));
  assert.equal(Object.hasOwn(packetAfter.scope, 'baseCommit'), false);
  assert.equal(Object.hasOwn(record.scope, 'baseCommit'), false);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional review stays valid after a previously reviewed source is deleted', t => {
  const f = optionalReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  fs.unlinkSync(path.join(f.workspace, 'src/example.js'));
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
});

test('review tour escapes backslash so authored markdown cannot open an external link', t => {
  const f = fixture(t);
  const packet = f.prepare();
  const input = tourInput(packet);
  input.purpose = '\\[src/example.js:1\\](https://example.invalid)';
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(input));
  const result = f.cli('tour', '--plan', f.plan, '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const markdown = fs.readFileSync(path.join(runtime, JSON.parse(result.stdout).markdownPath), 'utf8');
  const purposeLine = markdown.split('\n').find(line => line.includes('example.invalid'));
  assert.equal(purposeLine, '\\\\\\[src/example.js:1\\\\\\](https://example.invalid)');
});

test('retained optional adaptive review still validates after the reviewer definition changes', async t => {
  const f = optionalReviewFixture(t);
  fs.writeFileSync(path.join(f.copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, input: { schema: 1, roots: [{ path: f.copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const packet = prepareReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  const sessionId = 'observed-review-session-w3';
  writeSession(f.workspace, { sessionId, activePlan: plan.path }, false, { home: f.home });
  const observed = await observeNativeSpecialist({
    workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, configured: true,
    policy: decisionPolicyFromDiscovery(discoveryPolicy({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome })),
    payload: {
      cwd: f.workspace, session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: `review-${packet.id}`,
      tool_input: { subagent_type: 'acme-reviewer', prompt: `Review packet ${packet.id}` },
      tool_response: { content: JSON.stringify({ schema: 1, packet: packet.id, results }) }, success: true,
    },
  });
  assert.equal(observed.reviewObserved, true, observed.reason);
  const assembled = assembleReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(assembled.coverage.complete, true, JSON.stringify(assembled.coverage));
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  fs.appendFileSync(path.join(f.copilotHome, 'agents/acme-reviewer.agent.md'), '\nUpdated reviewer definition.\n');
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan, requireHandoff: true }).pass, false);
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, false);
});

test('review tour source order stays current across locales', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-tour-locale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('reviews:\n  required: []', 'reviews:\n  required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/ä.js'), 'export const ae = 1;\n');
  fs.writeFileSync(path.join(workspace, 'src/z.js'), 'export const z = 1;\n');
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'context files']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const helper = path.join(dir, 'tour-locale.mjs');
  fs.writeFileSync(helper, `import fs from 'node:fs';
import { loadPlan } from ${JSON.stringify(new URL('../lib/plan-parse.mjs', import.meta.url).href)};
import { currentReviewScope } from ${JSON.stringify(new URL('../lib/review.mjs', import.meta.url).href)};
import { createReviewTour, validateReviewTour } from ${JSON.stringify(new URL('../lib/review-tour.mjs', import.meta.url).href)};
const state = JSON.parse(fs.readFileSync(process.env.TOUR_STATE, 'utf8'));
const plan = loadPlan(state.workspace, state.planPath, { home: state.home });
const packet = JSON.parse(fs.readFileSync(state.packetPath, 'utf8'));
const currentScope = currentReviewScope(state.workspace, plan, 'HEAD', state.copilotHome);
if (process.env.TOUR_MODE === 'create') {
  const created = createReviewTour({ workspace: state.workspace, home: state.home, packet, input: state.input, currentScope, plan, copilotHome: state.copilotHome });
  process.stdout.write(JSON.stringify({ id: created.id, sources: created.sources.map(ref => ref.path) }));
} else {
  const validated = validateReviewTour({ workspace: state.workspace, home: state.home, packet, currentScope, plan, copilotHome: state.copilotHome });
  process.stdout.write(JSON.stringify(validated));
}
`);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const changed = { path: 'src/example.js', line: 1 };
  const input = {
    schema: 1, packet: packet.id, purpose: 'Return the stored value', before: 'The value was missing.', after: 'The function returns the stored value.',
    context: {
      summary: 'The request reads the exported value.',
      components: [
        { id: 'request', label: 'Request', role: 'changed', source: changed },
        { id: 'unicode', label: 'Unicode context', role: 'context', source: { path: 'src/ä.js', line: 1 } },
        { id: 'zed', label: 'Zed context', role: 'context', source: { path: 'src/z.js', line: 1 } },
      ],
      edges: [{ from: 'request', to: 'unicode', claim: 'Reads context', kind: 'observed', evidence: [changed, { path: 'src/ä.js', line: 1 }, { path: 'src/z.js', line: 1 }] }],
    },
    readingOrder: [{ step: 'Read the exported function.', component: 'request', code: [changed] }],
    verification: [{ claim: 'The exported function returns the stored value.', refs: [changed, { path: 'src/ä.js', line: 1 }, { path: 'src/z.js', line: 1 }] }],
    risks: [], questions: ['Is the returned value the intended contract?'],
  };
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ workspace, home, copilotHome, planPath, packetPath: path.join(runtime, 'reviews/packets', `${packet.id}.json`), input }));
  const created = spawnSync(process.execPath, [helper], { cwd: workspace, env: { ...process.env, TOUR_STATE: statePath, TOUR_MODE: 'create', LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(created.status, 0, created.stderr + created.stdout);
  const swedish = spawnSync(process.execPath, [helper], { cwd: workspace, env: { ...process.env, TOUR_STATE: statePath, TOUR_MODE: 'validate', LC_ALL: 'sv_SE.UTF-8', LANG: 'sv_SE.UTF-8', HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(swedish.status, 0, swedish.stderr + swedish.stdout);
  const validated = JSON.parse(swedish.stdout);
  assert.equal(validated.pass, true, JSON.stringify(validated));
});

function inflateOptionalAliasRefs(f, aliases) {
  rewriteOptionalPacket(f, packet => {
    const original = packet.preparation.refs.find(ref => ref.path === 'src/example.js') || packet.preparation.refs[0];
    for (const alias of aliases) {
      const bytes = fs.readFileSync(path.join(f.workspace, alias));
      packet.preparation.refs.push({
        ...original,
        path: alias,
        state: 'regular',
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      });
    }
  });
}

test('optional verify rejects case-variant, reserved, and symlink-ancestor preparation refs', t => {
  const caseFixture = optionalReviewFixture(t);
  if (caseInsensitiveWorkspace(caseFixture.workspace)) {
    inflateOptionalAliasRefs(caseFixture, ['Src/example.js']);
    const plan = loadPlan(caseFixture.workspace, caseFixture.plan, { home: caseFixture.home });
    assert.equal(validateReview({ workspace: caseFixture.workspace, home: caseFixture.home, copilotHome: caseFixture.copilotHome, plan }).pass, false);
    const verified = runHarness(['verify', '--plan', caseFixture.plan, '--base', 'HEAD', '--workspace', caseFixture.workspace, '--copilot-home', caseFixture.copilotHome, '--harness-home', caseFixture.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }

  const gitFixture = optionalReviewFixture(t);
  if (fs.existsSync(path.join(gitFixture.workspace, '.GIT/HEAD'))) {
    inflateOptionalAliasRefs(gitFixture, ['.GIT/HEAD']);
    const plan = loadPlan(gitFixture.workspace, gitFixture.plan, { home: gitFixture.home });
    assert.equal(validateReview({ workspace: gitFixture.workspace, home: gitFixture.home, copilotHome: gitFixture.copilotHome, plan }).pass, false);
    const verified = runHarness(['verify', '--plan', gitFixture.plan, '--base', 'HEAD', '--workspace', gitFixture.workspace, '--copilot-home', gitFixture.copilotHome, '--harness-home', gitFixture.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-symlink-refs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, 'src/copy-1.js'), 'export const copy1 = 1;\n');
  addReviewSourceAlias(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const f = { workspace, home, copilotHome, plan: planPath, packet, runtime, latestPath, recordPath: path.join(runtime, 'reviews/records', `${latest.id}.json`) };
  inflateOptionalAliasRefs(f, ['alias-src/copy-1.js']);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, false);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

const chmodChecksUnsupported = process.platform === 'win32' || process.getuid?.() === 0
  ? 'chmod is not enforced for this user or platform'
  : false;

function withUnreadableChecks(t, workspace, run) {
  const checksDir = path.join(workspace, '.github/checks');
  fs.mkdirSync(checksDir, { recursive: true });
  const restore = () => {
    if (fs.existsSync(checksDir)) fs.chmodSync(checksDir, 0o755);
  };
  t.after(restore);
  fs.chmodSync(checksDir, 0o000);
  try { return run(checksDir); }
  finally { restore(); }
}

test('required review fails validate, readiness, and verify after product checks become unreadable', { skip: chmodChecksUnsupported }, t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  assert.equal(reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan }).ready, true);
  withUnreadableChecks(t, f.workspace, () => {
    const covered = f.packet.preparation.refs.map(ref => ref.path);
    const discovery = discoverReviewChecks(f.workspace, covered);
    assert.ok(discovery.failures.includes('product checks unreadable'), JSON.stringify(discovery.failures));
    assert.equal(packetCoversMandatoryReviewers(f.workspace, plan, f.packet), false);
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.equal(ready.ready, false, JSON.stringify(ready));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  });
});

test('prepare still publishes a diagnostic packet while product checks are unreadable', { skip: chmodChecksUnsupported }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-unreadable-prepare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  withUnreadableChecks(t, workspace, () => {
    const prepared = spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', 'prepare', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
    assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
    const packet = JSON.parse(prepared.stdout);
    assert.ok(packet.preparation.failures.includes('product checks unreadable'), JSON.stringify(packet.preparation.failures));
  });
});

test('optional review still verifies after product checks become unreadable', { skip: chmodChecksUnsupported }, t => {
  const f = optionalReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  withUnreadableChecks(t, f.workspace, () => {
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, true, JSON.stringify(validated));
    assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  });
});

test('required review still fails after a newly readable matching product check appears', t => {
  const f = requiredReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  fs.mkdirSync(path.join(f.workspace, '.github/checks'), { recursive: true });
  fs.writeFileSync(path.join(f.workspace, '.github/checks/js-style.md'), '---\nname: js-style\nglobs: ["**/*.js"]\n---\nCheck JS style.\n');
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

function committedRequiredCheckFixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-committed-checks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspace, rel), body);
  }
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'commit review checks']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  return { dir, workspace, home, copilotHome, plan: planPath, packet, cli, runtime, latestPath, assembled, resultsFile };
}

function rewriteLatestOk(f) {
  const latest = JSON.parse(fs.readFileSync(f.latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  record.status = 'ok';
  record.failures = [];
  record.coverage = { ...(record.coverage || {}), complete: true, missing: [] };
  const { id, recordedAt, ...value } = record;
  record.id = reviewHash(value);
  fs.writeFileSync(path.join(f.runtime, 'reviews/records', `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(f.latestPath, `${JSON.stringify({ version: record.version, id: record.id }, null, 2)}\n`);
}

function rewritePacketFailures(f, failures) {
  const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
  packet.preparation.failures = failures;
  const { id, createdAt, ...packetValue } = packet;
  packet.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${packet.id}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  f.packet = packet;
  fs.writeFileSync(f.resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  return packet;
}

test('optional retained reviews reject captured check refs that omit origin, state, or digest', t => {
  const f = optionalReviewFixture(t);
  rewriteOptionalPacket(f, packet => {
    packet.preparation.checks[0].ref = { path: packet.preparation.checks[0].ref.path };
  });
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('optional retained reviews reject captured check refs rewritten away from live check bytes', t => {
  for (const mutate of [
    packet => { packet.preparation.checks[0].ref.origin = 'product'; },
    packet => { packet.preparation.checks[0].ref.sha256 = '0'.repeat(64); },
    packet => { packet.preparation.checks[0].ref.state = 'missing'; packet.preparation.checks[0].ref.sha256 = null; },
  ]) {
    const f = optionalReviewFixture(t);
    assert.ok(f.packet.preparation.checks[0]?.ref?.origin === 'corpus', JSON.stringify(f.packet.preparation.checks[0]));
    rewriteOptionalPacket(f, mutate);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }
});

test('required review rejects a rewritten ok record for a malformed diagnostic check packet', t => {
  const f = committedRequiredCheckFixture(t, { '.github/checks/bad.md': '---\nname: invalid name\n---\nDeclared check.\n' });
  assert.ok(f.packet.preparation.failures.some(message => /valid name/.test(message)), JSON.stringify(f.packet.preparation.failures));
  assert.equal(f.assembled.status, 1, f.assembled.stderr + f.assembled.stdout);
  rewriteLatestOk(f);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, planPath: f.plan });
  const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('required review rejects a rewritten ok record after unreadable checks are restored', { skip: chmodChecksUnsupported }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-unreadable-rewrite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  let packet;
  withUnreadableChecks(t, workspace, () => {
    const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
    assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
    packet = JSON.parse(prepared.stdout);
    assert.ok(packet.preparation.failures.includes('product checks unreadable'), JSON.stringify(packet.preparation.failures));
  });
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 1);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`);
  rewriteLatestOk({ runtime, latestPath });
  const plan = loadPlan(workspace, planPath, { home });
  const validated = validateReview({ workspace, home, copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('clearing captured check failures cannot assemble a colliding or duplicate check as ok', t => {
  for (const files of [
    { '.github/checks/collide.md': '---\nname: code-simplicity-reviewer\nglobs: ["**/*.js"]\n---\nCollide.\n' },
    { '.github/checks/a.md': '---\nname: api-contract\nglobs: ["**/*.js"]\n---\nA.\n', '.github/checks/b.md': '---\nname: api-contract\nglobs: ["**/*.js"]\n---\nB.\n' },
  ]) {
    const f = committedRequiredCheckFixture(t, files);
    assert.equal(f.assembled.status, 1, f.assembled.stderr + f.assembled.stdout);
    const packet = rewritePacketFailures(f, []);
    const assembled = f.cli('assemble', '--plan', f.plan, '--packet', packet.id, '--file', f.resultsFile);
    assert.notEqual(assembled.status, 0, assembled.stderr + assembled.stdout);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    if (assembled.status === 1) {
      rewriteLatestOk(f);
      assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, false);
    }
  }
});

test('optional configured docs review rejects a v1 record that claims adaptive independent review', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-v1-adaptive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  configureDiscovery({ workspace, home, copilotHome, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(workspace, planPath, { home });
  const verifiedBaseline = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verifiedBaseline.status, 0, verifiedBaseline.stderr + verifiedBaseline.stdout);
  const runtime = checkoutRuntimeDir(workspace, { home });
  fs.mkdirSync(path.join(runtime, 'reviews/records'), { recursive: true });
  fs.mkdirSync(path.join(runtime, 'reviews/latest'), { recursive: true });
  const scope = currentReviewScope(workspace, plan, 'HEAD', copilotHome);
  const plain = { version: 1, plan: planPath, scope, required: [], coverage: { complete: true, missing: [], collected: 0, expected: 0 }, findings: [], results: [] };
  const plainId = recordHash(plain);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${plainId}.json`), `${JSON.stringify({ ...plain, id: plainId, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), `${JSON.stringify({ version: 1, id: plainId }, null, 2)}\n`);
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const forged = { ...plain, adaptive: { schema: 1, policyRevision: 'forged', independentReview: true } };
  const forgedId = recordHash(forged);
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${forgedId}.json`), `${JSON.stringify({ ...forged, id: forgedId, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  fs.writeFileSync(path.join(runtime, 'reviews/latest', `${recordHash(planPath)}.json`), `${JSON.stringify({ version: 1, id: forgedId }, null, 2)}\n`);
  const validated = validateReview({ workspace, home, copilotHome, plan });
  const ready = reviewReadinessEvidence({ workspace, home, copilotHome, planPath });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(ready.ready, false, JSON.stringify(ready));
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('review tour accepts POSIX filenames that contain angle brackets', { skip: process.platform === 'win32' ? 'Windows filenames cannot contain angle brackets' : false }, t => {
  const f = fixture(t);
  const angled = 'src/angle<file>.js';
  fs.writeFileSync(path.join(f.workspace, angled), 'export function angled() { return 2; }\n');
  const packet = f.prepare();
  assert.ok(packet.preparation.refs.some(ref => ref.path === angled), JSON.stringify(packet.preparation.refs.map(ref => ref.path)));
  assert.equal(f.assemble(packet).status, 0);
  const source = { path: 'src/example.js', line: 1, symbol: 'run' };
  const angledRef = { path: angled, line: 1, symbol: 'angled' };
  const input = tourInput(packet);
  input.context.components.push({ id: 'angled', label: 'Angled', role: 'changed', source: angledRef });
  input.readingOrder.push({ step: 'Read the angled file.', component: 'angled', code: [angledRef] });
  const file = path.join(f.dir, 'tour.json');
  fs.writeFileSync(file, JSON.stringify(input));
  const result = f.cli('tour', '--packet', packet.id, '--file', file);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const markdown = fs.readFileSync(path.join(runtime, JSON.parse(result.stdout).markdownPath), 'utf8');
  assert.match(markdown, /src\/angle%3Cfile%3E\.js#L1/);
});

function committedOptionalCheckFixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-checks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const plan = writeVersionedPlan(workspace);
  initGit(workspace);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspace, rel), body);
  }
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'commit review checks']);
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', plan, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  const assembled = cli('assemble', '--plan', plan, '--packet', packet.id, '--file', resultsFile);
  const runtime = checkoutRuntimeDir(workspace, { home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(plan)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  return { dir, workspace, home, copilotHome, plan, packet, cli, runtime, latestPath, recordPath: path.join(runtime, 'reviews/records', `${latest.id}.json`), assembled, resultsFile };
}

function rewriteOptionalPacketAndRecord(f, mutatePacket, mutateRecord) {
  const packet = JSON.parse(fs.readFileSync(path.join(f.runtime, 'reviews/packets', `${f.packet.id}.json`), 'utf8'));
  mutatePacket(packet);
  const { id, createdAt, ...packetValue } = packet;
  const nextPacket = reviewHash(packetValue);
  packet.id = nextPacket;
  fs.writeFileSync(path.join(f.runtime, 'reviews/packets', `${nextPacket}.json`), `${JSON.stringify(packet, null, 2)}\n`);
  rewriteOptionalRecord(f, record => {
    record.packet = nextPacket;
    record.scope = packet.scope;
    record.required = packet.required;
    if (mutateRecord) mutateRecord(record, packet);
    if (packet.adaptive) record.adaptive = packet.adaptive;
    else delete record.adaptive;
  });
  f.packet = packet;
  return packet;
}

test('optional review still verifies after an individually unreadable product check', { skip: chmodChecksUnsupported }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-optional-unreadable-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.github/checks'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n.github/checks/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, '.github/checks/js-style.md'), '---\nname: js-style\nglobs: ["**/*.js"]\n---\nCheck JS style.\n');
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const checkFile = path.join(workspace, '.github/checks/js-style.md');
  const previous = fs.statSync(checkFile).mode & 0o777;
  fs.chmodSync(checkFile, 0o000);
  try {
    const live = currentReviewScope(workspace, plan, packet.scope.base, copilotHome);
    assert.equal(live.workspaceDigest, packet.scope.workspaceDigest);
    const validated = validateReview({ workspace, home, copilotHome, plan });
    const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, true, JSON.stringify(validated));
    assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  } finally {
    fs.chmodSync(checkFile, previous || 0o644);
  }
});

test('required review still fails after an individually unreadable product check', { skip: chmodChecksUnsupported }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-review-required-unreadable-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'product');
  const home = path.join(dir, 'home');
  const copilotHome = path.join(dir, 'copilot');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.github/checks'), { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n.github/checks/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, '.github/checks/js-style.md'), '---\nname: js-style\nglobs: ["**/*.js"]\n---\nCheck JS style.\n');
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export function run() { return 1; }\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const cli = (...args) => spawnSync(process.execPath, [path.join(packageRoot, 'bin/ae.mjs'), 'review', ...args, '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { cwd: workspace, env: { ...process.env, HARNESS_NO_EVENTS: '1' }, encoding: 'utf8', timeout: 15000 });
  const prepared = cli('prepare', '--plan', planPath, '--base', 'HEAD');
  assert.equal(prepared.status, 0, prepared.stderr + prepared.stdout);
  const packet = JSON.parse(prepared.stdout);
  const resultsFile = path.join(dir, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({ packet: packet.id, results: (packet.required || []).map(clean) }));
  assert.equal(cli('assemble', '--plan', planPath, '--packet', packet.id, '--file', resultsFile).status, 0);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(validateReview({ workspace, home, copilotHome, plan }).pass, true);
  const checkFile = path.join(workspace, '.github/checks/js-style.md');
  const previous = fs.statSync(checkFile).mode & 0o777;
  fs.chmodSync(checkFile, 0o000);
  try {
    const validated = validateReview({ workspace, home, copilotHome, plan });
    const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  } finally {
    fs.chmodSync(checkFile, previous || 0o644);
  }
});

test('optional retained reviews reject captured check refs that leave the check directories', t => {
  const digest = crypto.createHash('sha256').update('export function run() { return 1; }\n').digest('hex');
  for (const mutate of [
    packet => { packet.preparation.checks[0].ref = { origin: 'product', path: packet.preparation.checks[0].ref.path, state: 'missing', sha256: null }; },
    packet => { packet.preparation.checks[0].ref = { origin: 'product', path: 'src/example.js', state: 'regular', sha256: digest }; },
    packet => { packet.preparation.checks[0].ref = { origin: 'product', path: '../outside.md', state: 'unreadable', sha256: null }; },
  ]) {
    const f = optionalReviewFixture(t);
    assert.equal(f.packet.preparation.checks[0]?.ref?.origin, 'corpus');
    rewriteOptionalPacket(f, mutate);
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }
});

test('optional retained reviews reject rewritten malformed or unmatched check metadata', t => {
  {
    const f = committedOptionalCheckFixture(t, { '.github/checks/bad.md': '---\nname: invalid name\n---\nDeclared check.\n' });
    assert.equal(f.assembled.status, 1, f.assembled.stderr + f.assembled.stdout);
    rewriteOptionalPacketAndRecord(f, packet => {
      packet.preparation.failures = [];
      const check = packet.preparation.checks.find(item => item.ref?.path === '.github/checks/bad.md');
      delete check.invalid;
      check.name = 'synthetic-check';
      check.matched = false;
    }, record => {
      record.status = 'ok';
      record.failures = [];
      record.coverage = { ...(record.coverage || {}), complete: true, missing: [] };
    });
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }
  {
    const f = committedOptionalCheckFixture(t, { '.github/checks/sec-rule.md': '---\nname: sec-rule\nglobs: ["**/*.js"]\n---\nSecurity rule.\n' });
    assert.equal(f.assembled.status, 0, f.assembled.stderr + f.assembled.stdout);
    rewriteOptionalPacketAndRecord(f, packet => {
      const check = packet.preparation.checks.find(item => item.name === 'sec-rule');
      check.matched = false;
      packet.required = packet.required.filter(id => id !== 'sec-rule');
    }, (record, packet) => {
      record.required = packet.required;
      record.results = (record.results || []).filter(result => result.reviewer !== 'sec-rule');
    });
    const plan = loadPlan(f.workspace, f.plan, { home: f.home });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  }
});

test('optional retained reviews still rehash corpus checks when product checks are unreadable', { skip: chmodChecksUnsupported }, t => {
  const f = optionalReviewFixture(t);
  const plan = loadPlan(f.workspace, f.plan, { home: f.home });
  assert.equal(validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan }).pass, true);
  withUnreadableChecks(t, f.workspace, () => {
    rewriteOptionalPacket(f, packet => {
      const check = packet.preparation.checks.find(item => item.ref?.origin === 'corpus');
      check.ref.sha256 = '0'.repeat(64);
    });
    const validated = validateReview({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome, plan });
    const verified = runHarness(['verify', '--plan', f.plan, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
    assert.equal(validated.pass, false, JSON.stringify(validated));
    assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  });
});


