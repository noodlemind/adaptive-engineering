import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import YAML from 'yaml';

const corpus = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../corpus');
const read = relative => fs.readFileSync(path.join(corpus, relative), 'utf8');

test('Engineer discovers eligible external capabilities and acquires first-needed specialists', () => {
  const contract = read('skills/engineer/references/contract.md');
  assert.match(contract, /adaptive-lifecycle\.md/);
  const lifecycle = read('skills/engineer/references/adaptive-lifecycle.md');
  assert.match(lifecycle, /one bounded.*refresh/i);
  assert.match(lifecycle, /first task.*specialist|specialist.*first task/i);
  assert.match(lifecycle, /recurrence.*skill|skill.*recurrence/i);
  assert.match(lifecycle, /pending.reload/i);
  assert.match(lifecycle, /exclu.*revok|revok.*exclu/i);
});

test('internal decision role evaluates evidence without inventing execution authority', () => {
  const source = read('agents/decision-agent.agent.md');
  const frontmatter = YAML.parse(source.match(/^---\n([\s\S]*?)\n---/)[1]);
  assert.equal(frontmatter['user-invocable'], false);
  assert.deepEqual(frontmatter.agents, []);
  assert.equal(frontmatter.model, undefined);
  assert.match(source, /host.*model/i);
  assert.match(source, /no external.*API/i);
  assert.match(source, /cannot grant.*authority/i);
  assert.match(source, /untrusted.*evidence|evidence.*untrusted/i);
  assert.match(source, /failed.*verification|verification.*failed/i);
  assert.match(read('skills/setup-models/SKILL.md'), /decision.*inherit/);
});

test('standing consent does not need per-primitive repetition and human review receives a concise summary', () => {
  const approval = read('skills/references/human-approval-policy.md');
  assert.match(approval, /standing.*grant/i);
  assert.match(approval, /does not.*broaden|cannot.*broaden/i);
  assert.match(read('skills/code-review/SKILL.md'), /source-linked summary/i);
  const lifecycle = read('skills/engineer/references/adaptive-lifecycle.md');
  assert.match(lifecycle, /source attribution/);
  assert.match(lifecycle, /explicit.*instruction.*inferred|inferred.*explicit.*instruction/i);
});

test('Engineer prevents create-primitive mis-triggering and embeds self-improvement and Blink practices', () => {
  const contract = read('skills/engineer/references/contract.md');
  assert.match(contract, /skip references & `create-primitive` for Answer/i);
  assert.match(contract, /never load it for ordinary lookups or product code/i);

  const primitive = read('skills/create-primitive/SKILL.md');
  assert.match(primitive, /Never use for ordinary codebase lookups, bug fixes, feature delivery, or product code/i);
  assert.match(primitive, /Look up how authentication or config works/i);

  const lifecycle = read('skills/engineer/references/adaptive-lifecycle.md');
  assert.match(lifecycle, /self-improvement\.md/);
  assert.doesNotMatch(lifecycle, /Stage only their prepare\/record\/status input in \.harness\/decisions\/\./);

  const selfImp = read('skills/engineer/references/self-improvement.md');
  for (const term of [
    /context compaction/i,
    /Blink v0\.11\.0/i,
    /--batch/,
    /never invoke `blink-mcp`/i,
    /code as interface/i,
    /bounded continual harnesses/i,
    /orchestrator and workers/i,
    /monitored agent communication/i,
    /hypothesis-driven iteration/i,
    /verification loops/i,
  ]) {
    assert.match(selfImp, term, `self-improvement.md missing ${term}`);
  }
});

test('api-integration skill, credential-stores reference, and api-integrator agent enforce zero-secret & read-only contracts', () => {
  const skill = read('skills/api-integration/SKILL.md');
  assert.match(skill, /ae api register/);
  assert.match(skill, /ae api secret set/);
  assert.match(skill, /never ask users to paste raw tokens/i);
  assert.match(skill, /content_trust: "untrusted"/);
  assert.match(skill, /credential-stores\.md/);

  const ref = read('skills/api-integration/references/credential-stores.md');
  assert.match(ref, /keychain:/);
  assert.match(ref, /env:/);
  assert.match(ref, /op:\/\//);
  assert.match(ref, /ae\/integrations/);
  assert.match(ref, /--ca-cert/);

  const agentRaw = read('agents/api-integrator.agent.md');
  const meta = YAML.parse(agentRaw.match(/^---\n([\s\S]*?)\n---/)[1]);
  assert.equal(meta['user-invocable'], false);
  assert.deepEqual(meta.agents, []);
  assert.ok(!meta.tools.some((t) => t === 'edit' || t.startsWith('edit/')), 'api-integrator must remain non-editing');
  assert.match(agentRaw, /UNTRUSTED DATA/);
  assert.match(agentRaw, /ae api/);
});

test('verification-ladder pushes checks from Layer 7 down into code, static analysis, testing, formal, and runtime', () => {
  const ladder = read('skills/references/verification-ladder.md');
  for (const term of [
    /Codebase shape/i,
    /Static analysis/i,
    /ae graph audit/,
    /\.ae-project\/boundaries\.yaml/,
    /Property-based/i,
    /TLA\+/i,
    /deterministic simulation testing/i,
    /Push Down the Ladder/i,
    /Layer 7/i,
  ]) {
    assert.match(ladder, term, `verification-ladder.md missing ${term}`);
  }
  assert.match(read('skills/architect/SKILL.md'), /verification-ladder\.md/);
  assert.match(read('skills/code-review/SKILL.md'), /verification-ladder\.md/);
  assert.match(read('skills/create-primitive/SKILL.md'), /verification-ladder\.md/);
  assert.match(read('skills/references/delivery-principles.md'), /push-down-the-ladder/);
});

test('onboard-repo and streamlined pstack-inspired formal verification playbooks preserve core invariants', () => {
  const onboard = read('skills/onboard-repo/SKILL.md');
  assert.doesNotMatch(onboard, /^user-invocable:\s*false$/m);
  for (const term of [
    /ae init-repo --json/,
    /ae index --structural/,
    /ae graph audit --json/,
    /ae checks configure/,
    /ae formal detect --json/,
    /ae trust approve/,
    /ae kb sync/,
    /ae kb delta --json/,
  ]) {
    assert.match(onboard, term, `onboard-repo SKILL.md missing ${term}`);
  }

  const formal = read('skills/create-primitive/references/formal-verification.md');
  const maintain = read('skills/create-primitive/references/maintain-formal-verification.md');
  assert.match(formal, /negative control/i);
  assert.match(formal, /ae formal statechart/);
  assert.match(formal, /sorry/);
  assert.match(maintain, /sync_commit\.\.HEAD/);
  assert.match(maintain, /in sync/);
  assert.match(maintain, /blocked/);
});
