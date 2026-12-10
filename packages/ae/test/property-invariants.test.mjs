import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertNoSymlinkAncestors } from '../lib/fs-safe.mjs';
import { createRedactor } from '../lib/redact.mjs';
import { parseCredentialRef, scrubSecretFromText } from '../lib/secret-store.mjs';
import { findImportCycles } from '../lib/structural/factory-audit.mjs';

/** Deterministic seeded Mulberry32 PRNG for reproducible property/fuzz testing. */
function makeRng(seed = 0x5f3759df) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function randomString(rng, alphabet, minLen, maxLen) {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

const SAFE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-';
const SECRET_CHARS = `${SAFE_CHARS}/+=:~@`;
const ADVERSARIAL_METACHARS = [';', '|', '&', '$', '`', '\n', '\r', '\0', '"', "'", '..'];

test('property: parseCredentialRef accepts valid generated refs and rejects all adversarial injections', () => {
  const rng = makeRng(101);
  for (let i = 0; i < 200; i++) {
    const kind = i % 3;
    if (kind === 0) {
      const account = randomString(rng, SAFE_CHARS, 1, 24).replace(/\.\./g, 'a');
      const service = randomString(rng, 'abcdefghijklmnopqrstuvwxyz0123456789-_', 1, 16);
      const ref = i % 2 === 0 ? `keychain:${account}` : `keychain:${service}/${account}`;
      const parsed = parseCredentialRef(ref);
      assert.equal(parsed.backend, 'keychain');
      assert.equal(parsed.account, account);
      assert.equal(parsed.service, i % 2 === 0 ? 'ae-api' : service);
    } else if (kind === 1) {
      const first = randomString(rng, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_', 1, 1);
      const rest = randomString(rng, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_', 0, 24);
      const parsed = parseCredentialRef(`env:${first}${rest}`);
      assert.equal(parsed.backend, 'env');
      assert.equal(parsed.varName, `${first}${rest}`);
    } else {
      const seg = () => randomString(rng, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-', 1, 16);
      const ref = `op://${seg()}/${seg()}/${seg()}`;
      const parsed = parseCredentialRef(ref);
      assert.equal(parsed.backend, 'op');
    }

    const prefix = pick(rng, ['keychain:', 'env:', 'op://a/b/', 'http://', 'file://', '']);
    const badToken = `${prefix}${randomString(rng, SAFE_CHARS, 1, 12)}${pick(rng, ADVERSARIAL_METACHARS)}${randomString(rng, SAFE_CHARS, 0, 8)}`;
    assert.throws(() => parseCredentialRef(badToken), { code: 'E_INVALID_INPUT' }, `accepted bad ref: ${JSON.stringify(badToken)}`);
  }
});

test('property: scrubSecretFromText + createRedactor never leaks raw, urlencoded, base64, or basic-auth secret variants', () => {
  const rng = makeRng(202);
  const redactor = createRedactor({ env: {} });
  for (let i = 0; i < 100; i++) {
    const secret = randomString(rng, SECRET_CHARS, 12, 40);
    const username = `${randomString(rng, 'abcdefghijklmnopqrstuvwxyz', 3, 10)}@corp.internal`;
    const urlEncoded = encodeURIComponent(secret);
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    const basic = Buffer.from(`${username}:${secret}`, 'utf8').toString('base64');
    const noiseLeft = randomString(rng, 'abcdef012345 \t\n', 0, 16);
    const noiseRight = randomString(rng, 'ghijkl67890 \t\n', 0, 16);
    const body = `${noiseLeft} ${secret} | ${urlEncoded} | ${b64} | Basic ${basic} ${noiseRight}`;

    const scrubbed = redactor.redactText(scrubSecretFromText(body, secret, { username }));
    for (const variant of [secret, urlEncoded, b64, basic]) {
      assert.equal(scrubbed.includes(variant), false, `variant leaked in iteration ${i}`);
    }
  }
});

test('property: assertNoSymlinkAncestors never resolves outside root for generated safe or traversal paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-prop-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realRoot = fs.realpathSync.native(root);
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  const rng = makeRng(303);

  const segments = ['a', 'b', '..', '.', 'child.txt', 'x\0y', 'nested', '..prefix'];
  for (let i = 0; i < 150; i++) {
    const depth = 1 + Math.floor(rng() * 5);
    const parts = [];
    for (let j = 0; j < depth; j++) parts.push(pick(rng, segments));
    const rel = parts.join(path.sep);
    const result = assertNoSymlinkAncestors(root, rel);
    if (result !== null) {
      const normalized = path.resolve(result);
      const realParent = fs.existsSync(normalized) ? fs.realpathSync.native(normalized) : path.resolve(realRoot, path.relative(path.resolve(root), normalized));
      assert.ok(
        realParent === realRoot || realParent.startsWith(realRoot + path.sep),
        `escaped root on ${JSON.stringify(rel)}: ${realParent}`,
      );
      assert.equal(result.includes('\0'), false);
    }
  }
});

test('property: findImportCycles returns zero cycles on random DAGs and >=1 cycle whenever a back-edge closes a path', () => {
  const rng = makeRng(404);
  for (let trial = 0; trial < 50; trial++) {
    const nodeCount = 4 + Math.floor(rng() * 12);
    const nodes = Array.from({ length: nodeCount }, (_, idx) => `m${idx}.mjs`);
    const dagEdges = [];
    // Strict forward edges i -> i+1 plus random i -> j (i < j) guarantee a connected backbone DAG.
    for (let i = 0; i < nodeCount - 1; i++) {
      dagEdges.push({ from: nodes[i], to: nodes[i + 1] });
      for (let j = i + 2; j < nodeCount; j++) {
        if (rng() < 0.35) dagEdges.push({ from: nodes[i], to: nodes[j] });
      }
    }
    assert.deepEqual(findImportCycles(dagEdges), [], `false cycle on DAG trial ${trial}`);

    // Inject a guaranteed cycle between low < high along the backbone.
    const low = Math.floor(rng() * (nodeCount - 2));
    const high = low + 1 + Math.floor(rng() * (nodeCount - 1 - low));
    const cyclicEdges = [...dagEdges, { from: nodes[high], to: nodes[low] }];
    const found = findImportCycles(cyclicEdges);
    assert.ok(found.length >= 1, `missed injected cycle on trial ${trial}`);
    assert.ok(
      found.some((scc) => scc.nodes.includes(nodes[low]) && scc.nodes.includes(nodes[high])),
      `cycle SCC did not contain ${nodes[low]} and ${nodes[high]}`,
    );
  }
});
