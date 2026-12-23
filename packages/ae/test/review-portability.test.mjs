import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { configureDiscovery, discoveryPolicy } from '../lib/capability-catalog.mjs';
import { decisionPolicyFromDiscovery } from '../lib/decision-agent.mjs';
import { observeNativeSpecialist } from '../lib/native-specialist-observation.mjs';
import { writeSession } from '../lib/session.mjs';
import { prepareReview, assembleReview, validateReview, reviewReadinessEvidence, recordHash } from '../lib/review.mjs';
import { preparationIsCurrent, reviewHash } from '../lib/review-preparation.mjs';
import { checkoutRuntimeDir } from '../lib/project-layout.mjs';
import { reviewCoverageFacts } from '../lib/report-facts.mjs';
import { proofPrerequisites } from '../lib/completion.mjs';
import { initGit, writeVersionedPlan } from './helpers/cli-fixtures.mjs';
import { loadPlan, planFromText } from '../lib/plan-parse.mjs';
import { collectOrientationFacts } from '../lib/orientation-facts.mjs';
import { approveProject } from '../lib/trust.mjs';
import { runHarness } from './helpers/index.mjs';


const FLOW_CLASSES = ['positive', 'malformed-input', 'boundary', 'dependency-failure', 'concurrency', 'old-state', 'abuse', 'cross-boundary'];
const ledger = () => FLOW_CLASSES.map(flow_class => ({ flow_class, entry: 'value export', input: `${flow_class} input`, path: ['src/example.js:1'], expected: 'Export the value', observed: 'Exports the value', verdict: 'gap', test: null }));

function fixture(t, { provider = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('required: []', 'required: [code-review]'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  const providerPath = path.join(copilotHome, 'agents/acme-reviewer.agent.md');
  if (provider) fs.writeFileSync(providerPath, '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  const plan = loadPlan(workspace, planPath, { home });
  return { ...options, options, plan, planPath, providerPath };
}

async function observeReviewFixture(f, packet, results) {
  const sessionId = 'observed-review-session';
  writeSession(f.workspace, { sessionId, activePlan: f.plan.path }, false, { home: f.home });
  const observed = await observeNativeSpecialist({ ...f.options, configured: true,
    policy: decisionPolicyFromDiscovery(discoveryPolicy(f.options)), payload: {
      cwd: f.workspace, session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: `review-${packet.id}`,
      tool_input: { subagent_type: 'acme-reviewer', prompt: `Review packet ${packet.id}` },
      tool_response: { content: JSON.stringify({ schema: 1, packet: packet.id, results }) }, success: true,
    } });
  assert.equal(observed.reviewObserved, true, observed.reason);
}

test('consented review binds perspective to observed external provider output and intrinsic findings schema', async t => {
  const f = fixture(t);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  assert.deepEqual(packet.preparation.providers.map(p => [p.perspective, p.name]), [['code-simplicity-reviewer', 'acme-reviewer'], ['compounding-typescript-reviewer', 'acme-reviewer'], ['spec-flow-analyzer', 'acme-reviewer']]);
  const binding = packet.preparation.sources.find(s => s.origin === 'installed');
  assert.equal(binding.path, f.providerPath); assert.match(binding.sha256, /^[a-f0-9]{64}$/);
  assert.equal(packet.preparation.findingsSchema, 'review-findings-v1');
  assert.equal(packet.preparation.sources.some(s => s.origin === 'corpus' && s.path.includes('agents/')), false);
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  const authored = assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(authored.coverage.complete, false, 'Authored host-invocation provenance cannot establish independent coverage');
  await observeReviewFixture(f, packet, results);
  const record = assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(record.coverage.complete, true);
  const readiness = reviewReadinessEvidence({ ...f.options, planPath: f.planPath });
  assert.equal(readiness.ready, false);
  assert.ok(readiness.failures.some(message => /verify|verification/i.test(message)));
});

test('missing reviewer never drops required coverage and yields a create-primitive prerequisite', t => {
  const f = fixture(t, { provider: false });
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  assert.ok(packet.required.includes('code-simplicity-reviewer'));
  assert.equal(packet.preparation.acquisitionPrerequisites[0].perspective, 'code-simplicity-reviewer');
  assert.equal(packet.preparation.acquisitionPrerequisites[0].workflow, 'create-primitive');
  const record = assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results: [] } });
  assert.equal(record.coverage.complete, false);
});

test('provider byte changes and revoked catalog consent invalidate prepared reviews', t => {
  const f = fixture(t);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  fs.appendFileSync(f.providerPath, '\nAdditional reviewer criteria.\n');
  assert.equal(preparationIsCurrent(f.workspace, packet.preparation, { ...f.options, plan: f.plan }), false);
  assert.throws(() => assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results: [] } }), /stale/);
  const updated = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const current = discoveryPolicy(f.options);
  configureDiscovery({ ...f.options, input: { ...current.policy, expectedRevision: current.policyRevision, exclusions: [f.providerPath] } });
  assert.equal(preparationIsCurrent(f.workspace, updated.preparation, { ...f.options, plan: f.plan }), false);
  const revoked = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  assert.equal(revoked.preparation.providers.length, 0);
  assert.equal(revoked.preparation.acquisitionPrerequisites.length, revoked.required.length);
});

test('configured discovery with empty required reviews can reach readiness after verification', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-empty-required-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  assert.deepEqual(plan.fm.reviews?.required || [], []);
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture({ ...options, options, plan, planPath }, packet, results);
  assembleReview({ ...options, plan, packetId: packet.id, input: { packet: packet.id, results } });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  const ready = reviewReadinessEvidence({ ...options, planPath });
  assert.equal(ready.ready, true, JSON.stringify(ready));
});

test('configured discovery lets a docs plan with empty required reviews verify', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-docs-required-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  assert.equal(plan.fm.type, 'docs');
  assert.deepEqual(plan.fm.reviews?.required || [], []);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(validateReview({ ...options, plan }).message, 'No required reviews');
  const ready = reviewReadinessEvidence({ ...options, planPath });
  assert.equal(ready.ready, true, JSON.stringify(ready));
});

test('adaptive review validates specialist coverage and invalidates on dirty files', async t => {
  const f = fixture(t);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture(f, packet, results);
  assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(validateReview({ ...f.options, plan: f.plan }).pass, true);
  const readiness = reviewReadinessEvidence({ ...f.options, planPath: f.planPath });
  assert.equal(readiness.ready, false);
  fs.writeFileSync(path.join(f.workspace, 'src/example.js'), 'export const value = 3;\n');
  assert.equal(validateReview({ ...f.options, plan: f.plan }).pass, false);
  assert.equal(reviewReadinessEvidence({ ...f.options, planPath: f.planPath }).ready, false);
});

function rewriteLatestRecord(f, mutate) {
  const runtime = checkoutRuntimeDir(f.workspace, { home: f.home });
  const latestPath = path.join(runtime, 'reviews/latest', `${recordHash(f.plan.path)}.json`);
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const record = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/records', `${latest.id}.json`), 'utf8'));
  mutate(record);
  const { id, recordedAt, ...value } = record;
  const nextId = reviewHash(value);
  record.id = nextId;
  fs.writeFileSync(path.join(runtime, 'reviews/records', `${nextId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  fs.writeFileSync(latestPath, `${JSON.stringify({ version: record.version, id: nextId }, null, 2)}\n`);
  return record;
}

test('configured discovery orientation matches verify for empty-required feat plans', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-orient-handoff-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const facts = reviewCoverageFacts({ ...options, plan });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(facts.pass, false, JSON.stringify(facts));
  assert.notEqual(facts.message, 'No required reviews');
});

test('configured docs readiness rejects a same-context adaptive review record', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-docs-observation-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture({ ...options, options, plan, planPath }, packet, results);
  assembleReview({ ...options, plan, packetId: packet.id, input: { packet: packet.id, results } });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ ...options, planPath }).ready, true);
  rewriteLatestRecord({ workspace, home, plan }, record => {
    for (const result of record.results) result.provenance = { kind: 'same-context', independence: 'same-context', agent: 'engineer' };
  });
  const forged = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  const validated = validateReview({ ...options, plan });
  const facts = reviewCoverageFacts({ ...options, plan });
  const ready = reviewReadinessEvidence({ ...options, planPath });
  assert.notEqual(forged.status, 0, forged.stderr + forged.stdout);
  assert.equal(validated.pass, false, JSON.stringify(validated));
  assert.equal(facts.pass, false, JSON.stringify(facts));
  assert.equal(ready.ready, false, JSON.stringify({ forged: forged.status, ready }));
});

test('configured feat empty-required handoff rejects a forged document adaptive packet', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-document-handoff-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer, design, scope, coherence, feasibility]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const codePacket = prepareReview({ ...options, plan, base: 'HEAD', kind: 'code' });
  const documentPacket = prepareReview({ ...options, plan, base: 'HEAD', kind: 'document' });
  const runtime = checkoutRuntimeDir(workspace, { home });
  const stored = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews/packets', `${documentPacket.id}.json`), 'utf8'));
  stored.adaptive = { schema: 1, policyRevision: codePacket.adaptive.policyRevision, independentReview: true };
  stored.preparation.catalog = { policyRevision: codePacket.adaptive.policyRevision };
  stored.preparation.providers = documentPacket.required.map(perspective => ({ ...codePacket.preparation.providers[0], perspective }));
  stored.preparation.acquisitionPrerequisites = [];
  stored.preparation.findingsSchema = 'review-findings-v1';
  stored.preparation.sources = [...stored.preparation.sources, ...codePacket.preparation.sources.filter(source => source.origin === 'installed' && !stored.preparation.sources.some(existing => existing.resourceId === source.resourceId))];
  const { id, createdAt, ...packetValue } = stored;
  stored.id = reviewHash(packetValue);
  fs.writeFileSync(path.join(runtime, 'reviews/packets', `${stored.id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  const results = stored.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' } }));
  let observed = false;
  try {
    await observeReviewFixture({ ...options, options, plan, planPath }, stored, results);
    observed = true;
  } catch { observed = false; }
  let assembled = null;
  try { assembled = assembleReview({ ...options, plan, packetId: stored.id, input: { packet: stored.id, results } }); }
  catch (error) { assembled = { error: error.message }; }
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  const ready = reviewReadinessEvidence({ ...options, planPath });
  assert.equal(observed && Boolean(assembled?.id) && verified.status === 0 && ready.ready === true, false, JSON.stringify({ observed, assembled, verify: verified.status, ready }));
});

test('in-process orientation uses the selected home for configured review coverage', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-orient-home-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(home); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const prior = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME };
  delete process.env.AE_HOME;
  delete process.env.HARNESS_HOME;
  t.after(() => {
    if (prior.AE_HOME === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prior.AE_HOME;
    if (prior.HARNESS_HOME === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prior.HARNESS_HOME;
  });
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const facts = collectOrientationFacts({ workspace, copilotHome, flags: { contextVersion: 2, plan: planPath, home, harnessHome: home } });
  assert.equal(facts.slice.capabilities?.configured, true, JSON.stringify(facts.slice.capabilities));
  assert.equal(facts.slice.reviewCoverage.pass, false, JSON.stringify(facts.slice.reviewCoverage));
  assert.notEqual(facts.slice.reviewCoverage.message, 'No required reviews');
  const unbound = planFromText(plan.text, { path: plan.path, fullPath: plan.fullPath });
  assert.equal(preparationIsCurrent(workspace, packet.preparation, { plan: unbound, home, copilotHome }), true);
});

test('configured docs readiness stays current after verify then optional adaptive review', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-docs-verify-then-assemble-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ ...options, planPath }).ready, true);
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture({ ...options, options, plan, planPath }, packet, results);
  assembleReview({ ...options, plan, packetId: packet.id, input: { packet: packet.id, results } });
  const validated = validateReview({ ...options, plan });
  const ready = reviewReadinessEvidence({ ...options, planPath });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  assert.equal(validated.record, null);
  assert.equal(validated.message, 'No required reviews');
  assert.equal(ready.ready, true, JSON.stringify(ready));
});

test('configured non-docs empty-required plans need adaptive handoff and the docs say so', t => {
  const docs = fs.readFileSync(path.resolve(import.meta.dirname, '../../../docs/reference/plans-and-proof.md'), 'utf8');
  assert.match(docs, /any non-docs plan with an empty required list/);
  assert.doesNotMatch(docs, /a feat plan with an empty required list/);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-fix-handoff-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: fix'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

const finding = (fields = {}) => ({ file: 'src/example.js', line: 1, title: 'Missing guard', description: 'The input is unchecked.', suggested_fix: 'Validate the input.', severity: 'P1', confidence: 0.9, autofix_class: 'manual', evidence: ['src/example.js:1'], ...fields });

test('configured independent review rejects a swapped raw reviewer identity', async t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture(f, packet, results);
  assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(validateReview({ ...f.options, plan: f.plan, requireHandoff: true }).pass, true);
  rewriteLatestRecord(f, record => {
    const simplicity = record.results.find(result => result.reviewer === 'code-simplicity-reviewer');
    const flow = record.results.find(result => result.reviewer === 'spec-flow-analyzer');
    simplicity.raw = flow.raw;
  });
  const validated = validateReview({ ...f.options, plan: f.plan, requireHandoff: true });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.planPath, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ ...f.options, planPath: f.planPath }).ready, false);
});

test('configured independent review rejects a completed result that still carries errors', async t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture(f, packet, results);
  assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  rewriteLatestRecord(f, record => { record.results[0].errors = ['forged completed error']; });
  const validated = validateReview({ ...f.options, plan: f.plan, requireHandoff: true });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.planPath, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
});

test('configured docs optional adaptive review keeps open P1 findings visible to verify', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-docs-p1-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: reviewer === packet.required[0] ? [finding()] : [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture({ ...options, options, plan, planPath }, packet, results);
  const record = assembleReview({ ...options, plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(record.findings.some(item => item.severity === 'P1'), true);
  const validated = validateReview({ ...options, plan });
  assert.equal(validated.record, null);
  assert.equal(validated.critical.length > 0, true, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  const proof = proofPrerequisites({ ...options, plan });
  assert.equal(proof.pass, false, JSON.stringify(proof));
  assert.equal(reviewReadinessEvidence({ ...options, planPath }).ready, false);
});

test('unbound prepareReview uses the selected configured home', t => {
  const f = fixture(t);
  const unbound = planFromText(f.plan.text, { path: f.plan.path, fullPath: f.plan.fullPath });
  const packet = prepareReview({ workspace: f.workspace, plan: unbound, base: 'HEAD', home: f.home, copilotHome: f.copilotHome, dryRun: true });
  assert.equal(Boolean(packet.adaptive), true, JSON.stringify({ adaptive: packet.adaptive, catalog: packet.preparation?.catalog }));
  assert.equal(Boolean(packet.preparation?.catalog), true);
});

test('reviewCoverageFacts uses the bound plan home when home is omitted', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-facts-home-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(home); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const prior = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME };
  delete process.env.AE_HOME;
  delete process.env.HARNESS_HOME;
  t.after(() => {
    if (prior.AE_HOME === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prior.AE_HOME;
    if (prior.HARNESS_HOME === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prior.HARNESS_HOME;
  });
  const plan = loadPlan(workspace, planPath, { home });
  const omitted = reviewCoverageFacts({ workspace, plan, copilotHome });
  const selected = reviewCoverageFacts({ ...options, plan });
  assert.equal(selected.pass, false, JSON.stringify(selected));
  assert.equal(omitted.pass, false, JSON.stringify(omitted));
  assert.notEqual(omitted.message, 'No required reviews');
});

test('configured adaptive review keeps a stripped raw P1 visible after rehash', async t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const results = packet.required.map((reviewer, index) => ({ reviewer, status: 'completed', findings: index === 0 ? [finding()] : [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture(f, packet, results);
  assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  const honest = validateReview({ ...f.options, plan: f.plan, requireHandoff: true });
  assert.equal(honest.critical.length > 0, true, JSON.stringify(honest));
  const honestVerify = runHarness(['verify', '--plan', f.planPath, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(honestVerify.status, 0, honestVerify.stderr + honestVerify.stdout);
  rewriteLatestRecord(f, record => {
    record.findings = [];
    if (record.counts) record.counts = { ...record.counts, P1: 0 };
  });
  const stripped = validateReview({ ...f.options, plan: f.plan, requireHandoff: true });
  assert.equal(stripped.critical.length > 0 || stripped.pass === false, true, JSON.stringify(stripped));
  const strippedVerify = runHarness(['verify', '--plan', f.planPath, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(strippedVerify.status, 0, strippedVerify.stderr + strippedVerify.stdout);
  assert.equal(proofPrerequisites({ ...f.options, plan: f.plan }).pass, false);
  assert.equal(reviewReadinessEvidence({ ...f.options, planPath: f.planPath }).ready, false);
});

test('configured adaptive review rejects a completed result whose raw status failed', async t => {
  const f = fixture(t);
  assert.equal(approveProject({ workspace: f.workspace, home: f.home, copilotHome: f.copilotHome }).trusted, true);
  const packet = prepareReview({ ...f.options, plan: f.plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => reviewer === 'spec-flow-analyzer'
    ? { reviewer, status: 'failed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' } }
    : { reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' } });
  await observeReviewFixture(f, packet, results);
  const assembled = assembleReview({ ...f.options, plan: f.plan, packetId: packet.id, input: { packet: packet.id, results } });
  assert.equal(assembled.coverage.complete, false, JSON.stringify(assembled.coverage));
  rewriteLatestRecord(f, record => {
    for (const result of record.results || []) {
      if (result.reviewer === 'spec-flow-analyzer') {
        result.status = 'completed';
        result.errors = [];
      }
    }
    record.coverage = { ...(record.coverage || {}), complete: true, missing: [] };
    record.status = 'ok';
    record.failures = [];
  });
  const validated = validateReview({ ...f.options, plan: f.plan, requireHandoff: true });
  assert.equal(validated.pass, false, JSON.stringify(validated));
  const verified = runHarness(['verify', '--plan', f.planPath, '--base', 'HEAD', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--harness-home', f.home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.notEqual(verified.status, 0, verified.stderr + verified.stdout);
  assert.equal(reviewReadinessEvidence({ ...f.options, planPath: f.planPath }).ready, false);
});

test('bound-plan prepareReview and preparationIsCurrent use the plan home when home is omitted', t => {
  const f = fixture(t);
  const prior = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME, COPILOT_HOME: process.env.COPILOT_HOME };
  delete process.env.AE_HOME;
  delete process.env.HARNESS_HOME;
  delete process.env.COPILOT_HOME;
  t.after(() => {
    if (prior.AE_HOME === undefined) delete process.env.AE_HOME; else process.env.AE_HOME = prior.AE_HOME;
    if (prior.HARNESS_HOME === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prior.HARNESS_HOME;
    if (prior.COPILOT_HOME === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = prior.COPILOT_HOME;
  });
  const packet = prepareReview({ workspace: f.workspace, plan: f.plan, base: 'HEAD', copilotHome: f.copilotHome });
  assert.equal(packet.preparation.providers.length > 0, true, JSON.stringify(packet.preparation.providers));
  assert.equal(preparationIsCurrent(f.workspace, packet.preparation, { plan: f.plan, copilotHome: f.copilotHome }), true);
  const assembled = assembleReview({ workspace: f.workspace, plan: f.plan, packetId: packet.id, copilotHome: f.copilotHome, input: { packet: packet.id, results: packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) })) } });
  assert.equal(assembled.packet, packet.id);
});

test('configured docs optional adaptive review does not fail verify solely because retained scope changed', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-portable-review-docs-optional-stale-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'product'), home = path.join(base, 'home'), copilotHome = path.join(base, 'copilot');
  fs.mkdirSync(workspace); fs.mkdirSync(path.join(copilotHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.harness/\n');
  const planPath = writeVersionedPlan(workspace);
  fs.writeFileSync(path.join(workspace, planPath), fs.readFileSync(path.join(workspace, planPath), 'utf8').replace('type: feat', 'type: docs'));
  initGit(workspace); fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 2;\n');
  fs.writeFileSync(path.join(copilotHome, 'agents/acme-reviewer.agent.md'), '---\nname: acme-reviewer\ndescription: Independent simplicity reviewer\ntools: [read]\nagents: []\ncapabilities: [code-simplicity-reviewer, compounding-typescript-reviewer, spec-flow-analyzer]\n---\nReview simplicity in separate context.\n');
  const options = { workspace, home, copilotHome };
  configureDiscovery({ ...options, input: { schema: 1, roots: [{ path: copilotHome, kind: 'config', included: true }], ongoing: true, autoUpdate: true, autoIncludeNew: true, grants: { tools: ['read'], agents: [], create: ['agent'] } } });
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);
  const plan = loadPlan(workspace, planPath, { home });
  const packet = prepareReview({ ...options, plan, base: 'HEAD' });
  const results = packet.required.map(reviewer => ({ reviewer, status: 'completed', findings: [], residual_risks: [], testing_gaps: [], provenance: { kind: 'host-invocation', agent: 'acme-reviewer', via: 'engineer' }, ...(reviewer === 'spec-flow-analyzer' ? { flow_ledger: ledger() } : {}) }));
  await observeReviewFixture({ ...options, options, plan, planPath }, packet, results);
  assembleReview({ ...options, plan, packetId: packet.id, input: { packet: packet.id, results } });
  const first = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(validateReview({ ...options, plan }).message, 'No required reviews');
  fs.writeFileSync(path.join(workspace, 'src/example.js'), 'export const value = 3;\n');
  const validated = validateReview({ ...options, plan });
  assert.equal(validated.pass, true, JSON.stringify(validated));
  assert.equal(validated.message, 'No required reviews');
  const second = runHarness(['verify', '--plan', planPath, '--base', 'HEAD', '--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', home, '--json'], { env: { HARNESS_NO_EVENTS: '1' } });
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(JSON.parse(second.stdout).checks.find(check => check.id === 'required-reviews')?.message, 'No required reviews');
  assert.equal(reviewCoverageFacts({ ...options, plan }).pass, true);
  assert.equal(reviewReadinessEvidence({ ...options, planPath }).ready, false);
});
