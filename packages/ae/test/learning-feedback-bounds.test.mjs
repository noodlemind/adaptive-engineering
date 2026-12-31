import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { applyOps } from '../lib/knowledge/apply.mjs';
import { consolidateCandidates, consolidateStatus } from '../lib/knowledge/consolidate.mjs';
import { ensureStore, storeDir, writeFeedbackConfig } from '../lib/knowledge/store.mjs';
import { loadLayeredLearnings } from '../lib/knowledge/overlay.mjs';
import { readFileNoFollow } from '../lib/fs-safe.mjs';
import { compactDecisions, decisionTask, hydrateArchivedDecision, latestArchivedReadiness, readinessIndexHealth } from '../lib/decision-archive.mjs';
import { decisionResultOf } from '../lib/decision-agent.mjs';
import { decisionStatus, inspectDecisionAction, latestReadinessReceipt, prepareDecision } from '../lib/decision-agent.mjs';
import { runOrient } from '../lib/orient.mjs';
import { learningRendered } from '../lib/context-pack.mjs';
import { branchKeyFor } from '../lib/git-context.mjs';
import {
  acceptedFeedbackRecord, exposureRel, exposureTotals, feedbackSummary, learningVersion, planReviewFindings, publishFeedbackRecord, readExposure, readFeedbackRecords, recordExposure, validateFeedbackFields,
} from '../lib/learning-feedback.mjs';
import { projectStoreDir, checkoutRuntimeDir } from '../lib/project-layout.mjs';
import { recordHash } from '../lib/review.mjs';
import { initGit } from './helpers/cli-fixtures.mjs';

// Regression tests for the review findings on the phase 1a recall feedback loop.

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const PLAN = 'docs/plans/2026-11-09-feat-feedback-plan.md';

function seeded(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-feedback-bounds-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws'), home = path.join(dir, 'home');
  fs.mkdirSync(path.join(ws, 'docs/solutions/logic'), { recursive: true });
  const episode = '---\ntitle: "lock order"\nkind: fix\ndate: 2026-11-01\n---\n\nTake the index lock before the store lock.\n';
  fs.writeFileSync(path.join(ws, 'docs/solutions/logic/lock.md'), episode);
  initGit(ws);
  const ops = path.join(dir, 'ops.json');
  fs.writeFileSync(ops, JSON.stringify({ schema: 1, ops: [{ op: 'ADD', domain: 'logic', slug: 'lock-order', trigger: 'taking the index and store locks together',
    body: 'Take the index lock before the store lock to avoid deadlock.', episodes: [{ path: 'docs/solutions/logic/lock.md', sha256: sha(episode), kind: 'fix', plan: 'docs/plans/a.md' }] }] }));
  assert.equal(applyOps({ workspace: ws, opsPath: ops, home }).exitCode, 0);
  const learnings = loadLayeredLearnings({ workspace: ws, home }).learnings;
  return { dir, ws, home, learnings, id: learnings[0].id, version: learningVersion(learnings[0]) };
}

test('consolidate --status under suggest carries the verdict counts and reviewer rates', t => {
  const c = seeded(t);
  publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('one'), planPath: PLAN, captureDate: '2026-11-09',
    feedback: { recalled: [{ id: c.id, verdict: 'helped', version: c.version }], findings: [{ id: 'f'.repeat(64), disposition: 'fixed', reviewers: ['correctness'], observed: 'no-longer-reported' }] } });
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'suggest' });
  const packet = consolidateCandidates({ workspace: c.ws, home: c.home });
  const status = consolidateStatus({ workspace: c.ws, home: c.home, withFeedback: true });
  assert.deepEqual(status.feedback.learnings, packet.feedback.learnings);
  assert.deepEqual(status.feedback.reviewers, [{ reviewer: 'correctness', fixed: 1, dismissed: 0, contradicted: 0, resolutionRate: 1 }]);
});

test('feedback records namespace by plan and accepted digest so same-named operations from two worktrees both count', t => {
  const c = seeded(t);
  const publish = (digest, verdict) => publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('shared'), digest, planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict, version: c.version }] } });
  const first = publish('a'.repeat(64), 'helped');
  const second = publish('b'.repeat(64), 'wrong');
  assert.equal(first.written, true);
  assert.equal(second.written, true, 'a different accepted decision under the same operation name is not dropped');
  assert.notEqual(first.path, second.path);
  assert.equal(readFeedbackRecords({ workspace: c.ws, home: c.home }).records.length, 2);
  assert.equal(publish('a'.repeat(64), 'wrong').written, false, 'the same accepted decision stays immutable');
});

test('review_required and due use the full feedback history, not a hash-ordered prefix', t => {
  const c = seeded(t);
  for (let i = 0; i < 520; i++) {
    publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: `0${sha(`filler-${i}`).slice(1)}`, planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'helped', version: c.version }] } });
  }
  publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: 'f'.repeat(64), planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'wrong', version: c.version }] } });
  const summary = feedbackSummary({ workspace: c.ws, home: c.home, learnings: c.learnings });
  assert.deepEqual(summary.review_required, [c.id]);
  assert.equal(summary.records, 521);
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'on' });
  assert.equal(consolidateStatus({ workspace: c.ws, home: c.home }).due, true);
});

test('finding lookup filters review records by plan before any bound', t => {
  const c = seeded(t);
  const dir = path.join(checkoutRuntimeDir(c.ws, { home: c.home }), 'reviews/records');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, `0${sha(`other-${i}`).slice(1)}.json`), JSON.stringify({ version: 2, plan: 'docs/plans/other.md', findings: [] }));
  const finding = 'e'.repeat(64);
  fs.writeFileSync(path.join(dir, `${'f'.repeat(64)}.json`), JSON.stringify({ version: 2, plan: PLAN, findings: [{ id: finding, reviewers: ['correctness'] }] }));
  assert.deepEqual(planReviewFindings(c.ws, PLAN, null, { home: c.home }).get(finding), ['correctness']);
});

test('exposure carries the delivered layer\'s version when a protected golden and its branch twin share an ID', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-feedback-layer-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws'), home = path.join(dir, 'home');
  fs.mkdirSync(ws);
  initGit(ws);
  const branch = spawnSync('git', ['-C', ws, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const { dir: store } = ensureStore(ws, { home });
  const learning = (root, body, fixes) => {
    fs.mkdirSync(path.join(root, 'learnings/sql'), { recursive: true });
    const episodes = Array.from({ length: fixes }, (_, i) => [`  - path: docs/solutions/sql/e${i}.md`, `    sha256: "${'a'.repeat(64)}"`, '    kind: fix', `    plan: docs/plans/p${i}.md`]).flat();
    fs.writeFileSync(path.join(root, 'learnings/sql/vital.md'), ['---', 'schema: 1', 'trigger: "vital trigger"', 'status: active', 'source: auto',
      fixes ? 'episodes:' : 'episodes: []', ...episodes, 'anchors: []', 'superseded_by: null', 'last_confirmed: null', 'origin: test', '---', '', body, ''].join('\n'));
  };
  learning(store, 'Golden protected version.', 3);
  const bucket = path.join(store, 'branches', branchKeyFor(branch));
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(path.join(bucket, 'meta.json'), `${JSON.stringify({ branchKey: branchKeyFor(branch), branch, promotable: true })}\n`);
  learning(bucket, 'Branch challenger version.', 0);
  const layered = loadLayeredLearnings({ workspace: ws, home }).learnings;
  const golden = layered.find(l => !l.layer), sub = layered.find(l => l.subordinate);
  assert.ok(golden && sub, 'fixture yields a protected golden and a subordinate branch twin');
  assert.notEqual(learningVersion(golden), learningVersion(sub));

  const goldenOnly = recordExposure({ recordRoot: ws, workspace: ws, home, planPath: PLAN, delivered: [{ id: 'sql/vital' }] });
  assert.equal(goldenOnly.entries[0].layer, 'golden');
  assert.equal(goldenOnly.entries[0].version, learningVersion(golden), 'only the golden was delivered, so its version is recorded');
  const branchOnly = recordExposure({ recordRoot: ws, workspace: ws, home, planPath: 'docs/plans/branch.md', delivered: [{ id: 'sql/vital', layer: 'branch', subordinate: true }] });
  assert.equal(branchOnly.entries[0].version, learningVersion(sub));
  const both = recordExposure({ recordRoot: ws, workspace: ws, home, planPath: 'docs/plans/both.md', delivered: [{ id: 'sql/vital' }, { id: 'sql/vital', layer: 'branch', subordinate: true }] });
  assert.equal(both.entries[0].version, learningVersion(golden), 'when both are delivered the authoritative golden version is recorded');
  assert.equal(both.entries[0].count, 1);
});

test('another orientation can publish while learning versions are being read', t => {
  const c = seeded(t);
  const options = { recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN };
  const learnings = path.join(storeDir(c.ws, { home: c.home }), 'learnings');
  const read = fs.readdirSync;
  let started = false;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === learnings && !started) {
      started = true;
      recordExposure({ ...options, delivered: ['logic/second'] });
    }
    return read(dir, ...args);
  });
  recordExposure({ ...options, delivered: [c.id] });
  const { entries } = readExposure(c.ws, PLAN, { home: c.home });
  assert.deepEqual(entries.map(entry => entry.id).sort(), [c.id, 'logic/second'].sort());
  assert.equal(entries.find(entry => entry.id === c.id).version, c.version);
});

test('concurrent orientations for one plan do not lose exposure updates', async t => {
  const c = seeded(t);
  const module = new URL('../lib/learning-feedback.mjs', import.meta.url).href;
  const script = `const { recordExposure } = await import(${JSON.stringify(module)});
const [ws, home, plan, prefix] = process.argv.slice(1);
for (let i = 0; i < 25; i++) recordExposure({ recordRoot: ws, workspace: ws, home, planPath: plan, delivered: [{ id: prefix + '/item-' + String(i).padStart(2, '0') }] });`;
  const run = prefix => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, c.ws, c.home, PLAN, prefix], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(err)));
  });
  await Promise.all([run('alpha'), run('beta')]);
  assert.equal(readExposure(c.ws, PLAN, { home: c.home }).entries.length, 50, 'every delivered ID from both writers is retained');
});

test('readiness receipts archived by decision compaction stay citable', t => {
  const c = seeded(t);
  const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
  const workspace = fs.realpathSync.native(c.ws);
  const requests = {}, receipts = {};
  for (const [verdict, recordedAt] of [['escalate', 1], ['blocked', 2]]) {
    const packet = { schema: 1, type: 'readiness', planPath: PLAN, nonce: recordedAt, padding: 'x'.repeat(300 * 1024) };
    const requestId = hash(packet);
    requests[requestId] = { ...packet, requestId, createdAt: recordedAt };
    const value = { schema: 1, requestId, type: 'readiness', verdict, authorized: false, recordedAt, consumedAt: null };
    receipts[requestId] = { ...value, id: hash(value) };
  }
  const state = { schema: 1, workspace, tasks: {}, requests, observations: {}, receipts, invocations: {}, nativeProbes: {} };
  compactDecisions({ home: c.home, workspace, now: 10 }, state);
  assert.equal(Object.keys(state.receipts).length, 0, 'terminal readiness receipts left live state');
  fs.mkdirSync(path.join(c.home, 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(c.home, 'decisions', `${hash(workspace)}.json`), JSON.stringify(state));
  const written = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('archived'), planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'helped' }] } });
  const readiness = JSON.parse(fs.readFileSync(written.path, 'utf8')).readiness;
  assert.equal(readiness?.verdict, 'blocked');
  assert.equal(readiness.recordedAt, 2);
});

/** Run fn while counting readdir calls on the project feedback directory and bytes read from disk. */
function observed(c, fn) {
  const feedbackDir = path.join(projectStoreDir(c.ws, { home: c.home }), 'feedback');
  const { readdirSync, readSync } = fs;
  let scans = 0, bytes = 0;
  fs.readdirSync = (dir, ...rest) => { if (path.resolve(String(dir)) === feedbackDir) scans += 1; return readdirSync(dir, ...rest); };
  fs.readSync = (...args) => { const n = readSync(...args); bytes += n; return n; };
  try { return { value: fn(), scans: () => scans, bytes: () => bytes }; } finally { fs.readdirSync = readdirSync; fs.readSync = readSync; }
}

test('a record accepted before digest keys stays the accepted record and is counted once', t => {
  const c = seeded(t);
  const operation = sha('legacy-op'), digest = 'c'.repeat(64);
  const feedback = { recalled: [{ id: c.id, verdict: 'helped', version: c.version }] };
  const legacy = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, planPath: PLAN, captureDate: '2026-11-08', feedback });
  assert.equal(path.basename(legacy.path), `${operation}.json`);
  const replay = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, captureDate: '2026-11-09', feedback });
  assert.deepEqual(replay, { path: legacy.path, written: false }, 'the replay reuses the legacy record');
  assert.equal(acceptedFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, feedback: { recalled: [{ id: c.id, verdict: 'helped' }] } }), legacy.path);
  // A keyed duplicate of the same decision, written before this fix, is not counted twice.
  const keyed = path.join(path.dirname(legacy.path), `${recordHash({ operation, plan: PLAN, digest })}.json`);
  fs.writeFileSync(keyed, `${JSON.stringify({ version: 1, operation, digest, plan: PLAN, captureDate: '2026-11-09', ...feedback }, null, 2)}\n`);
  assert.equal(readFeedbackRecords({ workspace: c.ws, home: c.home }).records.length, 1);
  assert.equal(feedbackSummary({ workspace: c.ws, home: c.home, learnings: c.learnings }).learnings[0].helped, 1);
  const otherPlan = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: 'docs/plans/other.md', captureDate: '2026-11-09', feedback });
  assert.equal(otherPlan.written, true, 'a legacy record of another plan is not this decision');
  // A different decision under the same operation and plan is its own record and counts.
  const different = { recalled: [{ id: c.id, verdict: 'wrong', version: c.version }] };
  assert.equal(acceptedFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest: 'd'.repeat(64), planPath: PLAN, feedback: { recalled: [{ id: c.id, verdict: 'wrong' }] } }), null);
  const second = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest: 'd'.repeat(64), planPath: PLAN, captureDate: '2026-11-10', feedback: different });
  assert.equal(second.written, true);
  const summary = feedbackSummary({ workspace: c.ws, home: c.home, learnings: c.learnings });
  assert.deepEqual([summary.learnings[0].helped, summary.learnings[0].wrong], [2, 1], 'legacy, other-plan and different-decision records each count once');
});

test('escaped notes that would exceed the feedback record limit are refused before acceptance', t => {
  const c = seeded(t);
  const ids = Array.from({ length: 64 }, (_, i) => `logic/item-${String(i).padStart(2, '0')}`);
  recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: ids.map(id => ({ id })) });
  const findings = Array.from({ length: 128 }, (_, i) => ({ id: sha(`finding-${i}`), reviewers: ['correctness'] }));
  const recDir = path.join(checkoutRuntimeDir(c.ws, { home: c.home }), 'reviews/records');
  fs.mkdirSync(recDir, { recursive: true });
  fs.writeFileSync(path.join(recDir, `${'a'.repeat(64)}.json`), JSON.stringify({ version: 2, plan: PLAN, findings }));
  const note = '\u0001'.repeat(280);
  const decision = { operation: 'x', decision: 'no-learning', rationale: 'r', recalled: ids.map(id => ({ id, verdict: 'helped', note })), findings: findings.map(({ id }) => ({ id, disposition: 'fixed', note })) };
  assert.throws(() => validateFeedbackFields(decision, { recordRoot: c.ws, planPath: PLAN, home: c.home }), /feedback record limit/);
  const plain = { ...decision, recalled: decision.recalled.map(entry => ({ ...entry, note: 'n'.repeat(280) })), findings: decision.findings.map(entry => ({ ...entry, note: 'n'.repeat(280) })) };
  assert.ok(validateFeedbackFields(plain, { recordRoot: c.ws, planPath: PLAN, home: c.home }).findings.length === 128, 'a full record with plain notes still fits');
});

test('feedback history is never scanned while feedback is off, once per status or packet otherwise, and oversized records are refused', t => {
  const c = seeded(t);
  publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('one'), planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'wrong', version: c.version }] } });
  const off = observed(c, () => { consolidateStatus({ workspace: c.ws, home: c.home }); consolidateCandidates({ workspace: c.ws, home: c.home }); });
  assert.equal(off.scans(), 0, 'off reads no feedback records');
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'suggest' });
  const plain = observed(c, () => consolidateStatus({ workspace: c.ws, home: c.home }));
  assert.equal(plain.scans(), 0, 'suggest: a status caller that does not show feedback skips the scan');
  assert.equal(plain.value.feedback, undefined);
  assert.equal(observed(c, () => consolidateStatus({ workspace: c.ws, home: c.home, withFeedback: true })).scans(), 1);
  const packet = observed(c, () => consolidateCandidates({ workspace: c.ws, home: c.home }));
  assert.equal(packet.scans(), 1, 'the packet reuses the status feedback view');
  assert.deepEqual(packet.value.feedback.review_required, [c.id]);
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'on' });
  const on = observed(c, () => consolidateStatus({ workspace: c.ws, home: c.home }));
  assert.equal(on.scans(), 1, 'on: due depends on the history');
  assert.equal(on.value.due, true);
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'suggest' });
  const big = path.join(projectStoreDir(c.ws, { home: c.home }), 'feedback', `${'e'.repeat(64)}.json`);
  fs.writeFileSync(big, JSON.stringify({ version: 1, operation: 'e'.repeat(64), plan: PLAN, recalled: [{ id: c.id, verdict: 'helped', version: c.version, note: 'x'.repeat(300 * 1024) }] }));
  assert.equal(readFeedbackRecords({ workspace: c.ws, home: c.home }).records.length, 1, 'a record above the per-file cap is refused');
});

test('finding lookup reads only the header of another plan\'s review record', t => {
  const c = seeded(t);
  const dir = path.join(checkoutRuntimeDir(c.ws, { home: c.home }), 'reviews/records');
  fs.mkdirSync(dir, { recursive: true });
  const bulky = { version: 2, plan: 'docs/plans/other.md', findings: Array.from({ length: 400 }, (_, i) => ({ id: sha(`f-${i}`), reviewers: ['correctness'], summary: 'y'.repeat(200) })) };
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `0${sha(`bulky-${i}`).slice(1)}.json`), `${JSON.stringify(bulky, null, 2)}\n`);
  const finding = 'e'.repeat(64);
  fs.writeFileSync(path.join(dir, `${'f'.repeat(64)}.json`), `${JSON.stringify({ version: 2, plan: PLAN, findings: [{ id: finding, reviewers: ['tests'] }] }, null, 2)}\n`);
  const run = observed(c, () => planReviewFindings(c.ws, PLAN, null, { home: c.home }));
  assert.deepEqual(run.value.get(finding), ['tests']);
  assert.ok(run.bytes() < 20 * 8192 + 4096, `read ${run.bytes()} bytes; other plans' records are skipped from their header`);
});

function decisionHarness(c) {
  const workspace = fs.realpathSync.native(c.ws);
  const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
  const readiness = (verdict, recordedAt) => {
    const packet = { schema: 1, type: 'readiness', planPath: PLAN, nonce: recordedAt, padding: 'x'.repeat(600 * 1024) };
    const requestId = hash(packet);
    const value = { schema: 1, requestId, type: 'readiness', verdict, authorized: false, recordedAt, consumedAt: null };
    return { requestId, request: { ...packet, requestId, createdAt: recordedAt }, receipt: { ...value, id: hash(value) } };
  };
  const state = items => ({ schema: 1, workspace, tasks: {}, requests: Object.fromEntries(items.map(item => [item.requestId, item.request])), observations: {}, receipts: Object.fromEntries(items.map(item => [item.requestId, item.receipt])), invocations: {}, nativeProbes: {} });
  const archive = path.join(c.home, 'decision-archives', hash(workspace));
  const stateFile = path.join(c.home, 'decisions', `${hash(workspace)}.json`);
  return { workspace, readiness, state, archive, stateFile };
}

test('a refused readiness index write never lets an older receipt be cited as latest', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const r1 = d.readiness('ready-ish', 1), r2 = d.readiness('blocked', 2);
  const first = d.state([r1]);
  assert.deepEqual(compactDecisions({ home: c.home, workspace: d.workspace, now: 10 }, first), []);
  // Redirect the index directory; the retained R1 index stays behind the redirect.
  fs.renameSync(path.join(d.archive, 'readiness'), path.join(c.dir, 'elsewhere'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'readiness'), 'dir');
  const second = d.state([r2]);
  const faults = compactDecisions({ home: c.home, workspace: d.workspace, now: 10 }, second);
  assert.equal(faults.length, 1);
  assert.match(faults[0].message, /readiness index not retained/);
  assert.equal(second.requests[r2.requestId], undefined, 'the request archives; compaction is never blocked');
  assert.deepEqual(Object.keys(second.readinessPending.plans), [sha(PLAN)], 'the plan\'s newest archived receipt is noted');
  assert.equal(fs.readdirSync(path.join(c.dir, 'elsewhere')).length, 1, 'nothing new was written through the redirect');
  fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
  fs.writeFileSync(d.stateFile, JSON.stringify(second));
  const cited = JSON.parse(fs.readFileSync(publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('cite'), planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'helped' }] } }).path, 'utf8')).readiness;
  assert.equal(cited.verdict, 'blocked');
  assert.equal(cited.recordedAt, 2);
});

test('decision status derives the readiness-index warning from the index; nothing about it is stored', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  redirectIndex(c, d);
  run.seed([d.readiness('escalate', 1)]);
  const prepared = run.prepare(1000);
  const stored = run.stored();
  assert.equal(stored.warnings, undefined, 'no warning is persisted');
  const [warning, ...rest] = run.status(prepared.requestId, 1001).warnings;
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...warning, message: undefined }, { fault: 'readiness-index', planCount: 1, plans: [sha(PLAN).slice(0, 12)], omittedPlans: 0, message: undefined });
  assert.match(warning.message, /stale for 1 plan/);
  // The fault clears: the next pass retries the write from the noted receipt, and status derives a healthy index.
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  run.prepare(1002);
  assert.equal(run.stored().readinessPending, undefined);
  assert.equal(run.status(prepared.requestId, 1003).warnings, undefined);
  assert.equal(latestArchivedReadiness({ home: c.home, workspace: d.workspace }, PLAN).recordedAt, 1);
});

test('a lasting readiness index failure notes only the plan\'s newest receipt, and a cleared fault retries', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  redirectIndex(c, d);
  const items = [d.readiness('escalate', 1), d.readiness('escalate', 2), d.readiness('escalate', 3)];
  const state = d.state(items);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  for (let pass = 0; pass < 3; pass++) {
    const faults = compactDecisions(loc, state);
    assert.deepEqual(Object.keys(state.requests), [], `pass ${pass}: every terminal request archives`);
    assert.deepEqual(Object.values(state.readinessPending.plans).map(entry => entry.requestId), [items[2].requestId], `pass ${pass}: the newest receipt is noted`);
    assert.ok(faults.length >= 1);
  }
  assert.equal(fs.readdirSync(path.join(c.dir, 'elsewhere')).length, 0);
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  assert.deepEqual(compactDecisions(loc, state), [], 'the retry succeeds once the fault clears');
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 3);
});

test('warnings persisted by earlier versions are ignored on read and dropped on the next write', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  run.seed([]);
  const prepared = run.prepare(1000);
  fs.writeFileSync(d.stateFile, JSON.stringify({ ...run.stored(), warnings: [
    { at: 1, requestId: prepared.requestId, message: 'about a live request' },
    { at: 5, requestId: 'a'.repeat(64), fault: 'readiness-index', plan: sha(PLAN), message: 'readiness index not retained; request stays live: disk full' },
    { at: 6, requestId: null, fault: 'readiness-index', plans: [sha('docs/plans/b.md')], count: 300, message: 'x' },
    'loose text',
  ], readinessPending: { plans: { [sha('x')]: { planPath: 'not x', id: 'f'.repeat(64), requestId: 'f'.repeat(64), verdict: 'ready', recordedAt: 1 } } } }));
  assert.equal(run.status(prepared.requestId, 1001).warnings, undefined, 'old shapes and a mismatched note are ignored');
  run.prepare(1002);
  const stored = run.stored();
  assert.equal(stored.warnings, undefined);
  assert.equal(stored.readinessPending, undefined, 'a malformed note is dropped on write');
});

test('under an index fault a hydrated request is never noted as newest, and an older request\'s note yields to a newer index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1, r2])), []);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
  fs.renameSync(path.join(d.archive, 'readiness'), path.join(c.dir, 'elsewhere'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'readiness'), 'dir');
  // R1 comes back from the archive (re-prepare or inspect); it must not be noted as the plan's newest.
  const hydrated = d.state([]);
  assert.equal(hydrateArchivedDecision(loc, hydrated, r1.requestId).requestId, r1.requestId);
  compactDecisions(loc, hydrated);
  assert.deepEqual(Object.keys(hydrated.requests), [], 'the hydrated request is retired again');
  assert.deepEqual(hydrated.readinessPending.plans, {}, 'R2 behind the index stays the newest: R1 is never noted');
  assert.equal(hydrated.readinessPending.untracked, 1, 'the refused re-archive write is not swallowed: the plan is counted as untracked');

  // An older terminal request archived under the fault is noted; the open newest stays live.
  const r3 = d.readiness('escalate', 3), r4 = readinessFor(d, PLAN, 'ready', 4, 600 * 1024);
  const undated = d.readiness('escalate', 5);
  undated.receipt.recordedAt = null;
  const live = d.state([r3, r4, undated]);
  compactDecisions(loc, live);
  assert.deepEqual(Object.keys(live.requests), [r4.requestId], 'the older and undated terminal requests compact; the open newest stays');
  assert.deepEqual(Object.values(live.readinessPending.plans).map(entry => entry.requestId), [r3.requestId]);
  // R4 is consumed once the fault clears: its index write covers R3, and the note leaves.
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  live.receipts[r4.requestId].consumedAt = 11;
  assert.deepEqual(compactDecisions(loc, live), []);
  assert.equal(live.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 4);
});
// Third review pass and #122 follow-ups (PR #123).

test('third pass B: under on the packet reads the feedback history once, and orient under suggest never reads it', t => {
  const c = seeded(t);
  publishFeedbackRecord({ workspace: c.ws, home: c.home, operation: sha('one'), planPath: PLAN, captureDate: '2026-11-09', feedback: { recalled: [{ id: c.id, verdict: 'wrong', version: c.version }] } });
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'on' });
  const packet = observed(c, () => consolidateCandidates({ workspace: c.ws, home: c.home }));
  assert.equal(packet.scans(), 1, 'on: status and ordering share one history read');
  assert.deepEqual(packet.value.feedback.review_required, [c.id]);
  assert.deepEqual(packet.value.learnings.map(l => l.id), [c.id]);
  writeFeedbackConfig(c.ws, { home: c.home, feedback: 'suggest' });
  const saved = { AE_HOME: process.env.AE_HOME, HARNESS_HOME: process.env.HARNESS_HOME };
  process.env.AE_HOME = c.home; process.env.HARNESS_HOME = c.home;
  const copilot = path.join(c.dir, 'copilot');
  fs.mkdirSync(copilot, { recursive: true });
  try {
    const oriented = observed(c, () => runOrient({ workspace: c.ws, copilotHome: copilot, flags: { workspace: c.ws, harnessHome: c.home }, query: 'index and store locks' }));
    assert.equal(oriented.value.knowledgeDebt?.due ?? false, false);
    assert.equal(oriented.scans(), 0, 'suggest: orient never scans feedback records');
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

function readinessFor(d, planPath, verdict, recordedAt, padding = 0) {
  const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  const hash = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
  const packet = { schema: 1, type: 'readiness', planPath, nonce: recordedAt, padding: 'x'.repeat(padding) };
  const requestId = hash(packet);
  const value = { schema: 1, requestId, type: 'readiness', verdict, authorized: verdict === 'ready', recordedAt, consumedAt: null };
  return { requestId, request: { ...packet, requestId, createdAt: recordedAt }, receipt: { ...value, id: hash(value) } };
}

function decisionRun(c, d) {
  fs.writeFileSync(path.join(c.ws, 'test.mjs'), 'console.log("test");\n');
  const policy = { enabled: true, revision: 'consent-1', tools: ['execute'], budgets: { maxDecisions: 1, maxRepairs: 1, maxAcquisitions: 1, maxSeconds: 60 } };
  const action = { tool: 'Bash', input: { command: 'node test.mjs' }, cwd: d.workspace };
  let n = 0;
  const prepare = now => prepareDecision({ workspace: c.ws, home: c.home, policy, now, input: { schema: 1, taskId: `task-${n}`, sessionId: `session-${n++}`, type: 'action', intent: 'Run the selected behavior check.', action, sources: ['test.mjs'] } });
  const stored = () => JSON.parse(fs.readFileSync(d.stateFile, 'utf8'));
  const seed = items => { fs.mkdirSync(path.dirname(d.stateFile), { recursive: true }); fs.writeFileSync(d.stateFile, JSON.stringify(d.state(items))); };
  const status = (requestId, now) => decisionStatus({ workspace: c.ws, home: c.home, policy, requestId, now });
  return { prepare, stored, seed, status };
}

const redirectIndex = (c, d) => {
  fs.mkdirSync(d.archive, { recursive: true });
  fs.mkdirSync(path.join(c.dir, 'elsewhere'), { recursive: true });
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'readiness'), 'dir');
};

/** Fail index writes for the plan whose index file is named by `key`, letting the first `allow` through. */
function refuseIndexFor(key, fn, allow = 0) {
  const { openSync } = fs;
  let seen = 0, refused = 0;
  fs.openSync = (file, flags, ...rest) => {
    if (String(file).includes(`${path.sep}readiness${path.sep}`) && path.basename(String(file)).includes(key) && seen++ >= allow) { refused += 1; throw new Error('index write refused for one plan'); }
    return openSync(file, flags, ...rest);
  };
  try { return fn(); } finally { fs.openSync = openSync; assert.ok(refused > 0, 'the patched index write was attempted'); }
}

const staleWarning = (run, requestId, now) => (run.status(requestId, now).warnings || []).find(item => item.fault === 'readiness-index');

// Seventh review pass (PR #123): readiness-index health is derived from the index, never persisted and cleared.

test('F1: an older request\'s index write never hides a newer archived receipt', t => {
  for (const variant of ['retry heals', 'retry still refused']) {
    const c = seeded(t);
    const d = decisionHarness(c);
    const run = decisionRun(c, d);
    redirectIndex(c, d);
    const a = readinessFor(d, PLAN, 'ready', 1, 600 * 1024), b = readinessFor(d, PLAN, 'escalate', 2);
    const others = Array.from({ length: 33 }, (_, i) => readinessFor(d, `docs/plans/o${String(i).padStart(2, '0')}.md`, 'escalate', i + 3));
    run.seed([a, b, ...others]);
    const prepared = run.prepare(1000);
    const faulted = run.stored();
    assert.ok(faulted.requests[a.requestId] && !faulted.requests[b.requestId], `${variant}: A stays open; B archives`);
    assert.equal(faulted.readinessPending.plans[sha(PLAN)].requestId, b.requestId);
    assert.equal(staleWarning(run, prepared.requestId, 1001).planCount, 34, 'P and the 33 other plans are all stale');
    fs.unlinkSync(path.join(d.archive, 'readiness'));
    faulted.receipts[a.requestId].consumedAt = 1001;
    fs.writeFileSync(d.stateFile, JSON.stringify(faulted));
    const loc = { home: c.home, workspace: d.workspace };
    if (variant === 'retry heals') {
      run.prepare(1002);
      assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2, 'B is retried after A\'s write, so the index names B');
      assert.ok(!readinessIndexHealth(loc, run.stored()).stale.includes(sha(PLAN)), 'P is healthy after that pass');
      // The other plans retry a bounded number per pass and heal over the following passes.
      for (let pass = 0; pass < 5; pass++) run.prepare(1003 + pass);
      assert.equal(staleWarning(run, prepared.requestId, 1010), undefined);
    } else {
      // A's own index write succeeds; B's retry is still refused, while the other plans heal over bounded passes.
      refuseIndexFor(sha(PLAN), () => { for (let pass = 0; pass < 6; pass++) run.prepare(1002 + pass); }, 1);
      assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 1, 'precondition: the index names the older A');
      const warning = staleWarning(run, prepared.requestId, 1010);
      assert.equal(warning.planCount, 1, 'only P is still stale');
      assert.deepEqual(warning.plans, [sha(PLAN).slice(0, 12)]);
      assert.deepEqual(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }), { id: b.receipt.id, requestId: b.requestId, verdict: 'escalate', recordedAt: 2 }, 'B, not the indexed A, is cited');
    }
  }
});

test('F2: every refused plan is represented, beyond any per-warning bound', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  redirectIndex(c, d);
  const plans = Array.from({ length: 32 }, (_, i) => `docs/plans/q${String(i).padStart(2, '0')}.md`);
  run.seed(plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0)));
  const prepared = run.prepare(1000);
  const stored = run.stored();
  assert.equal(Object.keys(stored.requests).length, 1, 'only the new action request stays live');
  assert.equal(Object.keys(stored.readinessPending.plans).length, 32);
  const status = run.status(prepared.requestId, 1001);
  assert.equal(status.warnings.length, 1, 'one aggregated warning');
  const [warning] = status.warnings;
  assert.deepEqual([warning.planCount, warning.omittedPlans, warning.atLeast], [32, 24, undefined]);
  assert.deepEqual(warning.plans, plans.slice(-8).reverse().map(plan => sha(plan).slice(0, 12)), 'at most 8 short hashes, newest first');
  assert.ok(JSON.stringify(warning).length < 1024, 'status stays small');
});

test('F3: past 256 stale plans the count is a stated lower bound, and stays exact below it', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  redirectIndex(c, d);
  const plans = Array.from({ length: 300 }, (_, i) => `docs/plans/r${String(i).padStart(3, '0')}.md`);
  run.seed(plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0)));
  const prepared = run.prepare(1000);
  const stored = run.stored();
  assert.equal(Object.keys(stored.readinessPending.plans).length, 256, 'tracking is bounded');
  assert.equal(stored.readinessPending.plans[sha(plans[0])], undefined, 'the oldest plans are dropped first');
  assert.ok(stored.readinessPending.plans[sha(plans[299])]);
  const warning = staleWarning(run, prepared.requestId, 1001);
  assert.deepEqual([warning.planCount, warning.atLeast, warning.omittedPlans], [256, true, 248]);
  assert.match(warning.message, /at least 256 plan/);
  // Another pass under the same fault neither drifts nor grows.
  run.prepare(1002);
  assert.equal(staleWarning(run, prepared.requestId, 1003).planCount, 256);
  assert.equal(run.stored().readinessPending.untracked, 44, 'the 44 dropped plans are counted, not forgotten');
  // Under the fault the reconciliation sweep advances but every write is refused, so it cannot clear.
  const refused = staleWarning(run, prepared.requestId, 1003);
  assert.match(refused.message, /up to 44 untracked plan/);
  assert.match(refused.message, /reconciling/);
  assert.doesNotMatch(refused.message, /operation|ae resources/, 'no command to run');
  assert.deepEqual([refused.reconciling.swept, refused.reconciling.total], [64, 300]);
  assert.equal(latestArchivedReadiness({ home: c.home, workspace: d.workspace }, plans[0]), null, 'precondition: a dropped plan has no index');
  // The fault clears: the refused sweep restarts, the next one completes cleanly within bounded passes.
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  let passes = 0;
  // A sweep slice runs at most once per 30 seconds of decision writes.
  run.prepare(1004);
  assert.equal(run.stored().readinessPending.sweep.swept, 64, 'a write within 30 seconds of the last slice runs none');
  while (run.stored().readinessPending && passes < 40) run.prepare(1002 + 30000 * ++passes);
  assert.ok(passes <= 12, `the marker clears within bounded passes (${passes})`);
  assert.equal(staleWarning(run, prepared.requestId, 1002 + 30000 * (passes + 1)), undefined);
  assert.equal(latestArchivedReadiness({ home: c.home, workspace: d.workspace }, plans[0]).recordedAt, 1, 'the sweep rebuilt a dropped plan\'s index');
});

test('a transient fault on an older receipt is covered once the newer receipt indexes in the same pass', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  run.seed([r1, r2]);
  const { mkdirSync } = fs;
  let refused = 0;
  fs.mkdirSync = (dir, ...rest) => { if (!refused && String(dir).endsWith(`${path.sep}readiness`)) { refused += 1; throw new Error('transient index fault'); } return mkdirSync(dir, ...rest); };
  let prepared;
  try { prepared = run.prepare(1000); } finally { fs.mkdirSync = mkdirSync; }
  assert.equal(refused, 1);
  assert.equal(run.stored().readinessPending, undefined, 'R2\'s index covers R1');
  assert.equal(run.status(prepared.requestId, 1001).warnings, undefined);
  assert.equal(latestArchivedReadiness({ home: c.home, workspace: d.workspace }, PLAN).recordedAt, 2);
});

test('an index that is already current writes nothing and notes nothing; a newer refused receipt is noted', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const a = d.readiness('escalate', 1);
  assert.deepEqual(compactDecisions(loc, d.state([a])), []);
  const { openSync } = fs;
  let attempts = 0;
  fs.openSync = (file, flags, ...rest) => {
    if (flags === 'wx' && String(file).includes(`${path.sep}readiness${path.sep}`)) { attempts += 1; throw new Error('index writes still fail'); }
    return openSync(file, flags, ...rest);
  };
  try {
    const hydrated = d.state([]);
    hydrateArchivedDecision(loc, hydrated, a.requestId);
    assert.deepEqual(compactDecisions(loc, hydrated), []);
    assert.deepEqual(Object.keys(hydrated.requests), [], 'the hydrated request is retired again');
    assert.equal(attempts, 0, 'the index already held A, so nothing was written');
    assert.equal(hydrated.readinessPending, undefined);
    const b = d.readiness('blocked', 2), next = d.state([b]);
    const faults = compactDecisions(loc, next);
    assert.ok(attempts > 0);
    assert.deepEqual(faults.map(item => item.plan), [sha(PLAN)]);
    assert.equal(next.readinessPending.plans[sha(PLAN)].recordedAt, 2);
  } finally { fs.openSync = openSync; }
});

test('another plan\'s successful index write never makes a refused plan look healthy', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const a = readinessFor(d, PLAN, 'blocked', 1, 600 * 1024), b = readinessFor(d, 'docs/plans/b.md', 'escalate', 2);
  run.seed([a, b]);
  const prepared = refuseIndexFor(sha(PLAN), () => run.prepare(1000));
  assert.deepEqual(staleWarning(run, prepared.requestId, 1001).plans, [sha(PLAN).slice(0, 12)], 'B indexed; A did not');
  const c2 = readinessFor(d, 'docs/plans/c.md', 'escalate', 3, 600 * 1024), stored = run.stored();
  fs.writeFileSync(d.stateFile, JSON.stringify({ ...stored, requests: { ...stored.requests, [c2.requestId]: c2.request }, receipts: { ...stored.receipts, [c2.requestId]: c2.receipt } }));
  refuseIndexFor(sha(PLAN), () => run.prepare(1002));
  assert.equal(staleWarning(run, prepared.requestId, 1003).planCount, 1);
  run.prepare(1004);
  assert.equal(run.status(prepared.requestId, 1005).warnings, undefined);
  assert.equal(latestArchivedReadiness({ home: c.home, workspace: d.workspace }, PLAN).recordedAt, 1);
});

test('an index current for an older request still derives the plan\'s newest receipt as stale', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  assert.deepEqual(compactDecisions(loc, d.state([readinessFor(d, PLAN, 'escalate', 2, 600 * 1024)])), []);
  const older = readinessFor(d, PLAN, 'escalate', 1, 600 * 1024), newest = readinessFor(d, PLAN, 'blocked', 3);
  const state = d.state([older, newest]);
  const { openSync } = fs;
  let refused = 0;
  fs.openSync = (file, flags, ...rest) => {
    if (flags === 'wx' && String(file).includes(`${path.sep}readiness${path.sep}`)) { refused += 1; throw new Error('index writes fail'); }
    return openSync(file, flags, ...rest);
  };
  let faults;
  try { faults = compactDecisions(loc, state); } finally { fs.openSync = openSync; }
  assert.equal(refused, 1, 'only the newest request tried to write, once per pass');
  assert.deepEqual(Object.keys(state.requests), []);
  assert.deepEqual(faults.map(item => [item.requestId, item.plan]), [[newest.requestId, sha(PLAN)]]);
  assert.deepEqual({ ...readinessIndexHealth(loc, state), archive: undefined }, { stale: [sha(PLAN)], capped: false, untracked: 0, archive: undefined });
});

const writeExposure = (c, entries) => {
  const file = path.join(checkoutRuntimeDir(c.ws, { home: c.home }), exposureRel(PLAN));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, plan: PLAN, entries }, null, 2)}\n`);
};

test('F4: hostile exposure entries with control-character IDs never block a real delivery', t => {
  const c = seeded(t);
  writeExposure(c, Array.from({ length: 64 }, (_, i) => ({ id: `evil/\u001b[31m${i}\r\n`, layer: 'golden', firstExposedAt: '2030-01-01T00:00:00.000Z', lastExposedAt: '2030-01-01T00:00:00.000Z', count: 1 })));
  const record = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  assert.deepEqual(record.entries.map(entry => entry.id), ['real/learning'], 'the real learning is recorded and the hostile entries dropped');
});

test('F4a: a well-formed ID with only a future time is clamped to the present and kept', t => {
  const c = seeded(t);
  const late = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  writeExposure(c, [{ id: 'future/one', layer: 'golden', firstExposedAt: late, lastExposedAt: late, count: 3 }]);
  const before = Date.now();
  const next = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  const future = next.entries.find(entry => entry.id === 'future/one');
  assert.equal(future?.count, 3, 'the count survives');
  assert.ok(Date.parse(future.lastExposedAt) <= Date.now() && Date.parse(future.lastExposedAt) >= before, 'lastExposedAt is clamped to the present');
  assert.ok(Date.parse(future.firstExposedAt) <= Date.now(), 'firstExposedAt is clamped too');
  // Future times sort as the present, so 64 of them never evict a real delivery.
  writeExposure(c, Array.from({ length: 64 }, (_, i) => ({ id: `future/n${String(i).padStart(2, '0')}`, layer: 'golden', firstExposedAt: late, lastExposedAt: late, count: 1 })));
  const crowded = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  assert.ok(crowded.entries.some(entry => entry.id === 'real/learning'), 'the real delivery is kept');
  assert.equal(crowded.entries.length, 64);
});

test('F4b: a malformed ID with only a past time is dropped, and a count below one is dropped', t => {
  const c = seeded(t);
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  writeExposure(c, [
    { id: 'Bad Id!', layer: 'golden', firstExposedAt: past, lastExposedAt: past, count: 4 },
    { id: 'zero/one', layer: 'golden', firstExposedAt: past, lastExposedAt: past, count: 0 },
    { id: 'past/one', layer: 'golden', firstExposedAt: past, lastExposedAt: past, count: 2 },
  ]);
  const next = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  assert.deepEqual(next.entries.map(entry => [entry.id, entry.count]), [['past/one', 2], ['real/learning', 1]]);
});

test('F5: the delivered gate accepts only well-formed exposure entries, with a hex version', t => {
  const c = seeded(t);
  const check = id => () => validateFeedbackFields({ operation: 'x', decision: 'no-learning', rationale: 'r', recalled: [{ id, verdict: 'helped' }] }, { recordRoot: c.ws, planPath: PLAN, home: c.home });
  const now = new Date().toISOString(), late = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  writeExposure(c, [
    { id: 'ghost/one', lastExposedAt: 'never', count: -5, version: 'v'.repeat(2000) },
    { id: 'ghost/two', lastExposedAt: now, count: 1, version: 'v'.repeat(2000) },
    { id: 'ghost/three', lastExposedAt: late, count: 1 },
    { id: 'ghost/four', lastExposedAt: now, count: 0 },
    { id: 'ok/one', lastExposedAt: now, count: 1, version: 'a'.repeat(64) },
  ]);
  for (const id of ['ghost/one', 'ghost/two', 'ghost/four']) assert.throws(check(id), /never delivered/, id);
  assert.deepEqual(check('ok/one')().recalled, [{ id: 'ok/one', verdict: 'helped', version: 'a'.repeat(64) }]);
  assert.deepEqual(check('ghost/three')().recalled, [{ id: 'ghost/three', verdict: 'helped' }], 'a future time alone is valid (clock correction)');
});

// Eighth review pass (PR #123): untracked plans stay reported until a reconciliation sweep, retries write only what the
// request archive proves and are bounded per pass, and a backward clock correction never loses exposure counts.

const stableJson = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
const hashOf = value => crypto.createHash('sha256').update(stableJson(value)).digest('hex');
const indexFile = (d, planPath) => path.join(d.archive, 'readiness', `${sha(planPath)}.json`);

test('G1: plans dropped past the tracking bound stay reported until a reconciliation sweep completes, which rebuilds their index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: 258 }, (_, i) => `docs/plans/u${String(i).padStart(3, '0')}.md`);
  // Every plan is indexed at t=1.
  assert.deepEqual(compactDecisions(loc, d.state(plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', 1, i === 0 ? 600 * 1024 : 0)))), []);
  fs.renameSync(path.join(d.archive, 'readiness'), path.join(c.dir, 'elsewhere'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'readiness'), 'dir');
  // A newer receipt per plan archives while the index is redirected; the two oldest are dropped from tracking.
  const state = d.state(plans.map((planPath, i) => readinessFor(d, planPath, 'blocked', 1000 + i, i === 0 ? 600 * 1024 : 0)));
  assert.equal(compactDecisions(loc, state).length, 258);
  assert.equal(Object.keys(state.readinessPending.plans).length, 256);
  assert.equal(state.readinessPending.plans[sha(plans[0])], undefined);
  assert.equal(state.readinessPending.sweep, undefined, 'a pass that drops plans starts no sweep');
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  const persist = () => { fs.mkdirSync(path.dirname(d.stateFile), { recursive: true }); fs.writeFileSync(d.stateFile, JSON.stringify(state)); };
  // 516 archived records, 64 per pass: the marker persists for eight passes and clears on the ninth.
  for (let pass = 1; pass <= 8; pass++) {
    compactDecisions(loc, state);
    assert.equal(state.readinessPending.untracked, 2, `pass ${pass}: the marker persists until the sweep completes`);
    assert.equal(state.readinessPending.sweep.swept, 64 * pass);
  }
  persist();
  const warning = staleWarning(run, undefined, 11);
  assert.equal(warning.untrackedPlans, 2);
  assert.match(warning.message, /swept 512 of 516 archived request record/);
  assert.deepEqual(readinessIndexHealth(loc, state).sweep, { swept: 512, total: 516, unreadable: 0, failed: 0 });
  compactDecisions(loc, state);
  assert.equal(state.readinessPending?.untracked, undefined, 'a clean full sweep clears the marker');
  assert.equal(latestArchivedReadiness(loc, plans[0]).recordedAt, 1000, 'the sweep rebuilt the dropped plans\' indexes');
  assert.equal(latestArchivedReadiness(loc, plans[1]).recordedAt, 1001);
  for (let pass = 0; pass < 4 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'the tracked notes leave once their indexes hold');
  persist();
  assert.equal(staleWarning(run, undefined, 13), undefined);
  assert.throws(() => decisionResultOf({ workspace: c.ws, home: c.home, input: { schema: 1, operation: 'repair' } }), /unsupported decision operation; use prepare, record or status/);
});

/** An archive of `count` single-plan readiness records whose indexes are gone, and state marking `untracked` plans. */
function untrackedArchive(c, d, count, untracked) {
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: count }, (_, i) => `docs/plans/w${String(i).padStart(3, '0')}.md`);
  const items = plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0));
  assert.deepEqual(compactDecisions(loc, d.state(items)), []);
  fs.rmSync(path.join(d.archive, 'readiness'), { recursive: true });
  return { loc, plans, items, state: { ...d.state([]), readinessPending: { plans: {}, untracked } } };
}

test('G1b: an unreadable record or a refused write keeps the marker, and the warning says why', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, plans, items, state } = untrackedArchive(c, d, 100, 3);
  const record = path.join(d.archive, 'requests', `${items[5].requestId}.json`), bytes = fs.readFileSync(record);
  fs.writeFileSync(record, bytes.subarray(0, 40));
  compactDecisions(loc, state); compactDecisions(loc, state);
  assert.equal(state.readinessPending.untracked, 3, 'an unreadable record keeps the marker');
  assert.deepEqual(state.readinessPending.sweep.last, { unreadable: 1, failed: 0, offenders: [{ file: `requests/${items[5].requestId}.json`, reason: 'unreadable-record' }] }, 'the sweep restarts and keeps what it found');
  assert.equal(state.readinessPending.sweep.swept, 0);
  assert.equal(latestArchivedReadiness(loc, plans[6]).recordedAt, 7, 'readable records were still reconciled');
  fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
  fs.writeFileSync(d.stateFile, JSON.stringify(state));
  assert.match(staleWarning(run, undefined, 11).message, /previous sweep found 1 unreadable request record/);
  fs.writeFileSync(record, bytes);
  // A refused index write also keeps the marker.
  fs.rmSync(path.join(d.archive, 'readiness'), { recursive: true });
  redirectIndex(c, d);
  compactDecisions(loc, state); compactDecisions(loc, state);
  assert.equal(state.readinessPending.untracked, 3);
  assert.deepEqual({ ...state.readinessPending.sweep.last, offenders: state.readinessPending.sweep.last.offenders.length }, { unreadable: 0, failed: 100, offenders: 8, offendersTruncated: true }, 'at most 8 offending files are named');
  assert.ok(state.readinessPending.sweep.last.offenders.every(item => item.reason === 'refused-write' && item.file.startsWith('readiness/')), 'each refused index write is named with its reason');
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  compactDecisions(loc, state); compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'a clean full sweep clears the marker');
  assert.equal(latestArchivedReadiness(loc, plans[5]).recordedAt, 6);
});

test('G1c: each pass reads at most 64 request records, and the sweep completes over passes', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const { loc, plans, state } = untrackedArchive(c, d, 200, 1);
  const { openSync } = fs;
  let reads = 0;
  fs.openSync = (file, flags, ...rest) => {
    if (String(file).includes(`${path.sep}requests${path.sep}`)) reads += 1;
    return openSync(file, flags, ...rest);
  };
  try {
    for (let pass = 1; pass <= 3; pass++) {
      reads = 0;
      compactDecisions(loc, state);
      assert.ok(reads <= 64, `pass ${pass}: ${reads} request records read`);
      assert.deepEqual([state.readinessPending.untracked, state.readinessPending.sweep.swept, state.readinessPending.sweep.total], [1, 64 * pass, 200]);
    }
    reads = 0;
    compactDecisions(loc, state);
    assert.ok(reads <= 64);
  } finally { fs.openSync = openSync; }
  assert.equal(state.readinessPending, undefined, 'the fourth pass completes the sweep and clears the marker');
  assert.ok(plans.every((planPath, i) => latestArchivedReadiness(loc, planPath)?.recordedAt === i + 1), 'every index was rebuilt');
});

test('G1d: computing status creates no decision state', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  assert.equal(run.status(undefined, 1).status, 'missing');
  assert.equal(fs.existsSync(path.join(c.home, 'decisions')), false);
  assert.equal(fs.existsSync(d.archive), false);
});

test('H1: a poisoned index time never drops a newer note or makes the plan look healthy', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  // A real id and request id with a forged time and a valid self-hash.
  const value = { schema: 1, workspace: d.workspace, planPath: PLAN, receipt: { id: r1.receipt.id, requestId: r1.requestId, verdict: 'escalate', recordedAt: 1e15 } };
  fs.writeFileSync(indexFile(d, PLAN), `${stableJson({ ...value, id: hashOf(value) })}\n`);
  const state = d.state([r2]);
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  assert.equal(state.readinessPending.plans[sha(PLAN)].requestId, r2.requestId);
  assert.deepEqual(readinessIndexHealth(loc, state).stale, [sha(PLAN)], 'the forged time does not make the index hold');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'the retry replaced the poisoned index');
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
  fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
  fs.writeFileSync(d.stateFile, JSON.stringify(state));
  assert.deepEqual(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }), { id: r2.receipt.id, requestId: r2.requestId, verdict: 'blocked', recordedAt: 2 });
});

test('H2: a request record unreadable for one pass never drops its note or lets an older receipt replace it', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2), mid = d.readiness('escalate', 1.5);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const state = d.state([r2]);
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  assert.equal(state.readinessPending.plans[sha(PLAN)].requestId, r2.requestId);
  const record = path.join(d.archive, 'requests', `${r2.requestId}.json`);
  // A read that fails (EMFILE) is transient; a record that reads but is invalid proves nothing (M1).
  emfileOn(record, () => compactDecisions(loc, state), Infinity);
  assert.equal(state.readinessPending?.plans[sha(PLAN)]?.requestId, r2.requestId, 'an unreadable record keeps the note');
  // An older receipt whose index write is refused never replaces a note it cannot disprove.
  state.requests[mid.requestId] = mid.request; state.receipts[mid.requestId] = mid.receipt;
  emfileOn(record, () => refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state)), Infinity);
  assert.equal(state.readinessPending.plans[sha(PLAN)]?.requestId, r2.requestId, 'the older receipt does not replace the note');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
  fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
  fs.writeFileSync(d.stateFile, JSON.stringify(state));
  assert.deepEqual(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }), { id: r2.receipt.id, requestId: r2.requestId, verdict: 'blocked', recordedAt: 2 }, 'R2 is cited after the restore');
});

test('G2: a retry writes only the citation the retained request record proves', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  // A note naming R1 with a forged time, and a note naming no retained request.
  const forged = d.state([]);
  forged.readinessPending = { plans: {
    [sha(PLAN)]: { planPath: PLAN, id: r1.receipt.id, requestId: r1.requestId, verdict: 'ready', recordedAt: 1e15 },
    [sha('docs/plans/ghost.md')]: { planPath: 'docs/plans/ghost.md', id: 'e'.repeat(64), requestId: 'f'.repeat(64), verdict: 'ready', recordedAt: 1e15 },
  } };
  compactDecisions(loc, forged);
  assert.equal(forged.readinessPending, undefined, 'both notes leave: one proves R1, which the index holds; the other proves nothing');
  assert.equal(JSON.parse(fs.readFileSync(indexFile(d, PLAN), 'utf8')).receipt.recordedAt, 1, 'the index never takes the note\'s time');
  assert.equal(fs.existsSync(indexFile(d, 'docs/plans/ghost.md')), false, 'an unproven note writes nothing');
  const r3 = d.readiness('blocked', 3);
  assert.deepEqual(compactDecisions(loc, d.state([r3])), []);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 3, 'a later real receipt is indexed');
  fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
  fs.writeFileSync(d.stateFile, JSON.stringify(d.state([])));
  assert.deepEqual(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }), { id: r3.receipt.id, requestId: r3.requestId, verdict: 'blocked', recordedAt: 3 });
  // An index poisoned by an earlier version never hides a later real receipt.
  const value = { schema: 1, workspace: d.workspace, planPath: PLAN, receipt: { id: r3.receipt.id, requestId: r3.requestId, verdict: 'blocked', recordedAt: 1e15 } };
  fs.writeFileSync(indexFile(d, PLAN), `${stableJson({ ...value, id: hashOf(value) })}\n`);
  const r4 = d.readiness('escalate', 4);
  assert.deepEqual(compactDecisions(loc, d.state([r4])), []);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 4);
});

test('G3: one pass retries at most 8 noted index writes, and every note is retried in turn', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: 256 }, (_, i) => `docs/plans/v${String(i).padStart(3, '0')}.md`);
  const state = d.state(plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0)));
  const { openSync } = fs;
  let attempts = [];
  fs.openSync = (file, flags, ...rest) => {
    if (flags === 'wx' && String(file).includes(`${path.sep}readiness${path.sep}`)) { attempts.push(/[a-f0-9]{64}/.exec(path.basename(String(file)))?.[0]); throw new Error('index directory refuses writes'); }
    return openSync(file, flags, ...rest);
  };
  try {
    compactDecisions(loc, state);
    assert.equal(attempts.length, 256, 'each archived receipt tries its own write once');
    assert.equal(Object.keys(state.readinessPending.plans).length, 256);
    const seen = new Map();
    for (let pass = 0; pass < 32; pass++) {
      attempts = [];
      compactDecisions(loc, state);
      assert.ok(attempts.length <= 8, `pass ${pass}: ${attempts.length} index writes attempted`);
      for (const key of attempts) seen.set(key, (seen.get(key) || 0) + 1);
    }
    assert.equal(seen.size, 256, 'round-robin: every note was retried');
    assert.ok([...seen.values()].every(count => count === 1), 'and none twice before the others');
  } finally { fs.openSync = openSync; }
});

test('G4: a backward clock correction never deletes an exposure count', t => {
  const c = seeded(t);
  const late = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  writeExposure(c, [{ id: c.id, layer: 'golden', firstExposedAt: late, lastExposedAt: late, count: 7 }]);
  const gate = validateFeedbackFields({ operation: 'x', decision: 'no-learning', rationale: 'r', recalled: [{ id: c.id, verdict: 'helped' }] }, { recordRoot: c.ws, planPath: PLAN, home: c.home });
  assert.deepEqual(gate.recalled.map(entry => entry.id), [c.id], 'the gate accepts the entry');
  assert.equal(exposureTotals(c.ws, { home: c.home }).get(c.id)?.exposed, 7, 'totals count it');
  assert.ok(Date.parse(exposureTotals(c.ws, { home: c.home }).get(c.id).last_exposed) <= Date.now(), 'last_exposed reads as no later than the present');
  const next = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  assert.equal(next.entries.find(entry => entry.id === c.id)?.count, 7, 'the count survives another recordExposure');
  const again = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: c.id }] });
  assert.equal(again.entries.find(entry => entry.id === c.id)?.count, 8);
  assert.equal(exposureTotals(c.ws, { home: c.home }).get(c.id).exposed, 8);
});

// Tenth review pass (PR #123): a transient read failure never downgrades an index, the reconciliation sweep is off the
// pre-tool hot path and throttled, compaction reads only the indexes of notes it retries, and hostile notes are bounded.

const faultsOf = state => state.archiveFaults && { count: state.archiveFaults.count, files: state.archiveFaults.files };
const persistState = (d, state) => { fs.mkdirSync(path.dirname(d.stateFile), { recursive: true }); fs.writeFileSync(d.stateFile, JSON.stringify(state)); };

test('J1: an indexed newer record unreadable for one pass never lets an older receipt replace the index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const a = d.readiness('escalate', 1), b = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([b])), []);
  const record = path.join(d.archive, 'requests', `${b.requestId}.json`);
  const state = d.state([a]);
  const faults = emfileOn(record, () => compactDecisions(loc, state), Infinity);
  assert.deepEqual(faults.map(item => item.requestId), [a.requestId]);
  assert.match(faults[0].message, /cannot be read, so the index is kept/);
  assert.equal(JSON.parse(fs.readFileSync(indexFile(d, PLAN), 'utf8')).receipt.requestId, b.requestId, 'the index still names B');
  assert.equal(state.readinessPending.plans[sha(PLAN)].requestId, a.requestId, 'A is noted for a later retry');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'once B reads again, the index holds it and A\'s note leaves');
  persistState(d, state);
  assert.deepEqual(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }), { id: b.receipt.id, requestId: b.requestId, verdict: 'blocked', recordedAt: 2 }, 'B is cited');
  // The sweep: B unreadable again; A's write is refused rather than downgrading, so the sweep cannot finish
  // clean, and the refused write names B's record, the file that blocks it, not the index.
  state.readinessPending = { plans: {}, untracked: 1 };
  emfileOn(record, () => compactDecisions(loc, state), Infinity);
  assert.equal(state.readinessPending.untracked, 1, 'the marker stays');
  assert.deepEqual(state.readinessPending.sweep.last, { unreadable: 1, failed: 1, offenders: [{ file: `requests/${b.requestId}.json`, reason: 'unreadable-record' }] });
  assert.equal(JSON.parse(fs.readFileSync(indexFile(d, PLAN), 'utf8')).receipt.requestId, b.requestId, 'the sweep kept B too');
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
});

test('J2: a guarded tool call never lists the request archive; decision writes advance a throttled sweep, status does not', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, plans, state } = untrackedArchive(c, d, 100, 1);
  persistState(d, state);
  const policy = { enabled: true, revision: 'consent-1', tools: ['execute'], budgets: { maxDecisions: 1, maxRepairs: 1, maxAcquisitions: 1, maxSeconds: 60 } };
  const action = { tool: 'Bash', input: { command: 'node test.mjs' }, cwd: d.workspace };
  const { opendirSync, readdirSync } = fs;
  let listings = 0;
  const requests = file => String(file).endsWith(`${path.sep}requests`);
  fs.opendirSync = (file, ...rest) => { if (requests(file)) listings += 1; return opendirSync(file, ...rest); };
  fs.readdirSync = (file, ...rest) => { if (requests(file)) listings += 1; return readdirSync(file, ...rest); };
  try {
    for (let i = 0; i < 3; i++) {
      const checked = inspectDecisionAction({ workspace: c.ws, home: c.home, policy, sessionId: 'session-x', action, consume: true, now: 100000 + i });
      assert.equal(checked.authorized, false);
    }
    assert.equal(listings, 0, 'the consume path never lists requests/');
    assert.deepEqual([run.stored().readinessPending.sweep?.swept ?? 0, run.stored().readinessPending.sweep?.lastSweepAt], [0, undefined], 'and runs no sweep slice');
    run.status(undefined, 100010);
    assert.equal(listings, 0, 'status runs no slice');
    run.prepare(100020);
    assert.equal(listings, 1, 'a decision write runs one due slice');
    assert.equal(run.stored().readinessPending.sweep.swept, 64);
    run.status(undefined, 110000);
    run.prepare(120000);
    assert.equal(listings, 1, 'within 30 seconds of the last slice, a write does not list again');
    assert.equal(run.stored().readinessPending.sweep.swept, 64);
    run.prepare(130030);
    assert.equal(listings, 2, 'a write 30 seconds later runs the next slice');
  } finally { fs.opendirSync = opendirSync; fs.readdirSync = readdirSync; }
  assert.equal(run.stored().readinessPending, undefined, 'the sweep completed cleanly over decision writes');
  assert.ok(plans.every((planPath, i) => latestArchivedReadiness(loc, planPath)?.recordedAt === i + 1));
  const warning = staleWarning(run, undefined, 140000);
  assert.equal(warning, undefined);
});

test('J2b: a sweep that cannot complete says why plainly, and the warning names the throttle', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state } = untrackedArchive(c, d, 3, 2);
  state.readinessPending.sweep = { swept: 0, unreadable: 0, failed: 0, total: 70000, last: { unreadable: 2, failed: 0, overCap: true }, lastSweepAt: 1000 };
  persistState(d, state);
  const warning = staleWarning(run, undefined, 1001);
  assert.match(warning.message, /at most every 30 seconds/);
  assert.match(warning.message, /2 unreadable request record/);
  assert.match(warning.message, /stays for good while those records remain unreadable/);
  assert.match(warning.message, /more records than one sweep can list, so no sweep can complete/);
  assert.equal(run.stored().readinessPending.sweep.lastSweepAt, 1000, 'status ran no slice');
  assert.match(warning.message, /on decision prepare or record; status only reports it/);
});

test('J3: with 256 notes, one compaction pass reads at most 16 indexes', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: 256 }, (_, i) => `docs/plans/x${String(i).padStart(3, '0')}.md`);
  const items = plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0));
  assert.deepEqual(compactDecisions(loc, d.state(items)), []);
  const state = d.state([]);
  state.readinessPending = { plans: Object.fromEntries(items.map((item, i) => [sha(plans[i]), { planPath: plans[i], id: item.receipt.id, requestId: item.requestId, verdict: 'escalate', recordedAt: i + 1 }])) };
  const { openSync } = fs;
  let reads = 0;
  fs.openSync = (file, ...rest) => { if (String(file).includes(`${path.sep}readiness${path.sep}`)) reads += 1; return openSync(file, ...rest); };
  let passes = 0;
  try {
    while (state.readinessPending && passes < 40) {
      reads = 0;
      compactDecisions(loc, state);
      passes += 1;
      assert.ok(reads <= 16, `pass ${passes}: ${reads} index reads`);
    }
  } finally { fs.openSync = openSync; }
  assert.equal(state.readinessPending, undefined, 'every held note leaves in turn');
  assert.ok(passes <= 32, `within ${passes} passes`);
});

test('J4: a note tried "in the future" is still retried in turn', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: 9 }, (_, i) => `docs/plans/y${i}.md`);
  const items = plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0));
  const state = d.state(items);
  const { openSync } = fs;
  let attempts = [];
  fs.openSync = (file, flags, ...rest) => {
    if (flags === 'wx' && String(file).includes(`${path.sep}readiness${path.sep}`)) { attempts.push(/[a-f0-9]{64}/.exec(path.basename(String(file)))?.[0]); throw new Error('index directory refuses writes'); }
    return openSync(file, flags, ...rest);
  };
  try {
    compactDecisions(loc, state);
    const hostile = sha(plans[0]);
    state.readinessPending.plans[hostile].tried = 1e15;
    const seen = new Set();
    for (let pass = 0; pass < 3; pass++) { attempts = []; compactDecisions(loc, state); attempts.forEach(key => seen.add(key)); }
    assert.ok(seen.has(hostile), 'the hostile note was retried');
    assert.ok(Object.values(state.readinessPending.plans).every(entry => entry.tried <= state.readinessPending.pass));
  } finally { fs.openSync = openSync; }
});

test('J4b: plans dropped from an over-bound stored state restart the sweep, which rebuilds their indexes', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const { loc, plans, state } = untrackedArchive(c, d, 10, 1);
  // 257 well-formed notes naming no retained request, and a sweep cursor already past every record.
  state.readinessPending.plans = Object.fromEntries(Array.from({ length: 257 }, (_, i) => {
    const planPath = `docs/plans/z${i}.md`;
    return [sha(planPath), { planPath, id: sha(`id-${i}`), requestId: sha(`req-${i}`), verdict: 'ready', recordedAt: 1e6 + i }];
  }));
  state.readinessPending.sweep = { after: `${'f'.repeat(64)}.json`, swept: 10, unreadable: 0, failed: 0, total: 10 };
  compactDecisions(loc, state);
  assert.ok(plans.every((planPath, i) => latestArchivedReadiness(loc, planPath)?.recordedAt === i + 1), 'the restarted sweep reconciled every record');
});

test('J4c: a note whose own time is older than its record proves never hides a stale index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const state = d.state([r2]);
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  state.readinessPending.plans[sha(PLAN)].recordedAt = 0;
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2, 'the retry proved R2 and wrote it');
});

// Eleventh review pass (PR #123): only a missing index reads as "no index", a sweep cursor past every record restarts,
// a forged note time never discards a newer receipt, status is lock-free, the consume path retries nothing, and
// exposure, feedback-record and delivery checks are strict.

/** Fail the next `count` opens of `file` (reads and writes alike) with EMFILE, then run normally. */
function emfileOn(file, fn, count = 1) {
  const { openSync } = fs;
  let failed = 0;
  fs.openSync = (target, ...rest) => {
    if (String(target) === file && failed < count) { failed += 1; throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }); }
    return openSync(target, ...rest);
  };
  try { return fn(); } finally { fs.openSync = openSync; assert.ok(failed > 0, 'the index read was attempted'); }
}

test('K1: an index read that fails (EMFILE) never lets an older receipt replace a newer index, in any path', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const a = d.readiness('escalate', 1), b = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([b])), []);
  const names = () => JSON.parse(fs.readFileSync(indexFile(d, PLAN), 'utf8')).receipt.requestId;
  // Normal compaction.
  const state = d.state([a]);
  const faults = emfileOn(indexFile(d, PLAN), () => compactDecisions(loc, state));
  assert.equal(names(), b.requestId, 'the index still names the newer receipt');
  assert.deepEqual(faults.map(item => item.requestId), [a.requestId]);
  assert.match(faults[0].message, /readiness index cannot be read, so it is kept/);
  assert.equal(state.readinessPending.plans[sha(PLAN)].requestId, a.requestId, 'the refused citation is noted');
  persistState(d, state);
  const warning = emfileOn(indexFile(d, PLAN), () => staleWarning(run, undefined, 11), Infinity);
  assert.equal(warning.planCount, 1, 'status reports the plan while its index cannot be read');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'once the index reads, it holds the newer receipt and the note leaves');
  // The hydrated re-archive branch: the failure is a fault and an untracked plan, never a silent success.
  const hydrated = d.state([]);
  hydrateArchivedDecision(loc, hydrated, a.requestId);
  const again = emfileOn(indexFile(d, PLAN), () => compactDecisions(loc, hydrated, { sweep: false }));
  assert.equal(names(), b.requestId);
  assert.match(again[0].message, /re-archived request/);
  assert.deepEqual([hydrated.readinessPending.untracked, hydrated.readinessPending.plans], [1, {}]);
  persistState(d, hydrated);
  assert.equal(staleWarning(run, undefined, 12).untrackedPlans, 1, 'status reports it');
  // The sweep: a failed index read counts as failed, so the sweep cannot finish clean and keeps the marker.
  const swept = d.state([]);
  swept.readinessPending = { plans: {}, untracked: 1 };
  emfileOn(indexFile(d, PLAN), () => compactDecisions(loc, swept));
  assert.equal(names(), b.requestId);
  assert.equal(swept.readinessPending.untracked, 1, 'the marker stays');
  assert.deepEqual(swept.readinessPending.sweep.last, { unreadable: 0, failed: 1, offenders: [{ file: `readiness/${sha(PLAN)}.json`, reason: 'refused-write' }] });
  compactDecisions(loc, swept);
  assert.equal(swept.readinessPending, undefined, 'a later clean sweep clears it');
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
});

test('K2: a sweep cursor past every record restarts the sweep instead of clearing the marker', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const { loc, plans, state } = untrackedArchive(c, d, 100, 1);
  state.readinessPending.sweep = { after: `${'f'.repeat(64)}.json`, swept: 100, unreadable: 0, failed: 0, total: 100 };
  compactDecisions(loc, state);
  assert.equal(state.readinessPending?.untracked, 1, 'the marker stays: nothing was swept');
  assert.equal(state.readinessPending.sweep.swept, 64, 'the sweep restarted from the beginning');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'the full pass clears it');
  assert.ok(plans.every((planPath, i) => latestArchivedReadiness(loc, planPath)?.recordedAt === i + 1), 'every index was rebuilt');
});

test('K3: a prior note with a forged time never discards a newer refused receipt', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2), r3 = d.readiness('escalate', 3);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const state = d.state([r2]);
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  state.readinessPending.plans[sha(PLAN)].recordedAt = 1e15;
  state.requests[r3.requestId] = r3.request; state.receipts[r3.requestId] = r3.receipt;
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  assert.deepEqual([state.readinessPending.plans[sha(PLAN)].requestId, state.readinessPending.plans[sha(PLAN)].recordedAt], [r3.requestId, 3], 'R3 replaces the note: R2 proves only time 2');
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 3);
});

test('K4: decision status takes no lock and writes no state, even when a sweep slice is due', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state } = untrackedArchive(c, d, 10, 1);
  persistState(d, state);
  const before = fs.readFileSync(d.stateFile, 'utf8');
  const { mkdirSync, opendirSync } = fs;
  let locks = 0, listings = 0;
  fs.mkdirSync = (file, ...rest) => { if (String(file).endsWith('.lock')) locks += 1; return mkdirSync(file, ...rest); };
  fs.opendirSync = (file, ...rest) => { if (String(file).endsWith(`${path.sep}requests`)) listings += 1; return opendirSync(file, ...rest); };
  let warning;
  try { warning = staleWarning(run, undefined, 100000); } finally { fs.mkdirSync = mkdirSync; fs.opendirSync = opendirSync; }
  assert.deepEqual([locks, listings], [0, 0], 'no lock and no archive listing');
  assert.equal(fs.readFileSync(d.stateFile, 'utf8'), before, 'the stored state is unchanged');
  assert.equal(warning.untrackedPlans, 1, 'status still reports from what exists');
  assert.match(warning.message, /the sweep starts on the next decision prepare or record/);
  // A held lock (a concurrent guarded tool call) never makes status fail.
  mkdirSync(`${d.stateFile}.lock`);
  t.after(() => fs.rmSync(`${d.stateFile}.lock`, { recursive: true, force: true }));
  assert.equal(staleWarning(run, undefined, 100001).untrackedPlans, 1);
});

test('K5: the guarded consume path retries no noted index write and leaves the notes unchanged', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = ['docs/plans/k5a.md', 'docs/plans/k5b.md', 'docs/plans/k5c.md'];
  redirectIndex(c, d);
  const state = d.state(plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0)));
  compactDecisions(loc, state);
  assert.equal(Object.keys(state.readinessPending.plans).length, 3);
  fs.unlinkSync(path.join(d.archive, 'readiness'));
  persistState(d, state);
  const pending = JSON.parse(fs.readFileSync(d.stateFile, 'utf8')).readinessPending;
  const policy = { enabled: true, revision: 'consent-1', tools: ['execute'], budgets: { maxDecisions: 1, maxRepairs: 1, maxAcquisitions: 1, maxSeconds: 60 } };
  const action = { tool: 'Bash', input: { command: 'node test.mjs' }, cwd: d.workspace };
  const { openSync } = fs;
  let reads = 0;
  fs.openSync = (file, ...rest) => { if (String(file).startsWith(d.archive)) reads += 1; return openSync(file, ...rest); };
  try {
    for (let i = 0; i < 3; i++) assert.equal(inspectDecisionAction({ workspace: c.ws, home: c.home, policy, sessionId: 'session-x', action, consume: true, now: 1000 + i }).authorized, false);
  } finally { fs.openSync = openSync; }
  assert.equal(reads, 0, 'no index or request record is read');
  assert.deepEqual(JSON.parse(fs.readFileSync(d.stateFile, 'utf8')).readinessPending, pending, 'notes and pass counter are unchanged');
});

test('K6: an exposure entry with a malformed first exposure is dropped; one later than the last is kept, clamped to the last', t => {
  const c = seeded(t);
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString(), later = new Date(Date.now() - 60 * 1000).toISOString();
  writeExposure(c, [
    { id: 'bad/first', layer: 'golden', firstExposedAt: 'yesterday', lastExposedAt: past, count: 2 },
    { id: 'loose/first', layer: 'golden', firstExposedAt: '2026-11-01T00:00:00Z', lastExposedAt: past, count: 2 },
    { id: 'late/first', layer: 'golden', firstExposedAt: later, lastExposedAt: past, count: 2 },
    { id: 'ok/first', layer: 'golden', firstExposedAt: past, lastExposedAt: past, count: 2 },
  ]);
  for (const id of ['bad/first', 'loose/first']) {
    assert.throws(() => validateFeedbackFields({ operation: 'x', decision: 'no-learning', rationale: 'r', recalled: [{ id, verdict: 'helped' }] }, { recordRoot: c.ws, planPath: PLAN, home: c.home }), /never delivered/, id);
    assert.equal(exposureTotals(c.ws, { home: c.home }).has(id), false, id);
  }
  assert.equal(exposureTotals(c.ws, { home: c.home }).get('late/first')?.exposed, 2, 'a first exposure later than the last keeps its count');
  const next = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: 'real/learning' }] });
  assert.deepEqual(next.entries.map(entry => entry.id).sort(), ['late/first', 'ok/first', 'real/learning']);
  assert.ok(next.entries.every(entry => entry.firstExposedAt === undefined || Date.parse(entry.firstExposedAt) <= Date.parse(entry.lastExposedAt)), 'no first exposure is carried forward later than the last');
  assert.equal(next.entries.find(entry => entry.id === 'late/first').firstExposedAt, past, 'clamped to the last exposure');
});

test('K6b: legacy exposure data whose first exposure follows its last (a backward clock correction) stays counted and citable', t => {
  const c = seeded(t);
  // An earlier writer kept the first exposure and wrote a last exposure from a clock set back by an hour.
  const first = new Date(Date.now() - 10 * 60 * 1000).toISOString(), last = new Date(Date.now() - 70 * 60 * 1000).toISOString();
  writeExposure(c, [{ id: c.id, layer: 'golden', version: c.version, firstExposedAt: first, lastExposedAt: last, count: 5 }]);
  assert.equal(exposureTotals(c.ws, { home: c.home }).get(c.id)?.exposed, 5, 'the count is not deleted');
  const gate = validateFeedbackFields({ operation: 'x', decision: 'no-learning', rationale: 'r', recalled: [{ id: c.id, verdict: 'helped' }] }, { recordRoot: c.ws, planPath: PLAN, home: c.home });
  assert.deepEqual(gate.recalled.map(entry => [entry.id, entry.version]), [[c.id, c.version]], 'recalled cites the delivered learning');
  const again = recordExposure({ recordRoot: c.ws, workspace: c.ws, home: c.home, planPath: PLAN, delivered: [{ id: c.id }] });
  assert.equal(again.entries.find(entry => entry.id === c.id).count, 6, 'the next delivery adds to the legacy count');
});

test('K7: only a valid feedback record at the key marks the decision as recorded', t => {
  const c = seeded(t);
  const feedback = { recalled: [{ id: c.id, verdict: 'helped' }] };
  const dir = path.join(projectStoreDir(c.ws, { home: c.home }), 'feedback');
  fs.mkdirSync(dir, { recursive: true });
  const operation = sha('k7'), digest = sha('k7-digest');
  const keyed = path.join(dir, `${recordHash({ operation, plan: PLAN, digest })}.json`);
  for (const bytes of ['not json', JSON.stringify({ version: 2, operation, plan: PLAN, digest }), JSON.stringify({ version: 1, operation: sha('other'), plan: PLAN, digest })]) {
    fs.writeFileSync(keyed, bytes);
    assert.equal(acceptedFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, feedback }), null, bytes.slice(0, 20));
    assert.throws(() => publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, captureDate: '2026-11-10', feedback }), /unsafe or unavailable/);
    assert.equal(fs.readFileSync(keyed, 'utf8'), bytes, 'the file is never replaced');
  }
  fs.unlinkSync(keyed);
  const published = publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, captureDate: '2026-11-10', feedback });
  assert.deepEqual(published, { path: keyed, written: true });
  assert.equal(acceptedFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, feedback }), keyed);
  assert.deepEqual(publishFeedbackRecord({ workspace: c.ws, home: c.home, operation, digest, planPath: PLAN, captureDate: '2026-11-10', feedback }), { path: keyed, written: false });
});

test('K8: a golden learning whose own text starts with [branch-local is credited; the renderer\'s marks are not', () => {
  const golden = { id: 'sql/dup' };
  const pack = line => `# Harness Context Pack\n\n## Learnings (memory)\n${line}`;
  assert.equal(learningRendered(pack('- [sql/dup] [branch-local notes] keep them apart → c\n'), golden), true);
  assert.equal(learningRendered(pack('- [sql/dup] [branch-locality] t → c\n'), golden), true);
  assert.equal(learningRendered(pack('- [sql/dup] [branch-local] t → c\n'), golden), false);
  assert.equal(learningRendered(pack('- [sql/dup] [branch-local, subordinate] t → c\n'), golden), false);
  assert.equal(learningRendered(pack('- [sql/dup] [branch-loc'), golden), false, 'a truncated mark is not credited');
});

// Twelfth review pass (PR #123): the readiness index is derived data, so readable-but-invalid content is rebuilt,
// every stuck state names the file to fix, and a sweep never finishes clean past a record it could not use.

const indexName = planPath => `readiness/${sha(planPath)}.json`;
const indexOf = (d, planPath) => JSON.parse(fs.readFileSync(indexFile(d, planPath), 'utf8')).receipt;

test('L1: an empty, truncated or self-hash-broken index is rebuilt on the next archive, and a restarted sweep reconciles it', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const forged = { schema: 1, workspace: d.workspace, planPath: PLAN, receipt: { id: 'a'.repeat(64), requestId: 'b'.repeat(64), verdict: 'ready', recordedAt: 1e15 } };
  const variants = { empty: '', truncated: '{"id":"', 'bad self-hash': `${stableJson({ ...forged, id: 'c'.repeat(64) })}\n` };
  let at = 1;
  for (const [label, bytes] of Object.entries(variants)) {
    const older = d.readiness('escalate', at++), newer = d.readiness('blocked', at++);
    assert.deepEqual(compactDecisions(loc, d.state([older])), [], label);
    fs.writeFileSync(indexFile(d, PLAN), bytes);
    const state = d.state([newer]);
    assert.deepEqual(compactDecisions(loc, state, { sweep: false }), [], `${label}: no fault, the invalid index is not kept`);
    assert.equal(indexOf(d, PLAN).requestId, newer.requestId, `${label}: rebuilt from the integrity-checked receipt`);
    assert.equal(state.readinessPending?.untracked, 1, `${label}: counted until a sweep reconciles the plan`);
    for (let pass = 0; pass < 3 && state.readinessPending; pass++) compactDecisions(loc, state);
    assert.equal(state.readinessPending, undefined, `${label}: a full sweep clears it`);
    assert.equal(latestArchivedReadiness(loc, PLAN).requestId, newer.requestId, `${label}: the sweep keeps the newest receipt`);
  }
});

test('L1b: a truncated index met by the sweep is rebuilt, and an index read that fails (EMFILE) is still kept', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const { loc, plans, state } = untrackedArchive(c, d, 3, 1);
  fs.mkdirSync(path.dirname(indexFile(d, plans[1])), { recursive: true });
  fs.writeFileSync(indexFile(d, plans[1]), '{"schema":1,"recei');
  // Invalid too, but its read fails: a failed read never reads as invalid content.
  fs.writeFileSync(indexFile(d, plans[2]), '');
  const kept = emfileOn(indexFile(d, plans[2]), () => compactDecisions(loc, state));
  assert.match(kept.find(item => item.plan === sha(plans[2])).message, /cannot be read, so it is kept/);
  assert.equal(indexOf(d, plans[1]).recordedAt, 2, 'the truncated index was rebuilt');
  assert.equal(state.readinessPending.untracked, 1, 'the EMFILE keeps the marker');
  assert.equal(fs.readFileSync(indexFile(d, plans[2]), 'utf8'), '', 'the unreadable index was kept');
  for (let pass = 0; pass < 3 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'once the read succeeds, a clean sweep clears the marker');
  assert.ok(plans.every((planPath, i) => latestArchivedReadiness(loc, planPath)?.recordedAt === i + 1));
});

test('L1c: an index whose leaf is a symlink is never followed or replaced, and status names the file and the remedy', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const outside = path.join(c.dir, 'outside.json');
  fs.renameSync(indexFile(d, PLAN), outside);
  const before = fs.readFileSync(outside, 'utf8');
  fs.symlinkSync(outside, indexFile(d, PLAN));
  const state = d.state([r2]);
  const faults = compactDecisions(loc, state);
  assert.equal(faults.length, 1);
  assert.ok(faults[0].message.includes(indexFile(d, PLAN)), 'the fault names the file');
  assert.match(faults[0].message, /symlink or not a regular file.*remove it/);
  assert.equal(fs.readFileSync(outside, 'utf8'), before, 'the symlink target is untouched');
  assert.ok(fs.lstatSync(indexFile(d, PLAN)).isSymbolicLink(), 'the symlink is not replaced');
  persistState(d, state);
  const warning = staleWarning(run, undefined, 11);
  assert.deepEqual([warning.planCount, warning.files, warning.archive], [1, [indexName(PLAN)], d.archive]);
  assert.match(warning.message, new RegExp(`${indexName(PLAN)} under .* symlinks or not regular files.*remove them and the next decision prepare or record rebuilds them`));
  fs.unlinkSync(indexFile(d, PLAN));
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2);
});

test('L1d: an index write is flushed to disk before it replaces the index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const { fsyncSync } = fs;
  let flushed = 0;
  fs.fsyncSync = (...args) => { flushed += 1; return fsyncSync(...args); };
  try { assert.deepEqual(compactDecisions(loc, d.state([d.readiness('escalate', 1)])), []); } finally { fs.fsyncSync = fsyncSync; }
  assert.ok(flushed >= 1, 'the index write is fsynced');
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 1);
});

test('L2: a sweep that cannot finish names the offending files, and status says what to do', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, items, state } = untrackedArchive(c, d, 20, 1);
  const bad = items.slice(3, 13).map(item => item.requestId);
  for (const id of bad) fs.writeFileSync(path.join(d.archive, 'requests', `${id}.json`), '{');
  compactDecisions(loc, state);
  const last = state.readinessPending.sweep.last;
  assert.equal(last.unreadable, 10);
  assert.equal(last.offenders.length, 8, 'at most 8 files are named');
  assert.ok(last.offenders.every(({ file, reason }) => /^requests\/[a-f0-9]{64}\.json$/.test(file) && bad.includes(file.slice(9, 73)) && reason === 'unreadable-record'), 'hex ids only, each an unreadable record');
  assert.equal(last.offendersTruncated, true);
  persistState(d, state);
  const warning = staleWarning(run, undefined, 11);
  assert.deepEqual([warning.files, warning.archive], [last.offenders.map(item => item.file), d.archive]);
  assert.match(warning.message, /could not use \(first 8\): requests\//);
  assert.ok(warning.message.includes(`files under ${d.archive}`), 'the archive path is named');
  assert.match(warning.message, /request records that cannot be read or prove nothing: make each readable, restore it from a backup, or move it out of the archive/);
  assert.doesNotMatch(warning.message, /symlinks or not regular files/, 'no remedy is given for a reason no listed file has');
  // A forged offender list is never shown.
  state.readinessPending.sweep.last.offenders = ['../../etc/passwd', 'requests/x.json'];
  persistState(d, state);
  assert.equal(staleWarning(run, undefined, 12).files, undefined);
});

test('L2b: an over-cap archive says the sweep cannot complete and what the user can do', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state } = untrackedArchive(c, d, 3, 1);
  state.readinessPending.sweep = { swept: 0, unreadable: 0, failed: 0, total: 65536, last: { unreadable: 0, failed: 0, overCap: true }, lastSweepAt: 1000 };
  persistState(d, state);
  const { message } = staleWarning(run, undefined, 1001);
  assert.match(message, /no sweep can complete and the warning stays until the archive holds at most 65536 request records/);
  assert.ok(message.includes(`out of ${path.join(d.archive, 'requests')}`), 'names the directory to trim');
});

test('L3: the untracked warning says citations for plans not yet reconciled may be stale', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state } = untrackedArchive(c, d, 3, 1);
  persistState(d, state);
  assert.match(staleWarning(run, undefined, 11).message, /citations for plans not yet reconciled may cite an older receipt until the warning clears/);
  assert.doesNotMatch(staleWarning(run, undefined, 11).message, /citations use the archived receipt/);
});

test('L4: a refused hydrated re-archive restarts a sweep already past its record', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const plans = Array.from({ length: 130 }, (_, i) => `docs/plans/l4-${String(i).padStart(3, '0')}.md`);
  const items = plans.map((planPath, i) => readinessFor(d, planPath, 'escalate', i + 1, i === 0 ? 600 * 1024 : 0));
  assert.deepEqual(compactDecisions(loc, d.state(items)), []);
  const names = fs.readdirSync(path.join(d.archive, 'requests')).sort();
  const first = items.find(item => `${item.requestId}.json` === names[0]);
  fs.unlinkSync(indexFile(d, first.request.planPath));
  const state = d.state([]);
  state.readinessPending = { plans: {}, untracked: 1, sweep: { after: names[127], swept: 128, unreadable: 0, failed: 0, total: 130 } };
  hydrateArchivedDecision(loc, state, first.requestId);
  refuseIndexFor(sha(first.request.planPath), () => compactDecisions(loc, state));
  assert.ok(state.readinessPending?.untracked >= 1, 'the marker stays: the sweep had passed the refused plan\'s record');
  assert.equal(fs.existsSync(indexFile(d, first.request.planPath)), false);
  for (let pass = 0; pass < 8 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, first.request.planPath).requestId, first.requestId, 'the restarted sweep rebuilt it');
});

test('L5: a request-record name that is a symlink counts as unreadable and is named', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const { loc, items, state } = untrackedArchive(c, d, 3, 1);
  const record = path.join(d.archive, 'requests', `${items[1].requestId}.json`), moved = path.join(c.dir, 'moved.json');
  fs.renameSync(record, moved);
  fs.symlinkSync(moved, record);
  compactDecisions(loc, state);
  assert.equal(state.readinessPending?.untracked, 1, 'the sweep cannot finish clean past it');
  assert.deepEqual(state.readinessPending.sweep.last, { unreadable: 1, failed: 0, offenders: [{ file: `requests/${items[1].requestId}.json`, reason: 'unreadable-record' }] });
  fs.unlinkSync(record); fs.renameSync(moved, record);
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
});

test('L7: a forged sweep progress never reads as more records than were listed', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, state } = untrackedArchive(c, d, 3, 1);
  state.readinessPending.sweep = { swept: 999999, unreadable: 0, failed: 0, total: 3 };
  assert.deepEqual([readinessIndexHealth(loc, state).sweep.swept, readinessIndexHealth(loc, state).sweep.total], [3, 3]);
  persistState(d, state);
  assert.match(staleWarning(run, undefined, 11).message, /swept 3 of 3 archived request record/);
});

test('L7b: a golden line cut to "- [X] " is credited; a line cut to exactly "- [X]" is not', () => {
  const golden = { id: 'sql/dup' };
  const pack = line => `# Harness Context Pack\n\n## Learnings (memory)\n${line}`;
  assert.equal(learningRendered(pack('- [sql/dup] '), golden), true, 'a golden line cut after the ID and its space is credited');
  assert.equal(learningRendered(pack('- [sql/dup] \n\n…(truncated to 2KB budget)\n'), golden), true, 'also at the end of a line');
  assert.equal(learningRendered(pack('- [sql/dup] ['), golden), false, 'a line cut at " [" could be a branch mark');
  assert.equal(learningRendered(pack('- [sql/dup]'), golden), false, 'a line cut at the ID could be a branch line');
  assert.equal(learningRendered(pack('- [sql/dup] [b'), golden), false, 'a cut branch mark is not credited');
});

test('L1e: an invalid index rebuilt from an older receipt restarts a sweep already past the plan\'s newest record', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const older = readinessFor(d, PLAN, 'escalate', 1, 600 * 1024);
  // Pick receipt times so the newest record does not sort last: the cursor can then sit on it with records after it.
  let newer, newest, names;
  for (let base = 10; ; base += 10) {
    newer = [0, 1, 2].map(i => readinessFor(d, PLAN, 'blocked', base + i));
    names = [older, ...newer].map(item => `${item.requestId}.json`).sort();
    newest = newer[2];
    if (names.indexOf(`${newest.requestId}.json`) < names.length - 1) break;
  }
  assert.deepEqual(compactDecisions(loc, d.state([older, ...newer])), []);
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, newest.requestId);
  fs.writeFileSync(indexFile(d, PLAN), '');
  const state = d.state([]);
  state.readinessPending = { plans: {}, untracked: 1, sweep: { after: `${newest.requestId}.json`, swept: names.indexOf(`${newest.requestId}.json`) + 1, unreadable: 0, failed: 0, total: names.length } };
  hydrateArchivedDecision(loc, state, older.requestId);
  compactDecisions(loc, state);
  for (let pass = 0; pass < 4 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, newest.requestId, 'the restarted sweep replaced the older rebuilt receipt with the newest');
});

test('L1f: an index the sweep itself rebuilds from an older record never lets that sweep finish clean', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const older = readinessFor(d, PLAN, 'escalate', 1, 600 * 1024);
  // Pick receipt times so the newest record does not sort last: the cursor can then sit on it with records after it.
  let newer, newest, names;
  for (let base = 10; ; base += 10) {
    newer = [0, 1, 2].map(i => readinessFor(d, PLAN, 'blocked', base + i));
    names = [older, ...newer].map(item => `${item.requestId}.json`).sort();
    newest = newer[2];
    if (names.indexOf(`${newest.requestId}.json`) < names.length - 1) break;
  }
  assert.deepEqual(compactDecisions(loc, d.state([older, ...newer])), []);
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, newest.requestId);
  fs.writeFileSync(indexFile(d, PLAN), '');
  const state = d.state([]);
  state.readinessPending = { plans: {}, untracked: 1, sweep: { after: `${newest.requestId}.json`, swept: names.indexOf(`${newest.requestId}.json`) + 1, unreadable: 0, failed: 0, total: names.length } };
  compactDecisions(loc, state);
  for (let pass = 0; pass < 4 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, newest.requestId, 'the sweep restarted and reached the newest record again');
});

// Thirteenth pass (follow-up to PR #123): a request record that reads but proves nothing never sticks the index.

test('M1: an indexed request record left empty, truncated or broken is proof of nothing: the newer receipt is indexed and status names the record', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  let at = 1;
  for (const [label, corrupt] of Object.entries({ empty: () => '', truncated: bytes => bytes.subarray(0, 40), 'bad hash': bytes => bytes.toString('utf8').replace('"escalate"', '"ready"') })) {
    const r1 = d.readiness('escalate', at++), r2 = d.readiness('blocked', at++);
    const loc = { home: c.home, workspace: d.workspace, now: 10 };
    assert.deepEqual(compactDecisions(loc, d.state([r1])), [], label);
    assert.equal(indexOf(d, PLAN).requestId, r1.requestId, label);
    const record = path.join(d.archive, 'requests', `${r1.requestId}.json`), bytes = fs.readFileSync(record);
    fs.writeFileSync(record, corrupt(bytes));
    const state = d.state([r2]);
    assert.deepEqual(compactDecisions(loc, state), [], `${label}: no fault, the record proves nothing`);
    assert.equal(indexOf(d, PLAN).requestId, r2.requestId, `${label}: the index names R2 after one pass`);
    assert.equal(Object.keys(state.readinessPending?.plans || {}).length, 0, `${label}: nothing is noted as stale`);
    assert.deepEqual(state.readinessPending.sweep.last, { unreadable: 1, failed: 0, offenders: [{ file: `requests/${r1.requestId}.json`, reason: 'unreadable-record' }] }, `${label}: the sweep names the record`);
    persistState(d, state);
    const warning = staleWarning(run, undefined, 11);
    assert.deepEqual([warning.planCount, warning.files, warning.archive], [0, [`requests/${r1.requestId}.json`], d.archive], label);
    assert.ok(warning.message.includes(`requests/${r1.requestId}.json (request records that cannot be read or prove nothing: make each readable, restore it from a backup, or move it out of the archive`), `${label}: the record and its remedy are named`);
    // Restored: the next sweep reconciles the plan to its newest receipt and the warning clears.
    fs.writeFileSync(record, bytes);
    for (let pass = 0; pass < 3 && state.readinessPending; pass++) compactDecisions(loc, state);
    assert.equal(state.readinessPending, undefined, `${label}: cleared`);
    assert.equal(latestArchivedReadiness(loc, PLAN).requestId, r2.requestId, label);
    fs.rmSync(path.join(d.archive, 'requests'), { recursive: true });
    fs.rmSync(path.join(d.archive, 'readiness'), { recursive: true });
  }
});

test('M1b: a noted receipt whose record reads but proves nothing is dropped and counted, and the sweep names the record', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const state = d.state([r2]);
  refuseIndexFor(sha(PLAN), () => compactDecisions(loc, state));
  assert.equal(state.readinessPending.plans[sha(PLAN)].requestId, r2.requestId);
  const record = path.join(d.archive, 'requests', `${r2.requestId}.json`), bytes = fs.readFileSync(record);
  fs.writeFileSync(record, '');
  compactDecisions(loc, state);
  assert.deepEqual(state.readinessPending.plans, {}, 'the note proves nothing and leaves');
  assert.equal(state.readinessPending.untracked, 1, 'its plan is counted until a sweep reconciles it');
  assert.deepEqual(state.readinessPending.sweep.last.offenders, [{ file: `requests/${r2.requestId}.json`, reason: 'unreadable-record' }]);
  fs.writeFileSync(record, bytes);
  for (let pass = 0; pass < 3 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, r2.requestId, 'the restored record is indexed');
});

test('M2: each file a sweep could not use carries its reason, and status gives only the matching remedy', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, plans, state } = untrackedArchive(c, d, 3, 1);
  fs.mkdirSync(path.join(d.archive, 'readiness'), { recursive: true });
  fs.mkdirSync(indexFile(d, plans[1]));
  compactDecisions(loc, state);
  assert.deepEqual(state.readinessPending.sweep.last, { unreadable: 0, failed: 1, offenders: [{ file: indexName(plans[1]), reason: 'not-regular' }] });
  persistState(d, state);
  const { message } = staleWarning(run, undefined, 11);
  assert.ok(message.includes(`${indexName(plans[1])} (readiness index files that are symlinks or not regular files, never followed or replaced: remove them`), 'the not-regular remedy names the file');
  assert.doesNotMatch(message, /restore it from a backup|could not be read or written/, 'no other remedy is given');
  // A refused write whose index is a regular file gets the refused-write remedy instead.
  fs.rmdirSync(indexFile(d, plans[1]));
  state.readinessPending.sweep.last.offenders = [{ file: indexName(plans[2]), reason: 'refused-write' }];
  persistState(d, state);
  const refused = staleWarning(run, undefined, 12).message;
  assert.match(refused, /could not be read or written: make them and their readiness directory/);
  assert.doesNotMatch(refused, /symlinks or not regular files/);
  // A reason that contradicts its file is not shown.
  state.readinessPending.sweep.last.offenders = [{ file: indexName(plans[2]), reason: 'unreadable-record' }];
  persistState(d, state);
  assert.equal(staleWarning(run, undefined, 13).files, undefined);
});

test('M3: an immutable request record is flushed before it is linked, and a filesystem without fsync still archives', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const { openSync, fsyncSync } = fs;
  const opened = new Map(), flushed = [];
  fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); opened.set(fd, String(file)); return fd; };
  fs.fsyncSync = fd => { flushed.push(opened.get(fd)); return fsyncSync(fd); };
  try { assert.deepEqual(compactDecisions(loc, d.state([d.readiness('escalate', 1)])), []); } finally { fs.openSync = openSync; fs.fsyncSync = fsyncSync; }
  assert.ok(flushed.some(file => path.dirname(file) === path.join(d.archive, 'requests')), 'the request record is fsynced');
  // EINVAL from fsync (a filesystem that cannot flush) publishes unflushed rather than refusing forever.
  fs.fsyncSync = () => { throw Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL' }); };
  try { assert.deepEqual(compactDecisions(loc, d.state([d.readiness('blocked', 2)])), []); } finally { fs.fsyncSync = fsyncSync; }
  assert.equal(latestArchivedReadiness(loc, PLAN).recordedAt, 2, 'the record and the index were both written');
  // Any other flush failure never refuses the request record; it refuses only the index write, which is noted.
  fs.fsyncSync = () => { throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); };
  const state = d.state([d.readiness('ready', 3)]);
  let faults;
  try { faults = compactDecisions(loc, state); } finally { fs.fsyncSync = fsyncSync; }
  assert.equal(faults.length, 1, 'only the index write is refused');
  assert.deepEqual(Object.keys(state.readinessPending.plans), [sha(PLAN)], 'the refused index write is noted and retried');
});

test('M4: "(first N)" appears only when more offending files were found than are named', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state, items } = untrackedArchive(c, d, 3, 1);
  // One record both unreadable and the cause of a refused write: two counts, one file.
  state.readinessPending.sweep = { swept: 0, unreadable: 0, failed: 0, total: 3, last: { unreadable: 1, failed: 1, offenders: [{ file: `requests/${items[0].requestId}.json`, reason: 'unreadable-record' }] } };
  persistState(d, state);
  assert.doesNotMatch(staleWarning(run, undefined, 11).message, /\(first/);
  state.readinessPending.sweep.last.offendersTruncated = true;
  persistState(d, state);
  assert.match(staleWarning(run, undefined, 12).message, /could not use \(first 1\)/);
});

test('M5: a plan path that is not well-formed Unicode is never keyed, so it cannot collide with another plan\'s index', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const lone = 'docs/plans/x\uD800.md', replaced = 'docs/plans/x�.md';
  const forged = readinessFor(d, lone, 'blocked', 2), real = readinessFor(d, replaced, 'escalate', 1, 600 * 1024);
  assert.deepEqual(compactDecisions(loc, d.state([forged, real])), []);
  assert.equal(latestArchivedReadiness(loc, replaced).requestId, real.requestId, 'the real plan keeps its own index');
  assert.equal(latestArchivedReadiness(loc, lone), null);
  // A sweep over both records completes instead of rebuilding the shared file from each other forever.
  const state = d.state([]);
  state.readinessPending = { plans: {}, untracked: 1 };
  for (let pass = 0; pass < 4 && state.readinessPending; pass++) compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined);
  assert.equal(latestArchivedReadiness(loc, replaced).requestId, real.requestId);
});

// Review findings on PR #127: decision operations are never blocked by derived-data or durability problems.

test('N1: a flush that fails with EPERM, EISDIR or EIO never refuses a decision operation', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace };
  const { fsyncSync } = fs;
  let at = 1;
  for (const code of ['EPERM', 'EISDIR', 'EIO']) {
    const item = d.readiness('escalate', at++);
    run.seed([item]);
    fs.fsyncSync = () => { throw Object.assign(new Error(`${code}: fsync`), { code }); };
    try { assert.ok(run.prepare(1000 + at).requestId, `${code}: prepare succeeds`); } finally { fs.fsyncSync = fsyncSync; }
    assert.ok(fs.statSync(path.join(d.archive, 'requests', `${item.requestId}.json`)).size > 0, `${code}: the request record is archived`);
    assert.equal(run.stored().requests[item.requestId], undefined, `${code}: the request retired`);
    if (code === 'EIO') {
      // A flush that failed for another reason refuses only the derived index write, which is noted and retried.
      assert.deepEqual(Object.keys(run.stored().readinessPending.plans), [sha(PLAN)], 'the index write is noted');
      run.prepare(1100);
      assert.equal(run.stored().readinessPending, undefined, 'the retry heals it');
    }
    assert.equal(latestArchivedReadiness(loc, PLAN).requestId, item.requestId, `${code}: the index names the receipt`);
  }
});

test('N2: a request record left empty or truncated by a crash is replaced, and one that cannot be archived now waits', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  let at = 1;
  for (const [label, content] of [['empty', ''], ['truncated', '{"id":"']]) {
    const item = d.readiness('escalate', at++);
    const record = path.join(d.archive, 'requests', `${item.requestId}.json`);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, content);
    const state = d.state([item]);
    const faults = compactDecisions(loc, state);
    assert.equal(state.requests[item.requestId], undefined, `${label}: the request retired`);
    assert.ok(faults.some(fault => fault.requestId === item.requestId && /proved nothing and was replaced/.test(fault.message)), `${label}: the replacement is reported`);
    assert.equal(hydrateArchivedDecision(loc, d.state([]), item.requestId).requestId, item.requestId, `${label}: the record is valid afterwards`);
    assert.equal(latestArchivedReadiness(loc, PLAN).requestId, item.requestId, label);
  }
  // A read that fails now (EMFILE) keeps the request live; the next pass archives it.
  const busy = d.readiness('escalate', at++);
  const busyRecord = path.join(d.archive, 'requests', `${busy.requestId}.json`);
  fs.writeFileSync(busyRecord, '');
  const state = d.state([busy]);
  const { openSync } = fs;
  fs.openSync = (file, ...rest) => { if (String(file) === busyRecord) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }); return openSync(file, ...rest); };
  let faults;
  try { faults = compactDecisions(loc, state); } finally { fs.openSync = openSync; }
  assert.ok(state.requests[busy.requestId], 'the request stays live');
  assert.ok(faults.some(fault => fault.requestId === busy.requestId && /not archived this pass/.test(fault.message)));
  compactDecisions(loc, state);
  assert.equal(state.requests[busy.requestId], undefined, 'a later pass archives it');
  assert.equal(hydrateArchivedDecision(loc, d.state([]), busy.requestId).requestId, busy.requestId);
  // A non-regular entry at the record's name is never replaced: the request stays live and the archive-fault
  // marker names the entry with the remedy for a live request (remove it), not the lost-record one.
  const blocked = d.readiness('escalate', at++);
  fs.mkdirSync(path.join(d.archive, 'requests', `${blocked.requestId}.json`));
  const held = d.state([blocked]);
  compactDecisions(loc, held);
  assert.ok(held.requests[blocked.requestId], 'the request stays live');
  assert.deepEqual(faultsOf(held), { count: 1, files: [{ file: `requests/${blocked.requestId}.json`, reason: 'not-regular' }] });
  assert.equal(held.readinessPending, undefined, 'no sweep is started for it');
});

test('N3: a short read loops until every byte is read, and a file that ends early reads as unreadable, not as content', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-short-read-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'record.json'), text = JSON.stringify({ schema: 1, value: 'x'.repeat(64) });
  fs.writeFileSync(file, text);
  const { readSync } = fs;
  fs.readSync = (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, Math.min(length, 5), position);
  try { assert.equal(readFileNoFollow(file, { root: dir }), text, 'short reads are completed'); } finally { fs.readSync = readSync; }
  let calls = 0;
  fs.readSync = (fd, buffer, offset, length, position) => calls++ ? 0 : readSync(fd, buffer, offset, Math.min(length, 5), position);
  try { assert.equal(readFileNoFollow(file, { root: dir }), null, 'a file that ends early is unreadable'); } finally { fs.readSync = readSync; }
});

test('N4: a full offender list from an earlier version, which never said whether it was cut, reads as cut', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { state } = untrackedArchive(c, d, 3, 1);
  const offenders = Array.from({ length: 8 }, (_, i) => ({ file: `requests/${sha(`legacy-${i}`)}.json`, reason: 'unreadable-record' }));
  state.readinessPending.sweep = { swept: 0, unreadable: 0, failed: 0, total: 3, last: { unreadable: 8, failed: 0, offenders } };
  persistState(d, state);
  assert.match(staleWarning(run, undefined, 11).message, /could not use \(first 8\)/);
  state.readinessPending.sweep.last.offendersTruncated = false;
  persistState(d, state);
  assert.doesNotMatch(staleWarning(run, undefined, 12).message, /\(first/, 'a list that says it is complete is not marked as cut');
  // A sweep that finds exactly as many offenders as it names says so.
  const full = untrackedArchive(c, d, 8, 1);
  for (const item of full.items) fs.writeFileSync(path.join(d.archive, 'requests', `${item.requestId}.json`), '');
  compactDecisions(full.loc, full.state);
  assert.deepEqual([full.state.readinessPending.sweep.last.offenders.length, full.state.readinessPending.sweep.last.offendersTruncated], [8, false]);
});

// Isolated review of PR #127: a record that cannot be archived never throws out of a decision operation,
// and one that stays live is reported with the remedy for its cause.

const archiveWarning = (run, now) => (run.status(undefined, now).warnings || []).find(item => item.fault === 'archive');

test('O1: a request record that cannot be archived is named with its cause, and a full state says so instead of "wait"', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  // A redirected requests/ directory: nothing is written through it, the request stays live, and the marker names it.
  fs.mkdirSync(d.archive, { recursive: true });
  fs.mkdirSync(path.join(c.dir, 'elsewhere'), { recursive: true });
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'requests'), 'dir');
  const item = d.readiness('escalate', 1);
  const state = d.state([item]);
  const faults = compactDecisions(loc, state);
  assert.ok(state.requests[item.requestId], 'the request stays live');
  assert.ok(faults.some(fault => fault.requestId === item.requestId && /redirected/.test(fault.message)));
  assert.deepEqual(faultsOf(state), { count: 1, files: [{ file: `requests/${item.requestId}.json`, reason: 'redirected' }] });
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'elsewhere')), []);
  persistState(d, state);
  const warning = archiveWarning(run, 11);
  assert.deepEqual([warning.count, warning.files, warning.archive], [1, [`requests/${item.requestId}.json`], d.archive]);
  assert.match(warning.message, /replace it with a real directory/);
  // Fixed, the next pass archives it and the marker clears, even though the state is small now.
  fs.unlinkSync(path.join(d.archive, 'requests'));
  const small = d.state([]);
  small.archiveFaults = state.archiveFaults;
  const tiny = readinessFor(d, 'docs/plans/o1.md', 'escalate', 2);
  small.requests[tiny.requestId] = tiny.request; small.receipts[tiny.requestId] = tiny.receipt;
  compactDecisions(loc, small);
  assert.equal(small.requests[tiny.requestId], undefined, 'a marked state retires on the next pass');
  assert.equal(small.archiveFaults, undefined);
  // A filesystem without hard links refuses every publish: the cause is a refused write.
  const linked = d.readiness('escalate', 3);
  const noLinks = d.state([linked]);
  const { linkSync } = fs;
  fs.linkSync = () => { throw Object.assign(new Error('EPERM: link not permitted'), { code: 'EPERM' }); };
  try { compactDecisions(loc, noLinks); } finally { fs.linkSync = linkSync; }
  assert.deepEqual(noLinks.archiveFaults.files, [{ file: `requests/${linked.requestId}.json`, reason: 'refused-write' }]);
  // When deferred records are what fills the state, the capacity error names them and their remedy.
  const items = [0, 1, 2].map(i => readinessFor(d, `docs/plans/full-${i}.md`, 'escalate', 10 + i, 600 * 1024));
  const full = d.state(items);
  const base = Buffer.byteLength(JSON.stringify(full));
  const last = readinessFor(d, 'docs/plans/full-2.md', 'escalate', 12, 600 * 1024 + (2 * 1024 * 1024 - 64 - base));
  items[2] = last;
  persistState(d, d.state(items));
  fs.rmSync(path.join(d.archive, 'requests'), { recursive: true });
  fs.mkdirSync(path.join(c.dir, 'elsewhere2'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere2'), path.join(d.archive, 'requests'), 'dir');
  assert.throws(() => run.prepare(1000), error => /capacity is full while 3 retained record\(s\) could not be archived/.test(error.message)
    && /replace it with a real directory/.test(error.message) && !/allow existing task budgets to expire/.test(error.message));
});

test('O1b: a hydrated request is dropped from live state even when its record cannot be read, and is never noted as the newest receipt', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 1), r2 = d.readiness('blocked', 2);
  assert.deepEqual(compactDecisions(loc, d.state([r1, r2])), []);
  const hydrated = d.state([]);
  hydrateArchivedDecision(loc, hydrated, r1.requestId);
  fs.renameSync(path.join(d.archive, 'readiness'), path.join(c.dir, 'elsewhere'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'readiness'), 'dir');
  const record = path.join(d.archive, 'requests', `${r1.requestId}.json`);
  emfileOn(record, () => compactDecisions(loc, hydrated));
  assert.equal(hydrated.requests[r1.requestId], undefined, 'the archive already holds it, so it leaves live state');
  assert.equal(hydrated.archiveFaults, undefined);
  assert.equal(hydrated.hydratedLive, undefined, 'no hydration bookkeeping is persisted');
  assert.ok(!Object.values(hydrated.readinessPending?.plans || {}).some(entry => entry.requestId === r1.requestId), 'R1 is never noted over R2');
});

test('O2: a retained record already proving consumption stands over a later consumption; any other disagreement waits, reported', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = readinessFor(d, PLAN, 'ready', 1, 600 * 1024);
  const first = d.state([item]);
  first.receipts[item.requestId] = { ...item.receipt, consumedAt: 5 };
  assert.deepEqual(compactDecisions(loc, first), []);
  const record = path.join(d.archive, 'requests', `${item.requestId}.json`), bytes = fs.readFileSync(record);
  // The pass above was never published; a retry consumes the receipt again later.
  const retry = d.state([item]);
  retry.receipts[item.requestId] = { ...item.receipt, consumedAt: 9 };
  compactDecisions(loc, retry);
  assert.equal(retry.requests[item.requestId], undefined, 'the live copy retires');
  assert.equal(retry.archiveFaults, undefined);
  assert.deepEqual(fs.readFileSync(record), bytes, 'the archived evidence is unchanged');
  assert.equal(hydrateArchivedDecision(loc, d.state([]), item.requestId) && JSON.parse(bytes).receipt.consumedAt, 5);
  // Any other difference never throws and never overwrites: the live copy waits and the marker names it.
  const other = d.state([item]);
  other.receipts[item.requestId] = { ...item.receipt, consumedAt: 9 };
  other.observations[item.requestId] = { schema: 1, note: 'observed after archiving' };
  const faults = compactDecisions(loc, other);
  assert.ok(other.requests[item.requestId], 'the live copy stays');
  assert.ok(faults.some(fault => /disagrees with the live copy/.test(fault.message)));
  assert.deepEqual(other.archiveFaults.files, [{ file: `requests/${item.requestId}.json`, reason: 'conflict' }]);
  assert.deepEqual(fs.readFileSync(record), bytes);
});

test('O3: an archive directory that cannot be created refuses the write without throwing out of the pass', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  const state = d.state([item]);
  const { mkdirSync } = fs;
  for (const code of ['EACCES', 'EROFS', 'EDQUOT']) {
    fs.mkdirSync = (target, ...rest) => { if (String(target).startsWith(d.archive)) throw Object.assign(new Error(`${code}: mkdir`), { code }); return mkdirSync(target, ...rest); };
    try { compactDecisions(loc, state); } finally { fs.mkdirSync = mkdirSync; }
    assert.ok(state.requests[item.requestId], `${code}: the request stays live`);
    assert.deepEqual(state.archiveFaults.files, [{ file: `requests/${item.requestId}.json`, reason: 'refused-write' }], code);
  }
  compactDecisions(loc, state);
  assert.equal(state.requests[item.requestId], undefined, 'it archives once the directory can be created');
});

test('O4: a crash-left task record yields to the live copy and is replaced, and a task record that cannot be written keeps the task live, reported', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const key = sha('task-o4'), task = { startedAt: 1, counts: { decisions: 2, repairs: 0, acquisitions: 1 } };
  const taskFile = path.join(d.archive, 'tasks', `${key}.json`);
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  for (const content of ['', '{"schema":1,"workspa']) {
    fs.writeFileSync(taskFile, content);
    const state = d.state([d.readiness('escalate', 1)]);
    state.tasks[key] = task;
    assert.throws(() => decisionTask(loc, d.state([]), key), error => error.reason === 'invalid-task' && error.file === `tasks/${key}.json`, 'without a live copy it fails closed');
    assert.deepEqual(decisionTask(loc, { ...d.state([]), tasks: { [key]: task } }, key), task, 'the live copy stands in for a record that proves nothing');
    compactDecisions(loc, state);
    assert.equal(state.tasks[key], undefined, 'the task retires');
    assert.equal(state.archiveFaults, undefined);
    assert.deepEqual(decisionTask(loc, d.state([]), key), task, 'the verified record replaced it');
  }
  // A symlinked tasks/ directory is never written through: the task stays live and is named.
  fs.rmSync(path.join(d.archive, 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(c.dir, 'elsewhere'));
  fs.symlinkSync(path.join(c.dir, 'elsewhere'), path.join(d.archive, 'tasks'), 'dir');
  const state = d.state([d.readiness('escalate', 2)]);
  state.tasks[key] = task;
  const faults = compactDecisions(loc, state);
  assert.deepEqual(state.tasks[key], task, 'the task stays live');
  assert.ok(faults.some(fault => fault.requestId === null && /task budget/.test(fault.message)));
  assert.deepEqual(state.archiveFaults.files, [{ file: `tasks/${key}.json`, reason: 'redirected' }]);
  assert.deepEqual(fs.readdirSync(path.join(c.dir, 'elsewhere')), []);
});

test('O5: a well-formed record of a newer schema is kept, never replaced, and its request waits', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  const record = path.join(d.archive, 'requests', `${item.requestId}.json`), newer = JSON.stringify({ schema: 2, id: 'f'.repeat(64), shape: 'from a newer version' });
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, newer);
  const state = d.state([item]);
  compactDecisions(loc, state);
  assert.ok(state.requests[item.requestId], 'the request stays live');
  assert.equal(fs.readFileSync(record, 'utf8'), newer, 'the newer record is untouched');
  assert.deepEqual(state.archiveFaults.files, [{ file: `requests/${item.requestId}.json`, reason: 'unknown-schema' }]);
  // A task record of a newer schema is kept the same way.
  const key = sha('task-o5'), taskFile = path.join(d.archive, 'tasks', `${key}.json`);
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, newer);
  const tasks = d.state([d.readiness('escalate', 2)]);
  tasks.tasks[key] = { startedAt: 1, counts: { decisions: 1, repairs: 0, acquisitions: 0 } };
  compactDecisions(loc, tasks);
  assert.ok(tasks.tasks[key], 'the task stays live');
  assert.equal(fs.readFileSync(taskFile, 'utf8'), newer);
  assert.ok(tasks.archiveFaults.files.some(item => item.file === `tasks/${key}.json` && item.reason === 'unknown-schema'));
});

test('O6: a non-regular entry at a live request\'s name says to remove it, never that a record is lost', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  const entry = path.join(d.archive, 'requests', `${item.requestId}.json`);
  fs.mkdirSync(entry, { recursive: true });
  const state = d.state([item]);
  // Even while a sweep is running, the live request's entry is the marker's to report, not the sweep's.
  state.readinessPending = { plans: {}, untracked: 1 };
  compactDecisions(loc, state);
  assert.equal(state.readinessPending, undefined, 'the sweep finishes clean past a live request\'s entry');
  persistState(d, state);
  const warning = archiveWarning(run, 11);
  assert.deepEqual(warning.offenders, [{ file: `requests/${item.requestId}.json`, reason: 'not-regular' }]);
  assert.match(warning.message, /remove that entry/);
  assert.doesNotMatch(warning.message, /backup|lookup/);
  fs.rmdirSync(entry);
  compactDecisions(loc, state);
  assert.equal(state.requests[item.requestId], undefined, 'the next pass archives it');
  assert.equal(state.archiveFaults, undefined);
});

// Isolated review of PR #127 at 38f4e745.

test('P1: a hydrated request that gained live additions since it was archived archives as kept; the additions are dropped', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  assert.deepEqual(compactDecisions(loc, d.state([item])), []);
  const record = path.join(d.archive, 'requests', `${item.requestId}.json`), bytes = fs.readFileSync(record);
  const state = d.state([]);
  hydrateArchivedDecision(loc, state, item.requestId);
  state.observations[item.requestId] = { schema: 1, note: 'a late observation' };
  assert.deepEqual(compactDecisions(loc, state).filter(fault => fault.requestId === item.requestId), []);
  assert.equal(state.requests[item.requestId], undefined);
  assert.equal(state.observations[item.requestId], undefined, 'the live addition is dropped');
  assert.equal(state.archiveFaults, undefined);
  assert.deepEqual(fs.readFileSync(record), bytes);
});

test('P2: a symlink at a record\'s own name is a non-regular entry, never a redirected directory, and is never followed', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  const target = path.join(c.dir, 'target');
  fs.writeFileSync(target, 'kept');
  fs.mkdirSync(path.join(d.archive, 'requests'), { recursive: true });
  fs.symlinkSync(target, path.join(d.archive, 'requests', `${item.requestId}.json`));
  const state = d.state([item]);
  compactDecisions(loc, state);
  assert.deepEqual(faultsOf(state).files, [{ file: `requests/${item.requestId}.json`, reason: 'not-regular' }]);
  assert.equal(fs.readFileSync(target, 'utf8'), 'kept');
});

test('P3: a regular file where the requests directory belongs is named as such, by the archive marker and by the sweep', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  fs.mkdirSync(d.archive, { recursive: true });
  fs.writeFileSync(path.join(d.archive, 'requests'), 'not a directory');
  const item = d.readiness('escalate', 1);
  const state = d.state([item]);
  state.readinessPending = { plans: {}, untracked: 1 };
  const faults = compactDecisions(loc, state);
  assert.deepEqual(faultsOf(state).files, [{ file: `requests/${item.requestId}.json`, reason: 'not-directory' }]);
  assert.ok(faults.some(fault => /request archive cannot be listed/.test(fault.message)), 'the sweep reports the listing failure');
  assert.deepEqual(state.readinessPending.sweep.last.offenders, [{ file: 'requests', reason: 'not-directory' }]);
  persistState(d, state);
  const warnings = run.status(undefined, 11).warnings;
  assert.match(warnings.find(item => item.fault === 'archive').message, /a regular file or another non-directory stands where a directory/);
  assert.match(warnings.find(item => item.fault === 'readiness-index').message, /requests \(the archive's requests path/);
});

test('P4: a readiness index of a newer schema is kept, never rebuilt over, and citations fall back to the noted receipt', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const newer = JSON.stringify({ schema: 2, shape: 'from a newer version' });
  fs.mkdirSync(path.join(d.archive, 'readiness'), { recursive: true });
  fs.writeFileSync(indexFile(d, PLAN), newer);
  const item = d.readiness('escalate', 1);
  const state = d.state([item]);
  const faults = compactDecisions(loc, state);
  assert.equal(state.requests[item.requestId], undefined, 'the request archives');
  assert.equal(fs.readFileSync(indexFile(d, PLAN), 'utf8'), newer, 'the newer index is untouched');
  assert.ok(faults.some(fault => /newer version/.test(fault.message)));
  assert.deepEqual(Object.values(state.readinessPending.plans).map(entry => entry.requestId), [item.requestId], 'the receipt is noted');
  persistState(d, state);
  assert.equal(latestReadinessReceipt({ workspace: c.ws, home: c.home, planPath: PLAN }).requestId, item.requestId);
  compactDecisions(loc, state);
  assert.equal(fs.readFileSync(indexFile(d, PLAN), 'utf8'), newer, 'a retry never overwrites it');
});

test('P5: deferred records are retried by decision passes at most once per interval, never by a guarded tool call', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 1000 };
  const item = readinessFor(d, 'docs/plans/p5.md', 'escalate', 1);
  const state = d.state([item]);
  state.archiveFaults = { count: 1, files: [{ file: `requests/${item.requestId}.json`, reason: 'refused-write' }], at: 990 };
  compactDecisions(loc, state, { sweep: false, retries: false });
  assert.ok(state.requests[item.requestId], 'a guarded tool call retries nothing');
  compactDecisions(loc, state, { archiveRetryInterval: 5000 });
  assert.ok(state.requests[item.requestId], 'within the interval a decision pass retries nothing');
  compactDecisions({ ...loc, now: 6000 }, state, { archiveRetryInterval: 5000 });
  assert.equal(state.requests[item.requestId], undefined, 'past the interval it archives');
  assert.equal(state.archiveFaults, undefined, 'and the marker clears');
});

// Isolated review of PR #127 at a33804a0: a request hydrated from the archive is read-only evidence.

test('Q1: a receipt minted on a hydrated request is never published or indexed; the index keeps the proven receipt', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const r1 = d.readiness('escalate', 5);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  // R2 retires expired, without a receipt.
  const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  const hash = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
  const packet = { schema: 1, type: 'readiness', planPath: PLAN, nonce: 'q1', budgetKey: sha('q1-task'), budgets: { maxSeconds: 1 } }, requestId = hash(packet);
  const value = { schema: 1, requestId, type: 'readiness', verdict: 'ready', authorized: true, recordedAt: 10, consumedAt: null };
  const r2 = { requestId, request: { ...packet, requestId, createdAt: 10 }, receipt: { ...value, id: hash(value) } };
  const expired = d.state([]);
  expired.requests[r2.requestId] = r2.request;
  expired.tasks[sha('q1-task')] = { startedAt: 0, counts: { decisions: 1, repairs: 0, acquisitions: 0 } };
  expired.archiveFaults = { count: 1, files: [], at: 0 };
  compactDecisions({ ...loc, now: 10 ** 9 }, expired);
  const record = path.join(d.archive, 'requests', `${r2.requestId}.json`), bytes = fs.readFileSync(record);
  assert.equal(JSON.parse(bytes).receipt, null);
  // Hydrated again, a receipt is added to the live copy (as record once minted); compaction drops it.
  const state = d.state([]);
  hydrateArchivedDecision(loc, state, r2.requestId);
  state.receipts[r2.requestId] = r2.receipt;
  assert.deepEqual(compactDecisions({ ...loc, now: 10 ** 9 }, state), []);
  assert.equal(state.requests[r2.requestId], undefined);
  assert.equal(state.receipts[r2.requestId], undefined);
  assert.deepEqual(fs.readFileSync(record), bytes, 'the archived evidence is unchanged');
  assert.equal(latestArchivedReadiness(loc, PLAN).requestId, r1.requestId, 'the index still names the proven receipt');
  assert.equal(state.readinessPending, undefined);
});

test('Q2: hydration never makes a guarded tool call compact, and a stored retry time in the future never blocks the retry', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 1000 };
  const r1 = d.readiness('escalate', 1);
  assert.deepEqual(compactDecisions(loc, d.state([r1])), []);
  const item = readinessFor(d, 'docs/plans/q2.md', 'escalate', 2);
  const state = d.state([item]);
  state.archiveFaults = { count: 1, files: [{ file: `requests/${item.requestId}.json`, reason: 'refused-write' }], at: 999 };
  hydrateArchivedDecision(loc, state, r1.requestId);
  compactDecisions(loc, state, { sweep: false, retries: false });
  assert.equal(state.requests[r1.requestId], undefined, 'the hydrated request leaves live state');
  assert.ok(state.requests[item.requestId], 'but the guarded pass retries no deferred record');
  assert.equal(state.archiveFaults.at, 999, 'and leaves the marker as it was');
  compactDecisions(loc, state, { archiveRetryInterval: 5000 });
  assert.ok(state.requests[item.requestId], 'a decision pass within the interval retries nothing');
  state.archiveFaults.at = 10 ** 12;
  compactDecisions(loc, state, { archiveRetryInterval: 5000 });
  assert.equal(state.requests[item.requestId], undefined, 'a marker time in the future is retried at once');
  assert.equal(state.archiveFaults, undefined);
});

test('Q3: a retiring request whose task record proves nothing, with no live task, leaves no archive fault', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const key = sha('q3-task'), taskFile = path.join(d.archive, 'tasks', `${key}.json`);
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, '');
  const item = d.readiness('escalate', 1);
  item.request.budgetKey = key;
  const state = d.state([item]);
  compactDecisions(loc, state);
  assert.equal(state.requests[item.requestId], undefined, 'the terminal request archives');
  assert.equal(state.archiveFaults, undefined, 'nothing is kept live, so nothing is deferred');
  assert.equal(fs.readFileSync(taskFile, 'utf8'), '');
});

test('Q4: a parsed record of any schema other than 1 is kept, never replaced', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  for (const schema of [2.5, '2', 0]) {
    const item = d.readiness('escalate', 100 + String(schema).length + (schema === 0 ? 7 : 0));
    const record = path.join(d.archive, 'requests', `${item.requestId}.json`), text = JSON.stringify({ schema, x: 1 });
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, text);
    const state = d.state([item]);
    compactDecisions(loc, state);
    assert.ok(state.requests[item.requestId], `${JSON.stringify(schema)}: the request waits`);
    assert.equal(fs.readFileSync(record, 'utf8'), text, `${JSON.stringify(schema)}: the record is untouched`);
    assert.deepEqual(faultsOf(state).files, [{ file: `requests/${item.requestId}.json`, reason: 'unknown-schema' }]);
  }
});

// Isolated review of PR #127 at 1c2bde4a.

test('R1: a sweep names a newer-schema or oversized request record with its own reason and remedy', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const run = decisionRun(c, d);
  const { loc, items, state } = untrackedArchive(c, d, 3, 1);
  const newer = path.join(d.archive, 'requests', `${items[1].requestId}.json`), big = path.join(d.archive, 'requests', `${items[2].requestId}.json`);
  fs.writeFileSync(newer, JSON.stringify({ schema: 2, shape: 'newer' }));
  fs.writeFileSync(big, 'x'.repeat(2 * 1024 * 1024 + 1));
  compactDecisions(loc, state);
  assert.deepEqual(state.readinessPending.sweep.last.offenders, [
    { file: `requests/${items[1].requestId}.json`, reason: 'unknown-schema' }, { file: `requests/${items[2].requestId}.json`, reason: 'oversized' }].sort((a, b) => a.file.localeCompare(b.file)));
  persistState(d, state);
  const message = staleWarning(run, undefined, 11).message;
  assert.match(message, /written by a newer version of AE, kept and not used/);
  assert.match(message, /larger than 2 MiB, never read or replaced/);
  assert.doesNotMatch(message, /restore it from a backup/);
  assert.equal(fs.statSync(big).size, 2 * 1024 * 1024 + 1, 'the oversized record is untouched');
});

test('R2: a regular file over 2 MiB at a due request\'s record name is kept, never replaced unread', t => {
  const c = seeded(t);
  const d = decisionHarness(c);
  const loc = { home: c.home, workspace: d.workspace, now: 10 };
  const item = d.readiness('escalate', 1);
  const record = path.join(d.archive, 'requests', `${item.requestId}.json`);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, 'y'.repeat(2 * 1024 * 1024 + 1));
  const state = d.state([item]);
  compactDecisions(loc, state);
  assert.ok(state.requests[item.requestId], 'the request waits');
  assert.deepEqual(faultsOf(state).files, [{ file: `requests/${item.requestId}.json`, reason: 'oversized' }]);
  assert.equal(fs.statSync(record).size, 2 * 1024 * 1024 + 1);
});
