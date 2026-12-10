import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  approveProject,
  projectIdentity,
  revokeProject,
  trustIndexDir,
  trustStatus,
  trustStorePath,
  userGrantsPath,
} from '../lib/trust.mjs';
import {
  projectTrustToBlink,
  renderTrustProjection,
  trustProjectionPagePath,
} from '../lib/trust-projection.mjs';
import { trustResultOf } from '../lib/trust-cmd.mjs';
import { BlinkClientError } from '../lib/blink-client.mjs';

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-trust-proj-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot-home');
  for (const dir of [repoA, repoB, home, copilotHome]) fs.mkdirSync(dir, { recursive: true });
  return { root, repoA, repoB, home, copilotHome };
}

test('per-project trust files isolate corruption in repo B from repo A and expose userGrantsPath', t => {
  const f = makeFixture(t);
  assert.equal(trustIndexDir({ home: f.home }), path.join(f.home, 'trust-index'));
  assert.equal(userGrantsPath({ home: f.home }), path.join(f.home, 'user-grants.yaml'));

  const approvedA = approveProject({ workspace: f.repoA, home: f.home, copilotHome: f.copilotHome });
  const approvedB = approveProject({ workspace: f.repoB, home: f.home, copilotHome: f.copilotHome });
  assert.notEqual(approvedA.store, approvedB.store);
  assert.equal(approvedA.store, trustStorePath({ home: f.home }, f.repoA));
  assert.equal(approvedB.store, trustStorePath({ home: f.home }, f.repoB));

  fs.writeFileSync(approvedB.store, 'version: 2\nstatus: [corrupt');

  assert.equal(trustStatus({ workspace: f.repoB, home: f.home, copilotHome: f.copilotHome }).trusted, false);
  assert.throws(() => approveProject({ workspace: f.repoB, home: f.home, copilotHome: f.copilotHome }), /unreadable trust store/);

  const statusA = trustStatus({ workspace: f.repoA, home: f.home, copilotHome: f.copilotHome });
  assert.equal(statusA.trusted, true);
  assert.equal(statusA.state, 'trusted');
  assert.equal(revokeProject({ workspace: f.repoA, home: f.home, copilotHome: f.copilotHome }).state, 'revoked');
});

test('trust projection skips cleanly when Blink is unconfigured and projects via mock client on approve/revoke', async t => {
  const f = makeFixture(t);
  const prevBlink = { AE_BLINK_HOME: process.env.AE_BLINK_HOME, BLINK_HOME: process.env.BLINK_HOME };
  delete process.env.AE_BLINK_HOME;
  delete process.env.BLINK_HOME;
  try {
    const skippedRes = await trustResultOf([
      'approve', '--workspace', f.repoA, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--no-events',
    ]);
    assert.equal(skippedRes.trusted, true);
    assert.deepEqual(skippedRes.projection, {
      projected: false,
      skipped: true,
      path: trustProjectionPagePath(projectIdentity(f.repoA).id),
      reason: 'blink-not-configured',
    });
  } finally {
    if (prevBlink.AE_BLINK_HOME !== undefined) process.env.AE_BLINK_HOME = prevBlink.AE_BLINK_HOME;
    if (prevBlink.BLINK_HOME !== undefined) process.env.BLINK_HOME = prevBlink.BLINK_HOME;
  }

  const puts = [];
  const blinkClient = {
    putPage(args) {
      puts.push(args);
      return { rev: puts.length };
    },
  };
  const revokedRes = await trustResultOf(
    ['revoke', '--workspace', f.repoA, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--no-events'],
    { projectionOptions: { blinkClient } },
  );
  assert.equal(revokedRes.state, 'revoked');
  assert.deepEqual(revokedRes.projection, {
    projected: true,
    path: trustProjectionPagePath(revokedRes.id),
    rev: 1,
  });
  assert.equal(puts.length, 1);
  assert.match(puts[0].content, /Read-only Blink projection/);
  assert.match(puts[0].content, /\*\*State:\*\* `revoked`/);
});

test('Blink projection failures never break local trust commands and Blink pages cannot grant trust', async t => {
  const f = makeFixture(t);
  const failingClient = {
    putPage() {
      throw new BlinkClientError('blink offline', { code: 'E_BLINK_DOWN' });
    },
  };

  const approved = await trustResultOf(
    ['approve', '--workspace', f.repoA, '--ae-home', f.home, '--copilot-home', f.copilotHome, '--no-events'],
    { projectionOptions: { blinkClient: failingClient } },
  );
  assert.equal(approved.trusted, true);
  assert.equal(approved.projection.projected, false);
  assert.equal(approved.projection.code, 'E_BLINK_DOWN');
  assert.match(approved.projection.error, /blink offline/);

  // Tampering with or creating a rendered Blink projection artifact cannot grant local trust.
  const blinkDir = path.join(f.root, 'blink-store', 'trust');
  fs.mkdirSync(blinkDir, { recursive: true });
  const fakeTrusted = renderTrustProjection({ ...approved, trusted: true, state: 'trusted' });
  fs.writeFileSync(path.join(blinkDir, `${projectIdentity(f.repoB).id}.md`), fakeTrusted);
  const statusB = trustStatus({ workspace: f.repoB, home: f.home, copilotHome: f.copilotHome });
  assert.equal(statusB.trusted, false);
  assert.equal(statusB.state, 'untrusted');

  const direct = projectTrustToBlink(statusB, { blinkClient: failingClient });
  assert.equal(direct.projected, false);
  assert.equal(direct.code, 'E_BLINK_DOWN');
});
