import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runIndexKnowledge } from '../lib/index-knowledge.mjs';
import { indexStatus, knowledgeIndexStatus, structuralIndexStatus } from '../lib/index-status.mjs';
import { buildPostingsIndex, manifestFingerprint } from '../lib/postings-index.mjs';
import { selectProjectManifest, projectManifestContent } from '../lib/knowledge-manifest.mjs';
import { ensureIndexes } from '../lib/ensure-indexes.mjs';
import { buildStructuralIndex, readStructuralIndex } from '../lib/repo-map/structural-index.mjs';
import { lexicalV2 } from '../lib/repo-map/treesitter-extractor.mjs';
import { structuralCacheDir } from '../lib/structural/shape.mjs';
import { ensureStore, serializeLearning, repoId } from '../lib/knowledge/store.mjs';
import { resolveIndexDir } from '../lib/recall-config.mjs';

function makeRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-idx-rel-')));
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot-home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(copilotHome, 'knowledge', 'solutions'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const git = (args) => {
    const r = spawnSync('git', args, { cwd: ws, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  fs.writeFileSync(path.join(ws, 'app.mjs'), 'export const app = () => 1;\n');
  git(['init', '-q']);
  git(['config', 'user.name', 'Index Test']);
  git(['config', 'user.email', 'idx@example.invalid']);
  git(['add', '.']);
  git(['commit', '-qm', 'initial']);
  return { root, ws, home, copilotHome, head: git(['rev-parse', 'HEAD']) };
}

test('runIndexKnowledge without flags.headSha resolves git HEAD so status is current, not stale', (t) => {
  const { ws, home, copilotHome, head } = makeRepo(t);
  const solFile = path.join(ws, 'docs', 'solutions', 'node', 'retry-guard.md');
  fs.mkdirSync(path.dirname(solFile), { recursive: true });
  fs.writeFileSync(solFile, serializeLearning({
    id: 'node/retry-guard',
    category: 'node',
    trigger: 'transient EAGAIN during lock acquisition',
    status: 'provisional',
    episodes: [{ kind: 'insight', path: 'ep.md' }],
  }, 'Retry lock acquisition briefly before failing.'));

  runIndexKnowledge({
    knowledgeRoot: path.join(copilotHome, 'knowledge'),
    workspace: ws,
    copilotHome,
    flags: { dryRun: false, home },
    log: () => {},
    home,
  });

  const status = knowledgeIndexStatus({ workspace: ws, copilotHome, home });
  assert.equal(status.indexed, true);
  assert.equal(status.indexedHead, head);
  assert.equal(status.stale, false, `unexpected stale reason: ${status.recommendation}`);
});

test('buildPostingsIndex indexes trigger and claim fields for BM25 retrieval', () => {
  const postings = buildPostingsIndex([
    {
      id: 'L-trig',
      path: 'learnings/general/trig.md',
      title: 'Generic note',
      trigger: 'zanzibar_unique_trigger_token',
      claim: 'quasar_unique_claim_token',
      summary: 'short summary',
      excerpt: 'short excerpt',
      tags: [],
      module: '',
      symptom: '',
      scope: 'product-user',
      kind: 'solution',
    },
  ]);
  assert.ok(postings.terms.zanzibar_unique_trigger_token?.['L-trig'] > 0, 'trigger field must be indexed');
  assert.ok(postings.terms.quasar_unique_claim_token?.['L-trig'] > 0, 'claim field must be indexed');
});

test('selectProjectManifest preserves snapshot updated date when shared global manifest advances on another day', (t) => {
  const { ws, home, copilotHome } = makeRepo(t);
  const indexDir = resolveIndexDir(copilotHome, ws, home);
  fs.mkdirSync(indexDir, { recursive: true });
  const snap = projectManifestContent(repoId(ws), '2026-08-01', [{ id: 'p1', scope: 'product-user', title: 'Owned' }]);
  fs.writeFileSync(path.join(indexDir, 'manifest.json'), snap);
  fs.writeFileSync(path.join(indexDir, 'meta.json'), JSON.stringify({ manifestSnapshotSha256: manifestFingerprint(snap) }));

  const selected = selectProjectManifest({
    workspace: ws,
    copilotHome,
    home,
    shared: { updated: '2026-08-02', repository: 'other-repo', entries: [] },
  });
  assert.equal(selected.error, undefined);
  assert.equal(selected.updated, '2026-08-01');
});

test('corrupt structural cache (sqlite or legacy current.json) is reported as unreadable and repaired by ensureIndexes in missing mode', async (t) => {
  // 1. Corrupt structural.sqlite
  {
    const { ws, home, copilotHome } = makeRepo(t);
    await buildStructuralIndex({ workspace: ws, home, extractor: { tier: 'lexical', extract: lexicalV2 } });
    const cacheDir = structuralCacheDir(ws, { home });
    fs.writeFileSync(path.join(cacheDir, 'structural.sqlite'), 'not a sqlite database');

    const status = structuralIndexStatus(ws, { home });
    assert.equal(status.indexed, true);
    assert.equal(status.stale, true);
    assert.ok(Array.isArray(status.unreadable) && status.unreadable.length > 0);
    assert.doesNotMatch(status.recommendation, /not built yet/i);

    const ensured = await ensureIndexes({ workspace: ws, copilotHome, home, mode: 'missing' });
    assert.equal(ensured.structural.attempted, true);
    assert.equal(ensured.structural.ok, true, ensured.structural.error);
    const repaired = readStructuralIndex(ws, { home });
    assert.ok(repaired?.meta?.filesIndexed >= 1);
  }

  // 2. Legacy corrupt current.json when no structural.sqlite exists
  const prevBackend = process.env.AE_STRUCTURAL_BACKEND;
  process.env.AE_STRUCTURAL_BACKEND = 'json';
  try {
    const { ws, home, copilotHome } = makeRepo(t);
    await buildStructuralIndex({ workspace: ws, home, extractor: { tier: 'lexical', extract: lexicalV2 } });
    const cacheDir = structuralCacheDir(ws, { home });
    fs.writeFileSync(path.join(cacheDir, 'current.json'), '{corrupt json');
    delete process.env.AE_STRUCTURAL_BACKEND;

    const status = structuralIndexStatus(ws, { home });
    assert.equal(status.indexed, true);
    assert.equal(status.stale, true);
    assert.ok(Array.isArray(status.unreadable) && status.unreadable.length > 0);
    assert.doesNotMatch(status.recommendation, /not built yet/i);

    const ensured = await ensureIndexes({ workspace: ws, copilotHome, home, mode: 'missing' });
    assert.equal(ensured.structural.attempted, true);
    assert.equal(ensured.structural.ok, true, ensured.structural.error);
    const repaired = readStructuralIndex(ws, { home });
    assert.ok(repaired?.meta?.filesIndexed >= 1);
  } finally {
    if (prevBackend === undefined) delete process.env.AE_STRUCTURAL_BACKEND;
    else process.env.AE_STRUCTURAL_BACKEND = prevBackend;
  }
});
