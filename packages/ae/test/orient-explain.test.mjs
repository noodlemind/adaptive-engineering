import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { applyOps } from '../lib/knowledge/apply.mjs';
import { parseLearningFrontmatter, serializeLearning } from '../lib/knowledge/store.mjs';
import { checkoutRuntimeDir } from '../lib/project-layout.mjs';
import { eventPath } from '../lib/events.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');
const tempDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const TRIGGER = 'widget queue backlog spike';
const QUERY = 'widget queue backlog spike';

const ACTIVE_ID = 'widgeta/active-one';
const PROVISIONAL_ID = 'widgetb/provisional-one';
const RETIRED_ID = 'widgetc/retired-one';
const STALE_ID = 'widgetd/stale-one';

function writeFile(ws, rel, body) {
  const full = path.join(ws, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, 'utf8');
}

/** Writes a real fix-episode file at `rel` inside `ws` and returns the
 * op-JSON episode object (path + real sha256) so `verifyAdmittedEpisodeKinds`
 * admits it — a fabricated hardcoded sha256 is rejected with E_SCHEMA. */
function writeRealFixEpisode(ws, rel, body) {
  const full = path.join(ws, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, 'utf8');
  return { path: rel, sha256: crypto.createHash('sha256').update(body).digest('hex') };
}

function learningFile(harnessHome, ws, id) {
    const knowledgeRoot = path.join(harnessHome, 'knowledge');
  const repoDirs = fs.readdirSync(knowledgeRoot);
  const [domain, slug] = id.split('/');
  for (const repoDir of repoDirs) {
    const candidate = path.join(knowledgeRoot, repoDir, 'learnings', domain, `${slug}.md`);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`learning file not found for ${id}`);
}

function setStatus(harnessHome, ws, id, status) {
  const file = learningFile(harnessHome, ws, id);
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, raw.replace(/status: provisional/, `status: ${status}`), 'utf8');
}

function seededContext({ sourceBound = false } = {}) {
  const ws = tempDir('oe-ws-');
  const home = tempDir('oe-home-');
  const harnessHome = tempDir('oe-hh-');

    writeFile(ws, 'src/widgetd.mjs', 'export function drainQueue() {}\n');
  const staleAnchorEpisodeBody =
    '---\ntitle: "widget queue backlog spike"\ndate: 2026-07-20\n---\n\n## Problem\n\nFixed by draining; see src/widgetd.mjs.\n';
  writeFile(ws, 'docs/solutions/widgetd/queue-backlog.md', staleAnchorEpisodeBody);
  const staleAnchorEpisodeSha256 = crypto.createHash('sha256').update(staleAnchorEpisodeBody).digest('hex');

  const opsPath = path.join(ws, 'ops.json');
  fs.writeFileSync(
    opsPath,
    JSON.stringify({
      schema: 1,
      ops: [
        {
          op: 'ADD', domain: 'widgeta', slug: 'active-one', trigger: TRIGGER,
          body: 'Active claim: drain the queue before it backs up.',
          episodes: [{
            ...writeRealFixEpisode(ws, 'docs/solutions/a/x.md', 'Active-one episode: drained the queue before it backed up.\n'),
            kind: 'fix', plan: 'docs/plans/p1.md',
          }],
        },
        {
          op: 'ADD', domain: 'widgetb', slug: 'provisional-one', trigger: TRIGGER,
          body: 'Provisional claim: drain the queue before it backs up.',
          episodes: [{
            ...writeRealFixEpisode(ws, 'docs/solutions/b/x.md', 'Provisional-one episode: drained the queue before it backed up.\n'),
            kind: 'fix', plan: 'docs/plans/p1.md',
          }],
        },
        {
          op: 'ADD', domain: 'widgetc', slug: 'retired-one', trigger: TRIGGER,
          body: 'Retired claim: drain the queue before it backs up.',
          episodes: [{
            ...writeRealFixEpisode(ws, 'docs/solutions/c/x.md', 'Retired-one episode: drained the queue before it backed up.\n'),
            kind: 'fix', plan: 'docs/plans/p1.md',
          }],
        },
        {
          op: 'ADD', domain: 'widgetd', slug: 'stale-one', trigger: TRIGGER,
          body: 'Stale-anchored claim: drain the queue before it backs up.',
          episodes: [{ path: 'docs/solutions/widgetd/queue-backlog.md', sha256: staleAnchorEpisodeSha256, kind: 'fix', plan: 'docs/plans/p1.md' }],
        },
      ],
    })
  );
  const applied = applyOps({ workspace: ws, opsPath, home: harnessHome });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.rejected));

  setStatus(harnessHome, ws, ACTIVE_ID, 'active');
  setStatus(harnessHome, ws, RETIRED_ID, 'retired');

  if (!sourceBound) {
    const file = learningFile(harnessHome, ws, STALE_ID);
    const { fm, body } = parseLearningFrontmatter(fs.readFileSync(file, 'utf8'));
    delete fm.applicability_version;
    delete fm.source_bindings;
    fs.writeFileSync(file, serializeLearning(fm, body), 'utf8');
  }

  // Break the anchor, then index — the store's real path to a stale exclusion.
  fs.rmSync(path.join(ws, 'src/widgetd.mjs'), { force: true });
  const idx = run({ ws, home, harnessHome }, ['index']);
  assert.equal(idx.status, 0, idx.stderr || idx.stdout);
  assert.equal(JSON.parse(idx.stdout).staleLearnings, 1);

  return { ws, home, harnessHome };
}

function run({ ws, home, harnessHome }, args) {
  return spawnSync(process.execPath, [binPath, ...args, '--workspace', ws, '--copilot-home', home, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, HARNESS_HOME: harnessHome },
  });
}

function runPlain({ ws, home, harnessHome }, args) {
  return spawnSync(process.execPath, [binPath, ...args, '--workspace', ws, '--copilot-home', home], {
    encoding: 'utf8',
    env: { ...process.env, HARNESS_HOME: harnessHome },
  });
}

test('orient --explain --json decomposes every learning with matching scores', () => {
  const c = seededContext();
  const res = run(c, ['orient', '--query', QUERY, '--explain']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);

  assert.ok(out.explain, 'explain present when --explain is set');
  assert.ok(Array.isArray(out.explain.queryTokens) && out.explain.queryTokens.length > 0);
  const byId = Object.fromEntries(out.explain.candidates.map((c) => [c.id, c]));
  assert.equal(Object.keys(byId).length, 4, JSON.stringify(out.explain.candidates));

  const surfacedById = Object.fromEntries(out.learnings.map((l) => [l.id, l]));

  // Active: surfaced, no damping.
  assert.equal(byId[ACTIVE_ID].excluded, null);
  assert.equal(byId[ACTIVE_ID].damping, 1);
  assert.ok(byId[ACTIVE_ID].hits > 0);
  assert.equal(byId[ACTIVE_ID].score, surfacedById[ACTIVE_ID].score, 'explain score exactly matches surfaced score');

  // Provisional: surfaced, damped by 0.5.
  assert.equal(byId[PROVISIONAL_ID].excluded, null);
  assert.equal(byId[PROVISIONAL_ID].damping, 0.5);
  assert.equal(byId[PROVISIONAL_ID].score, surfacedById[PROVISIONAL_ID].score);

  // Retired: excluded, never surfaced, no decomposition.
  assert.equal(byId[RETIRED_ID].excluded, 'retired');
  assert.equal(byId[RETIRED_ID].score, null);
  assert.equal(surfacedById[RETIRED_ID], undefined);

  assert.equal(byId[STALE_ID].excluded, 'stale-anchor');
  assert.equal(byId[STALE_ID].score, null);
  assert.equal(surfacedById[STALE_ID], undefined);
});

test('orient --explain renders muted per-candidate decomposition lines', () => {
  const c = seededContext();
  const res = runPlain(c, ['orient', '--query', QUERY, '--explain']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, new RegExp(`${ACTIVE_ID.replace('/', '\\/')} hits \\d+/\\d+ × damping 1 = `));
  assert.match(res.stdout, new RegExp(`${PROVISIONAL_ID.replace('/', '\\/')} hits \\d+/\\d+ × damping 0\\.5 = `));
  assert.match(res.stdout, new RegExp(`${RETIRED_ID.replace('/', '\\/')} excluded: retired`));
  assert.match(res.stdout, new RegExp(`${STALE_ID.replace('/', '\\/')} excluded: stale-anchor`));
});

test('orient explains a new bound learning with a missing source as visible applicability review', () => {
  const c = seededContext({ sourceBound: true });
  const res = run(c, ['orient', '--query', QUERY, '--explain']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  const candidate = out.explain.candidates.find(row => row.id === STALE_ID);
  const surfaced = out.learnings.find(row => row.id === STALE_ID);
  assert.equal(candidate.excluded, null, 'the cached legacy exclusion does not hide a source-bound learning');
  assert.equal(candidate.applicability.state, 'needs-review');
  assert.equal(candidate.applicability.bindings[0].reason, 'source-missing');
  assert.equal(surfaced.applicability.state, 'needs-review');
  assert.equal(surfaced.status, 'provisional', 'applicability does not alter historical claim status');
  const pack = fs.readFileSync(path.join(checkoutRuntimeDir(c.ws, { home: c.harnessHome }), 'context-pack.md'), 'utf8');
  assert.match(pack, /\[widgetd\/stale-one\].*\[applicability: needs-review; source bindings only\]/);
});

test('orient without --explain has no explain data and prints no decomposition lines', () => {
  const c = seededContext();
  const jsonRes = run(c, ['orient', '--query', QUERY]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr || jsonRes.stdout);
  const out = JSON.parse(jsonRes.stdout);
  assert.equal(out.explain, null);

  const plainRes = runPlain(c, ['orient', '--query', QUERY]);
  assert.equal(plainRes.status, 0, plainRes.stderr || plainRes.stdout);
  assert.doesNotMatch(plainRes.stdout, /excluded:/);
  assert.doesNotMatch(plainRes.stdout, /× damping/);
});

test('orient records learningsBytes on the event, and report tallies an injected-token ledger', () => {
  const c = seededContext();
  const first = run(c, ['orient', '--query', QUERY]);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const second = run(c, ['orient', '--query', QUERY]);
  assert.equal(second.status, 0, second.stderr || second.stdout);

  const events = fs
    .readFileSync(eventPath(c.ws, { home: c.harnessHome }), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const orientEvents = events.filter((e) => e.type === 'orient');
  assert.equal(orientEvents.length, 2);
  for (const e of orientEvents) assert.ok(e.learningsBytes > 0, JSON.stringify(e));

  const reportRes = run(c, ['report']);
  assert.equal(reportRes.status, 0, reportRes.stderr || reportRes.stdout);
  const report = JSON.parse(reportRes.stdout);
  assert.ok(report.slos.knowledgeTokens.injectedTokens > 0, JSON.stringify(report.slos.knowledgeTokens));
  assert.equal(report.slos.knowledgeTokens.orientsWithLearnings, 2);

  const plainReport = runPlain(c, ['report']);
  assert.match(plainReport.stdout, /tok injected across 2 orients · 0 consolidations/);
});

function singleLearningContext() {
  const ws = tempDir('oeb-ws-');
  const home = tempDir('oeb-home-');
  const harnessHome = tempDir('oeb-hh-');
  const opsPath = path.join(ws, 'ops.json');
  fs.writeFileSync(
    opsPath,
    JSON.stringify({
      schema: 1,
      ops: [
        {
          op: 'ADD', domain: 'repro', slug: 'big-plan', trigger: TRIGGER,
          body: 'Drain the queue before it backs up, and do not stop until the backlog is fully cleared out.',
          episodes: [{
            ...writeRealFixEpisode(ws, 'docs/solutions/a/x.md', 'Big-plan episode: drained the queue before it backed up.\n'),
            kind: 'fix', plan: 'docs/plans/p1.md',
          }],
        },
      ],
    })
  );
  const applied = applyOps({ workspace: ws, opsPath, home: harnessHome });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.rejected));
  return { ws, home, harnessHome };
}

function writePaddedActivePlan(ws, n) {
  writeFile(ws, '.ae-project/checks.yaml', 'version: 1\nchecks:\n  behavior:\n    command: [node, -e, process.exit(0)]\n');
  const plansDir = path.join(ws, 'docs', 'plans');
  fs.mkdirSync(plansDir, { recursive: true });
  const planPath = path.join(plansDir, '2026-05-22-fix-example-plan.md');
  fs.writeFileSync(
    planPath,
    `---\ntitle: "Fix example"\nstatus: in-progress\nplan_lock: true\nphase: 1\nverification:\n  required: [behavior]\n  criteria: {AC1: [behavior]}\n---\n\n# Fix example\n\n## Overview\n\nDo the work.\n\n## Memory Cards\n\n${'x'.repeat(n)}\n\n## Intent Contract\n\n- **Goal:** Fix example\n- **Expected outputs:** code change\n- **Success criteria:** tests pass\n\n## Acceptance Criteria\n\n- [ ] **AC1** Example is fixed.\n\n## Verification Plan\n\nRun the relevant test command.\n\n## Impacted Files\n\n- src/example.ts\n\n## Activity\n\n- Plan created.\n`,
    'utf8'
  );
  return planPath;
}

function lastOrientEvent(c) {
  const events = fs
    .readFileSync(eventPath(c.ws, { home: c.harnessHome }), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return events.filter((e) => e.type === 'orient').at(-1);
}

function locateLearningsSectionBytes(pack) {
  const start = pack.indexOf('## Learnings (memory)');
  if (start === -1) return 0;
  const boundaries = [pack.indexOf('\n## ', start), pack.indexOf('…(truncated', start)].filter((i) => i !== -1);
  const end = boundaries.length ? Math.min(...boundaries) : pack.length;
  return Buffer.byteLength(pack.slice(start, end), 'utf8');
}

test('learningsBytes equals the actual section bytes persisted in context-pack.md (untruncated pack)', () => {
  const c = singleLearningContext();
  const res = run(c, ['orient', '--query', QUERY]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  assert.equal(out.learnings.length, 1);

  const pack = fs.readFileSync(path.join(checkoutRuntimeDir(c.ws, { home: c.harnessHome }), 'context-pack.md'), 'utf8');
  assert.match(pack, /## Learnings \(memory\)/);
  assert.doesNotMatch(pack, /truncated to 2KB budget/);

  const expected = locateLearningsSectionBytes(pack);
  assert.ok(expected > 0);
  assert.equal(out.learningsBytes, expected);
});

test('large optional plan memory is omitted while learning bytes match the actual delivered section', () => {
    const c = singleLearningContext();
  writePaddedActivePlan(c.ws, 2500);

  const res = run(c, ['orient', '--query', QUERY]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  assert.equal(out.learnings.length, 1, 'learnings are still ranked/surfaced in the JSON result');

  const pack = fs.readFileSync(path.join(checkoutRuntimeDir(c.ws, { home: c.harnessHome }), 'context-pack.md'), 'utf8');
  assert.match(pack, /## Learnings \(memory\)/, 'omitting optional plan memory leaves room for the relevant learning');
  assert.match(pack, /truncated to 2KB budget/);
  const expected = locateLearningsSectionBytes(pack);
  assert.ok(expected > 0);
  assert.equal(out.learningsBytes, expected);
  assert.match(pack, /coverage:/);
  const event = lastOrientEvent(c);
  assert.equal(event.learningsBytes, expected, JSON.stringify(event));
});

test('context shortening preserves whole learning rows and accounts for delivered bytes', () => {
  // Control: this exact fixture's full, untruncated section size.
  const control = singleLearningContext();
  const controlRes = run(control, ['orient', '--query', QUERY]);
  assert.equal(controlRes.status, 0, controlRes.stderr || controlRes.stdout);
  const fullBytes = JSON.parse(controlRes.stdout).learningsBytes;
  assert.ok(fullBytes > 0);

    const c = singleLearningContext();
  writePaddedActivePlan(c.ws, 1200);
  const res = run(c, ['orient', '--query', QUERY]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);

  const pack = fs.readFileSync(path.join(checkoutRuntimeDir(c.ws, { home: c.harnessHome }), 'context-pack.md'), 'utf8');
  assert.match(pack, /## Learnings \(memory\)/, 'the section header itself must survive for this to be a partial-cut case');
  assert.match(pack, /## Gate \(preview\)/);
  assert.match(pack, /coverage:/);
  assert.match(pack, /truncated to 2KB budget/);

  const expected = locateLearningsSectionBytes(pack);
  assert.ok(expected > 0, 'sanity: some bytes of the section did survive');
  assert.equal(out.learningsBytes, expected);
  assert.equal(out.learningsBytes, fullBytes, 'the learning survives as a complete section after optional memory is removed');
  assert.ok(Buffer.byteLength(pack) <= 2048);
});
