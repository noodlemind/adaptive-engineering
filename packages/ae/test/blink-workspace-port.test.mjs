import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { createBlinkClient, BlinkClientError, resolveBlinkBin } from '../lib/blink-client.mjs';
import { createWorkspacePort } from '../lib/workspace-port.mjs';
import {
  blinkNotebookForStore,
  compareLearningsParity,
  createKnowledgeBlinkClient,
  formatUntrustedBlinkMemories,
  knowledgeStoreMode,
  putPlanToBlink,
  syncStoreToBlink,
  verifyPlanDigest,
  writeLearningToBlink,
} from '../lib/knowledge/blink-store.mjs';
import { LEARNINGS_DATA_PREAMBLE } from '../lib/context-pack.mjs';
import { applyOps } from '../lib/knowledge/apply.mjs';
import { setLearningStatus } from '../lib/knowledge/lifecycle.mjs';
import { explainLearnings, rankLearnings } from '../lib/knowledge/retrieve.mjs';
import { ensureStore, parseLearningFrontmatter, readSavedLearningFiles, storeDir } from '../lib/knowledge/store.mjs';
import { ensureBucket } from '../lib/knowledge/layer.mjs';
import { deriveGitContext } from '../lib/git-context.mjs';
import { git, storeScopes, tempDir, writeOps } from './helpers/index.mjs';

function findBlinkBinary() {
  const resolved = resolveBlinkBin();
  if (path.isAbsolute(resolved) && fs.existsSync(resolved)) return resolved;
  const fallback = path.resolve(import.meta.dirname, '../../../../blink/target/release/blink');
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

function makeEpisode(ws, rel, body) {
  const full = path.join(ws, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const text = body || `Fix notes for ${rel}.\n`;
  fs.writeFileSync(full, text, 'utf8');
  return {
    path: rel,
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    kind: 'fix',
    plan: 'docs/plans/auth.md',
  };
}

function restoreEnv(saved) {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test('blink-client WorkspacePort full CRUD, CAS, trails, links, sealed supersede, and batch', (t) => {
  const blinkBin = findBlinkBinary();
  if (!blinkBin) return t.skip('compiled blink binary not found');

  const blinkHome = tempDir('ae-blink-home-');
  const client = createBlinkClient({ blinkBin, blinkHome, notebook: 'project/ae-contract' });

  const ping = client.ping();
  assert.equal(ping.ok, true);
  assert.equal(client.ensureNotebook('project/ae-contract').ok, true);

  // Verbatim CRLF bytes + createOnly
  const v1 = [
    '---',
    'id: learn/auth-jwt',
    'title: "JWT Rotation"',
    'kind: learning',
    'status: provisional',
    '# preserve human comment',
    'episodes:',
    '  - path: docs/solutions/jwt.md',
    '    kind: fix',
    '---',
    '',
    'Always validate exp and iss claims. See [[Auth Plan]].\r\n',
  ].join('\r\n');

  const put1 = client.putPage({ path: 'learnings/auth/jwt.md', content: v1, createOnly: true });
  assert.equal(put1.rel_path, 'learnings/auth/jwt.md');
  assert.equal(put1.stable_id, 'learn/auth-jwt');
  const rev1 = put1.rev;

  assert.throws(
    () => client.putPage({ path: 'learnings/auth/jwt.md', content: v1, createOnly: true }),
    (err) => err instanceof BlinkClientError && err.code === 'E_CONFLICT' && err.exitCode === 4
  );

  // Read verbatim bytes back
  const got1 = client.getPage({ target: 'learn/auth-jwt' });
  assert.equal(got1.body, v1);
  assert.equal(got1.rev, rev1);
  assert.equal(client.getPage({ target: 'missing/id', allowMissing: true }), null);

  // Amend property preserving comment & episodes
  const amend = client.amendPage({
    target: 'learn/auth-jwt',
    expectRev: rev1,
    propOps: [
      { op: 'set', key: 'status', value: 'active' },
      { op: 'add', key: 'tags', values: ['security', 'auth'] },
    ],
  });
  assert.notEqual(amend.rev, rev1);
  const afterAmend = client.getPage({ target: 'learn/auth-jwt' });
  assert.match(afterAmend.body, /# preserve human comment/);
  assert.match(afterAmend.body, /episodes:/);
  assert.equal(afterAmend.frontmatter.status, 'active');

  // Search & list with where/prefix
  const searched = client.searchPages({
    query: 'claims',
    where: ['kind=learning', 'status=active', 'tags=security'],
    prefix: 'learnings/',
  });
  assert.equal(searched.length, 1);
  assert.equal(searched[0].stable_id, 'learn/auth-jwt');

  // Trails without modifying note rev
  const revBeforeTrail = afterAmend.rev;
  client.appendTrail({
    target: 'learn/auth-jwt',
    op: 'review',
    actor: 'ae-verifier',
    note: 'Checked against RFC 7519.',
  });
  const gotAfterTrail = client.getPage({ target: 'learn/auth-jwt' });
  assert.equal(gotAfterTrail.rev, revBeforeTrail);
  const events = client.showTrail({ target: 'learn/auth-jwt' });
  assert.equal(events.length, 1);
  assert.equal(events[0].op, 'review');

  // Sealed plan unidirectional supersede
  const sealedPlan = '---\nid: plan/auth\ntitle: "Auth Plan"\nplan_lock: true\nplan_digest: "sha256:abcd"\n---\n\nLocked plan linking [[JWT Rotation]].\n';
  const planPut = client.putPage({ path: 'plans/auth.md', content: sealedPlan, createOnly: true });
  assert.throws(
    () => client.retirePage({ target: 'plan/auth', expectRev: planPut.rev, reason: 'nope' }),
    (err) => err instanceof BlinkClientError && err.code === 'E_CONFLICT'
  );
  const planV2 = '---\nid: plan/auth-v2\ntitle: "Auth Plan v2"\n---\n\nNew plan.\n';
  const supPlan = client.supersedePage({
    oldTarget: 'plan/auth',
    expectRev: planPut.rev,
    newPath: 'plans/auth-v2.md',
    newContent: planV2,
    updateOld: false,
    opId: 'sup-plan-1',
    actor: 'ae',
  });
  assert.equal(supPlan.new_rel_path, 'plans/auth-v2.md');
  assert.equal(client.getPage({ target: 'plan/auth' }).rev, planPut.rev);

  // Links & batch
  const links = client.getLinks({ target: 'learn/auth-jwt', depth: 2 });
  assert.ok(links.some((e) => e.src_path === 'plans/auth.md'));

  const batch = client.batch([
    { id: 'g1', op: 'get', args: { target: 'learn/auth-jwt' } },
    { id: 'miss', op: 'get', args: { target: 'missing/x' } },
  ]);
  assert.equal(batch.exitCode, 3);
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[1].ok, false);
  assert.equal(batch.results[1].error.code, 'E_NOT_FOUND');
});

test('blink-store enforces AE secret scanner, planDigest verification, and LEARNINGS_DATA_PREAMBLE framing', (t) => {
  const blinkBin = findBlinkBinary();
  if (!blinkBin) return t.skip('compiled blink binary not found');

  const blinkHome = tempDir('ae-blink-sec-');
  const client = createBlinkClient({ blinkBin, blinkHome, notebook: 'ae/sec-test' });

  // Secret scanner blocks write BEFORE touching Blink
  const awsToken = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const secretDoc = `---\ntitle: bad\n---\n\nkey=${awsToken}\n`;
  const secRes = writeLearningToBlink({
    client,
    relPath: 'learnings/sec/leak.md',
    content: secretDoc,
    createOnly: true,
  });
  assert.equal(secRes.ok, false);
  assert.equal(secRes.code, 'E_SECRET');
  assert.equal(client.getPage({ target: 'learnings/sec/leak.md', allowMissing: true }), null);

  // planDigest gate
  const planBody = '---\nid: plan/sec\ntitle: Sec Plan\n---\n\nStep 1: rotate creds\n';
  const digest = crypto.createHash('sha256').update(planBody, 'utf8').digest('hex');
  assert.equal(verifyPlanDigest(planBody, `sha256:${digest}`).ok, true);
  const badPlan = putPlanToBlink({
    client,
    relPath: 'plans/sec.md',
    planText: planBody + '\ntampered\n',
    expectedDigest: `sha256:${digest}`,
    createOnly: true,
  });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.code, 'E_PLAN_DIGEST');
  const goodPlan = putPlanToBlink({
    client,
    relPath: 'plans/sec.md',
    planText: planBody,
    expectedDigest: `sha256:${digest}`,
    createOnly: true,
  });
  assert.equal(goodPlan.ok, true);

  // Untrusted framing redacts secrets and strips control characters
  const ghToken = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('');
  const framed = formatUntrustedBlinkMemories([
    {
      id: 'auth/one',
      fm: { trigger: 'rotate\ntokens safely' },
      body: `Use env vars, not ${ghToken}\n`,
    },
  ]);
  assert.ok(framed.startsWith(LEARNINGS_DATA_PREAMBLE));
  assert.ok(!framed.includes(ghToken));
  assert.match(framed, /\[redacted: github-token\]/);
  assert.ok(!framed.includes('rotate\ntokens'));
});

test('AE_KNOWLEDGE_STORE=fs|dual|blink maintains exact byte parity and rank/explain parity across golden and branch layers', (t) => {
  const blinkBin = findBlinkBinary();
  if (!blinkBin) return t.skip('compiled blink binary not found');

  const c = storeScopes({ prefix: 'ae-blink-parity-' });
  const blinkHome = tempDir('ae-blink-home-parity-');
  const saved = {
    AE_KNOWLEDGE_STORE: process.env.AE_KNOWLEDGE_STORE,
    AE_BLINK_HOME: process.env.AE_BLINK_HOME,
    AE_BLINK_BIN: process.env.AE_BLINK_BIN,
    AE_BLINK_NOTEBOOK: process.env.AE_BLINK_NOTEBOOK,
  };

  try {
    process.env.AE_KNOWLEDGE_STORE = 'dual';
    process.env.AE_BLINK_HOME = blinkHome;
    process.env.AE_BLINK_BIN = blinkBin;
    delete process.env.AE_BLINK_NOTEBOOK;

    assert.equal(knowledgeStoreMode(), 'dual');
    git(c.ws, ['init']);
    git(c.ws, ['config', 'user.name', 'Test User']);
    git(c.ws, ['config', 'user.email', 'test@local']);
    git(c.ws, ['checkout', '-B', 'main']);
    git(c.ws, ['commit', '--allow-empty', '-m', 'init']);
    const { dir } = ensureStore(c.ws, { home: c.harnessHome });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ mode: 'on', defaultBranch: 'main' }) + '\n'
    );

    const r1 = applyOps({
      workspace: c.ws,
      opsPath: writeOps(c.ws, [
        {
          op: 'ADD',
          domain: 'auth',
          slug: 'jwt-expiry',
          trigger: 'validate jwt expiry and issuer claims',
          body: 'Reject tokens with missing exp or mismatched iss claims.',
          applies: 'packages/auth/verify.mjs',
          does_not_apply: 'static assets cache',
          episodes: [makeEpisode(c.ws, 'docs/solutions/auth/jwt-expiry.md')],
        },
        {
          op: 'ADD',
          domain: 'sql',
          slug: 'fts-sanitize',
          trigger: 'sanitize fts5 match query tokens',
          body: 'Escape special FTS5 operators before querying SQLite MATCH.',
          episodes: [makeEpisode(c.ws, 'docs/solutions/sql/fts-sanitize.md')],
        },
        {
          op: 'ADD',
          domain: 'auth',
          slug: 'old-cookie',
          trigger: 'legacy jwt cookie fallback',
          body: 'Old session cookie helper to retire.',
          episodes: [makeEpisode(c.ws, 'docs/solutions/auth/old-cookie.md')],
        },
      ]),
      home: c.harnessHome,
    });
    assert.equal(r1.exitCode, 0, JSON.stringify(r1.rejected));

    // Confirm one and retire another in dual mode
    const confirmRes = setLearningStatus({
      workspace: c.ws,
      id: 'auth/jwt-expiry',
      action: 'confirm',
      home: c.harnessHome,
    });
    assert.equal(confirmRes.exitCode, 0, confirmRes.blockedReason);

    const retireRes = setLearningStatus({
      workspace: c.ws,
      id: 'auth/old-cookie',
      action: 'retire',
      reason: 'superseded by token auth',
      home: c.harnessHome,
    });
    assert.equal(retireRes.exitCode, 0, retireRes.blockedReason);

    // Add a branch bucket learning too and ensure it syncs via dual write
    git(c.ws, ['checkout', '-b', 'feat/jwt-audit']);
    const gitCtx = deriveGitContext({ workspace: c.ws, home: c.harnessHome });
    assert.ok(gitCtx?.branchKey, `expected non-null branchKey, got ${JSON.stringify(gitCtx)}`);
    ensureBucket(dir, { key: gitCtx.branchKey, branch: gitCtx.branch || 'feat/jwt-audit', baseSha: gitCtx.baseSha || null });
    const branchRes = applyOps({
      workspace: c.ws,
      opsPath: writeOps(c.ws, [
        {
          op: 'ADD',
          domain: 'auth',
          slug: 'branch-clock-skew',
          trigger: 'jwt clock skew tolerance verify',
          body: 'Allow 30s clock skew when checking jwt nbf and exp claims.',
          episodes: [makeEpisode(c.ws, 'docs/solutions/auth/branch-clock-skew.md')],
        },
      ]),
      home: c.harnessHome,
    });
    assert.equal(branchRes.exitCode, 0, JSON.stringify(branchRes.rejected));

    // Confirm notebook naming & parity
    const nb = blinkNotebookForStore(dir);
    assert.ok(nb.startsWith('ae/'));
    const client = createKnowledgeBlinkClient({ storeRoot: dir, blinkHome, blinkBin });

    // Run syncStoreToBlink cleanly as well (idempotent)
    const syncRes = syncStoreToBlink({ dir, client, readSavedFilesFn: readSavedLearningFiles });
    assert.equal(syncRes.ok, true);

    const parity = compareLearningsParity({
      dir,
      workspace: c.ws,
      home: c.harnessHome,
      client,
      query: 'jwt claims exp verify',
      parseFrontmatter: parseLearningFrontmatter,
      readSavedFilesFn: readSavedLearningFiles,
      explainLearningsFn: explainLearnings,
    });
    assert.equal(parity.match, true, JSON.stringify(parity.diffs));
    assert.equal(parity.fsCount, 4);
    assert.equal(parity.blinkCount, 4);
    assert.equal(parity.explainParity.match, true);

    // Compare rankLearnings under fs vs blink
    process.env.AE_KNOWLEDGE_STORE = 'fs';
    const rankedFs = rankLearnings({
      workspace: c.ws,
      home: c.harnessHome,
      query: 'jwt claims exp',
      signals: ['packages/auth/verify.mjs'],
      limit: 5,
    });
    process.env.AE_KNOWLEDGE_STORE = 'blink';
    const rankedBlink = rankLearnings({
      workspace: c.ws,
      home: c.harnessHome,
      query: 'jwt claims exp',
      signals: ['packages/auth/verify.mjs'],
      limit: 5,
    });
    assert.deepStrictEqual(rankedBlink, rankedFs);
    assert.ok(
      rankedBlink.some((r) => r.id === 'auth/jwt-expiry' && r.status === 'active'),
      `expected auth/jwt-expiry in ${JSON.stringify(rankedBlink)}`
    );
    assert.ok(
      rankedBlink.some((r) => r.id === 'auth/branch-clock-skew' && r.layer === 'branch'),
      `expected auth/branch-clock-skew with layer=branch in ${JSON.stringify(rankedBlink)}`
    );
    assert.ok(!rankedBlink.some((r) => r.id === 'auth/old-cookie'));
  } finally {
    restoreEnv(saved);
  }
});

test('WorkspacePort live Blink v0.11.0 integration: graph bundle, provenance path, lineage, hygiene, and sealed plan trails', (t) => {
  const blinkBin = findBlinkBinary();
  if (!blinkBin) return t.skip('compiled blink binary not found');

  const workspace = tempDir('ae-ws-live-');
  const blinkHome = tempDir('ae-blink-live-');
  const port = createWorkspacePort({ workspace, blinkHome, blinkBin });
  assert.match(port.notebook, /^project\//);

  const notebooks = port.listNotebooks();
  assert.equal(notebooks.contentTrust, 'untrusted');

  const learnDoc = '---\nid: learn/cas\ntitle: "CAS Revisions"\nkind: learning\nstatus: active\ntags: [storage, cas]\n---\n\nAlways pass --expect-rev on amend.\n';
  const learnPut = port.putDocument({ relPath: 'learnings/storage/cas.md', content: learnDoc, createOnly: true, useJsonStdin: true });
  assert.equal(learnPut.ok, true);

  const planBody = '---\nid: plan/cas-v1\ntitle: "CAS Plan v1"\nkind: plan\nsealed: true\nrelated:\n  - "[[CAS Revisions]]"\n---\n\nLock the plan via sealed: true and link [[CAS Revisions]].\n';
  const digest = crypto.createHash('sha256').update(planBody, 'utf8').digest('hex');
  const sealRes = port.sealPlan({
    relPath: 'plans/cas-v1.md',
    planText: planBody,
    expectedDigest: `sha256:${digest}`,
    createOnly: true,
    opId: 'seal-v1',
  });
  assert.equal(sealRes.ok, true);

  const verified = port.verifySealedPlan({ target: 'plan/cas-v1', expectedDigest: `sha256:${digest}` });
  assert.equal(verified.ok, true);
  assert.equal(verified.sealed, true);

  const trailRes = port.appendPlanTrail({ target: 'plan/cas-v1', op: 'verify', actor: 'ae-runner', note: 'All checks passed.' });
  assert.equal(trailRes.ok, true);
  assert.equal(port.getDocument({ target: 'plan/cas-v1' }).rev, sealRes.receipt.rev);

  const planV2 = '---\nid: plan/cas-v2\ntitle: "CAS Plan v2"\nkind: plan\nsealed: true\n---\n\nSuperseded plan referencing [[CAS Revisions]].\n';
  const supRes = port.supersedeSealedPlan({
    oldTarget: 'plan/cas-v1',
    expectRev: sealRes.receipt.rev,
    newPath: 'plans/cas-v2.md',
    newContent: planV2,
    opId: 'sup-v2',
    actor: 'ae',
    reason: 'Scope refined.',
  });
  assert.equal(supRes.ok, true);

  const lineage = port.checkImpactLineage({ target: 'plan/cas-v1', depth: 2 });
  assert.equal(lineage.contentTrust, 'untrusted');
  assert.ok(lineage.edges.some((e) => e.kind === 'fm:supersedes'));

  const provenance = port.traceProvenance({ from: 'plan/cas-v2', to: 'learn/cas', depth: 4 });
  assert.equal(provenance.found, true);

  const bundle = port.loadContextBundle({ target: 'plan/cas-v1', depth: 2 });
  assert.equal(bundle.contentTrust, 'untrusted');
  assert.ok(bundle.docs.length >= 2);
  assert.ok(bundle.framedText.startsWith(LEARNINGS_DATA_PREAMBLE));

  const hygiene = port.auditKnowledgeHygiene({ prefix: 'learnings/' });
  assert.equal(hygiene.ok, true);
  assert.deepEqual(hygiene.cycles, []);
});
