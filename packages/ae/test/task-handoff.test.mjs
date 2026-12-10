import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeScopes, writeVersionedPlan, initGit } from './helpers/index.mjs';
import { writeSession, readSession } from '../lib/session.mjs';
import { runGet } from '../lib/get-cmd.mjs';
import { buildTaskHandoff, validateContextSnapshot } from '../lib/task-handoff.mjs';
import { policyDigest } from '../lib/trust.mjs';
import { captureWorkingSources } from '../lib/repo-map/working-sources.mjs';
import { readOrientSlice } from '../lib/orient-read.mjs';
import { inspectSourceFile, MAX_FILE_BYTES } from '../lib/repo-map/scan.mjs';
import { DEFAULT_MAX_BYTES } from '../lib/fs-safe.mjs';

test('fresh explicit task evidence permits large text edits without expanding extraction', t => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  const file = path.join(workspace, 'large.mjs');
  const content = `export const item = 1;\n${' '.repeat(MAX_FILE_BYTES)}`;
  fs.writeFileSync(file, content);
  initGit(workspace);
  const refresh = () => readOrientSlice({ workspace, copilotHome, flags: { contextVersion: 2 }, query: 'Update the large task file', files: ['large.mjs'] });
  const validate = () => validateContextSnapshot({ workspace, snapshot: readSession(workspace).contextSnapshot, targets: ['large.mjs'] });
  const first = refresh();
  assert.equal(inspectSourceFile(workspace, 'large.mjs').state, 'oversized');
  assert.equal(first.evidence[0].sha256, runGet({ workspace, copilotHome, flags: { path: 'large.mjs' } }).sha256);
  assert.equal(validate().pass, true);
  assert.equal(buildTaskHandoff({ workspace }).evidence[0].state, 'current');
  fs.writeFileSync(file, content.replace('item = 1', 'item = 2'));
  assert.equal(validate().pass, false);
  assert.equal(buildTaskHandoff({ workspace }).evidence[0].state, 'changed');
  assert.notEqual(refresh().evidence[0].sha256, first.evidence[0].sha256);
  assert.equal(validate().pass, true);
});

test('explicit task evidence retains the file read size limit', t => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  const file = path.join(workspace, 'oversized.mjs');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, DEFAULT_MAX_BYTES + 1);
  initGit(workspace);
  const result = readOrientSlice({ workspace, copilotHome, flags: { contextVersion: 2 }, query: 'Update the oversized task file', files: ['oversized.mjs'] });
  assert.equal(result.evidence[0].state, 'oversized');
  assert.equal(result.evidence[0].sha256, null);
  assert.equal(validateContextSnapshot({ workspace, snapshot: readSession(workspace).contextSnapshot, targets: ['oversized.mjs'] }).pass, false);
  assert.throws(() => runGet({ workspace, copilotHome, flags: { path: 'oversized.mjs' } }), /file not found/);
});

test('large ignored task files remain excluded from fresh evidence', t => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, '.gitignore'), 'ignored.mjs\n');
  initGit(workspace);
  fs.writeFileSync(path.join(workspace, 'ignored.mjs'), ' '.repeat(MAX_FILE_BYTES + 1));
  const result = readOrientSlice({ workspace, copilotHome, flags: { contextVersion: 2 }, query: 'Inspect the ignored file', files: ['ignored.mjs'] });
  assert.equal(result.evidence[0].state, 'excluded');
  assert.equal(result.evidence[0].sha256, null);
  assert.equal(validateContextSnapshot({ workspace, snapshot: readSession(workspace).contextSnapshot, targets: ['ignored.mjs'] }).pass, false);
});

test('equivalent relative and absolute edit targets share current evidence', t => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 1;');
  initGit(workspace);
  readOrientSlice({ workspace, copilotHome, flags: { contextVersion: 2 }, query: 'Update the item', files: ['./a.mjs'] });
  const snapshot = readSession(workspace).contextSnapshot;
  const targets = ['a.mjs', './a.mjs', 'sub/../a.mjs', path.join(workspace, 'a.mjs')];
  for (const target of targets) assert.equal(validateContextSnapshot({ workspace, snapshot, targets: [target] }).pass, true, target);
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['../a.mjs'] }).pass, false);
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 2;');
  for (const target of targets) assert.equal(validateContextSnapshot({ workspace, snapshot, targets: [target] }).pass, false, target);
});

test('handoff reloads the plan and marks changed evidence for refresh', (t) => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  const plan = writeVersionedPlan(workspace, { intent: 'Preserve accepted records' });
  fs.appendFileSync(path.join(workspace, plan), '\n## Constraints\n- Never delete rows.\n\n## Research Notes\n- Open question: Which consumer owns retry?\n');
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 1;');
  initGit(workspace);
  const sha256 = runGet({ workspace, copilotHome, flags: { path: 'a.mjs' } }).sha256;
  writeSession(workspace, { activePlan: plan, files: ['a.mjs'], contextSnapshot: { version: 2, evidence: [{ location: 'a.mjs', state: 'readable', sha256 }] } });
  const first = buildTaskHandoff({ workspace, task: 'Continue the accepted task' });
  assert.equal(first.contract.intent, 'Preserve accepted records');
  assert.deepEqual(first.contract.constraints, ['Never delete rows.']);
  assert.match(first.notes, /Which consumer owns retry/);
  assert.equal(first.evidence[0].state, 'current');
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 2;');
  const changed = buildTaskHandoff({ workspace, task: 'Continue the accepted task' });
  assert.equal(changed.evidence[0].state, 'changed');
  assert.equal(changed.requiresRead, true);
  fs.writeFileSync(path.join(workspace, plan), fs.readFileSync(path.join(workspace, plan), 'utf8').replace('Never delete rows.', 'Never delete rows or columns.'));
  const resumed = buildTaskHandoff({ workspace, task: 'Continue the accepted task' });
  assert.deepEqual(resumed.contract.constraints, ['Never delete rows or columns.']);
  assert.notEqual(resumed.contractDigest, first.contractDigest);
});

test('a version two edit requires evidence for each target and rejects changed bytes', (t) => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 1;');
  const sha256 = runGet({ workspace, copilotHome, flags: { path: 'a.mjs' } }).sha256;
  const snapshot = { version: 2, state: 'validated', policyDigest: policyDigest(workspace), evidence: [{ location: 'a.mjs', state: 'readable', sha256 }] };
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, true);
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['other.mjs'] }).pass, false);
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const item = 2;');
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, false);
});

test('a large task produces an explicit bounded handoff barrier', (t) => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  const result = buildTaskHandoff({ workspace, task: 'Long task instruction. '.repeat(1000) });
  assert.equal(result.requiresRead, true);
  assert.equal(result.taskInput, null);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8000);
});

test('a changed dependency invalidates a target whose own bytes are unchanged', (t) => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  for (const file of ['a.mjs', 'b.mjs']) fs.writeFileSync(path.join(workspace, file), 'export const item = 1;');
  const evidence = ['a.mjs', 'b.mjs'].map(location => ({ location, state: 'readable', sha256: runGet({ workspace, copilotHome, flags: { path: location } }).sha256 }));
  const snapshot = { version: 2, state: 'validated', policyDigest: policyDigest(workspace), evidence };
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, true);
  fs.writeFileSync(path.join(workspace, 'b.mjs'), 'export const item = 2;');
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, false);
  writeSession(workspace, { contextSnapshot: snapshot });
  assert.equal(buildTaskHandoff({ workspace, task: 'Continue' }).requiresRead, true);
});

test('the source generation catches a dependency omitted from the bounded evidence list', (t) => {
  const { workspace, copilotHome } = makeScopes();
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(copilotHome, { recursive: true, force: true }));
  for (const file of ['a.mjs', 'b.mjs']) fs.writeFileSync(path.join(workspace, file), 'export const item = 1;');
  initGit(workspace);
  const snapshot = { version: 2, state: 'validated', policyDigest: policyDigest(workspace), sourceState: captureWorkingSources(workspace).state,
    evidence: [{ location: 'a.mjs', state: 'readable', sha256: runGet({ workspace, copilotHome, flags: { path: 'a.mjs' } }).sha256 }],
  };
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, true);
  fs.writeFileSync(path.join(workspace, 'b.mjs'), 'export const item = 2;');
  assert.equal(validateContextSnapshot({ workspace, snapshot, targets: ['a.mjs'] }).pass, false);
  writeSession(workspace, { contextSnapshot: snapshot });
  assert.equal(buildTaskHandoff({ workspace, task: 'Continue' }).requiresRead, true);
});
