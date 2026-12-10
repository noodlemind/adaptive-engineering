import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { repoKbDelta, showRepoKb, syncRepoKb, REPO_KB_SECTIONS } from '../lib/repo-kb.mjs';
import { runOrient } from '../lib/orient.mjs';
import { CONTEXT_PACK_MAX_BYTES } from '../lib/context-pack.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function makeRepo(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-kb-onboard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilot = path.join(root, 'copilot-home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(copilot, { recursive: true });

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AE_HOME: home,
    HARNESS_HOME: home,
    COPILOT_HOME: copilot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'KB Test',
    GIT_AUTHOR_EMAIL: 'kb@example.test',
    GIT_COMMITTER_NAME: 'KB Test',
    GIT_COMMITTER_EMAIL: 'kb@example.test',
  };

  const git = (...args) => {
    const res = spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };

  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo Service\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'index.js'), 'export function run() { return 1; }\n', 'utf8');
  git('add', '.');
  git('commit', '-q', '-m', 'initial main');
  const initialHead = git('rev-parse', 'HEAD');
  return { root, ws, home, copilot, env, git, initialHead };
}

function runAe(args, { ws, home, copilot, env, input = undefined }) {
  return spawnSync(process.execPath, [binPath, ...args, '--workspace', ws, '--ae-home', home, '--copilot-home', copilot, '--json'], {
    encoding: 'utf8',
    env,
    ...(input !== undefined ? { input } : {}),
  });
}

test('ae kb status/sync/show/delta refuses secrets, persists external Repo KB, and tracks commits + merges since sync', (t) => {
  const { ws, home, copilot, env, git, initialHead } = makeRepo(t);

  const beforeRes = runAe(['kb', 'status'], { ws, home, copilot, env });
  assert.equal(beforeRes.status, 0, beforeRes.stderr);
  const before = JSON.parse(beforeRes.stdout);
  assert.equal(before.initialized, false);
  assert.equal(before.headCommit, initialHead);
  assert.equal(before.refreshRecommended, true);

  // Secret-shaped content must fail closed before writing anything.
  const secretPayload = JSON.stringify({
    section: 'overview',
    content: 'Leak test token ghp_1234567890abcdefghij1234567890abcdef',
  });
  const secretRes = runAe(['kb', 'sync', '--file', '-'], { ws, home, copilot, env, input: secretPayload });
  assert.notEqual(secretRes.status, 0);

  // Valid multi-section sync.
  const syncPayload = JSON.stringify({
    summary: 'Demo service overview & state flow KB',
    knownGaps: ['Missing retry check'],
    sections: {
      overview: '# Overview\nNode service returning 1.',
      architecture: '# Architecture\nSingle entry index.js.',
      flows: '# Flows\nrun() returns 1.',
      'state-machines': '# State Machines\nStateless baseline.',
      'health-and-gaps': '# Health\nMissing integration suite.',
    },
  });
  const syncRes = runAe(['kb', 'sync', '--file', '-'], { ws, home, copilot, env, input: syncPayload });
  assert.equal(syncRes.status, 0, syncRes.stderr);
  const synced = JSON.parse(syncRes.stdout);
  assert.equal(synced.ok, true);
  assert.equal(synced.backend, 'ae-home');
  assert.equal(synced.syncCommit, initialHead);
  assert.deepEqual(synced.sections, [...REPO_KB_SECTIONS].sort());

  const showRes = runAe(['kb', 'show', '--section', 'overview'], { ws, home, copilot, env });
  assert.equal(showRes.status, 0, showRes.stderr);
  const shown = JSON.parse(showRes.stdout);
  assert.equal(shown.count, 1);
  assert.equal(shown.docs[0].contentTrust, 'untrusted');
  assert.match(shown.docs[0].framedPreview, /untrusted memory/i);
  assert.match(shown.docs[0].framedPreview, /Node service returning 1\./);

  // Advance main via feature branch + explicit merge commit (--no-ff).
  git('checkout', '-q', '-b', 'feat/add-worker');
  fs.writeFileSync(path.join(ws, 'worker.js'), 'export const worker = true;\n', 'utf8');
  git('add', 'worker.js');
  git('commit', '-q', '-m', 'add worker module');
  git('checkout', '-q', 'main');
  git('merge', '--no-ff', '-q', '-m', 'Merge branch feat/add-worker', 'feat/add-worker');

  const deltaRes = runAe(['kb', 'delta'], { ws, home, copilot, env });
  assert.equal(deltaRes.status, 0, deltaRes.stderr);
  const delta = JSON.parse(deltaRes.stdout);
  assert.equal(delta.initialized, true);
  assert.equal(delta.commitsSinceSync, 2);
  assert.equal(delta.mergesSinceSync, 1);
  assert.ok(delta.changedFiles.includes('worker.js'));
  assert.ok(delta.recentCommits.some((line) => /Merge branch feat\/add-worker/.test(line)));
  assert.equal(delta.refreshRecommended, true);
});

test('ae orient surfaces repoDelta, keeps context pack <= 2KB, and surfaces onboarding/delta nextTools', (t) => {
  const { ws, home, copilot, git } = makeRepo(t);
  const orientBefore = runOrient({ workspace: ws, copilotHome: copilot, flags: { home, dryRun: true }, query: 'trace worker flows' });
  assert.equal(orientBefore.repoDelta.initialized, false);
  assert.ok(orientBefore.nextTools.some((tool) => /\/onboard-repo/.test(tool)));

  syncRepoKb({
    workspace: ws,
    home,
    copilotHome: copilot,
    section: 'overview',
    content: '# Overview\nSynced at initial baseline.',
  });
  fs.writeFileSync(path.join(ws, 'index.js'), 'export function run() { return 2; }\n', 'utf8');
  git('add', 'index.js');
  git('commit', '-q', '-m', 'update index');

  const orientAfter = runOrient({ workspace: ws, copilotHome: copilot, flags: { home, dryRun: false }, query: 'update index' });
  assert.equal(orientAfter.repoDelta.initialized, true);
  assert.equal(orientAfter.repoDelta.commitsSinceSync, 1);
  assert.ok(orientAfter.nextTools.some((tool) => /ae kb delta/.test(tool)));
  assert.ok(orientAfter.contextAccounting.knownBytes <= CONTEXT_PACK_MAX_BYTES);
  assert.equal(repoKbDelta({ workspace: ws, home, copilotHome: copilot }).commitsSinceSync, 1);
});

test('syncRepoKb & showRepoKb support injected Blink client backend cleanly', (t) => {
  const { ws, home, copilot } = makeRepo(t);
  const pages = new Map();
  const trails = [];
  const fakeClient = {
    putPage({ path: relPath, content }) {
      const rev = `rev-${pages.size + 1}-${relPath}`;
      pages.set(relPath, { rel_path: relPath, body: content, rev, frontmatter: { kind: 'repo-kb' } });
      return { path: relPath, rel_path: relPath, rev };
    },
    getPage({ target }) {
      return pages.get(target) || null;
    },
    appendTrail(args) {
      trails.push(args);
      return { ok: true };
    },
  };

  const receipt = syncRepoKb({
    workspace: ws,
    home,
    copilotHome: copilot,
    section: 'flows',
    content: '# Flows\nBlink-backed flow summary.',
    client: fakeClient,
  });
  assert.equal(receipt.backend, 'blink');
  assert.ok(pages.has('kb/flows.md'));
  assert.equal(trails.length, 1);
  assert.equal(trails[0].op, 'kb_sync');

  const shown = showRepoKb({ workspace: ws, home, copilotHome: copilot, section: 'flows', client: fakeClient });
  assert.equal(shown.count, 1);
  assert.match(shown.docs[0].framedPreview, /Blink-backed flow summary\./);
});
