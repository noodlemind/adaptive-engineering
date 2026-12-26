import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { preparationIsCurrent, reviewPreparation } from '../lib/review-preparation.mjs';
import { initGit } from './helpers/cli-fixtures.mjs';

const read = file => readFileSync(new URL('../corpus/' + file, import.meta.url), 'utf8');

test('mixed-language defaults never displace required expertise or a matched check', t => {
  const root = mkdtempSync(join(tmpdir(), 'ae-perspectives-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'product');
  mkdirSync(join(workspace, '.github/checks'), { recursive: true });
  writeFileSync(join(workspace, '.github/checks/report.md'), '---\nname: report-policy\nglobs: "*.java"\n---\nCheck totals.');
  initGit(workspace);
  const changedFiles = ['Report.java', 'totals.py'];
  for (const file of changedFiles) writeFileSync(join(workspace, file), 'first');
  const options = { workspace, home: join(root, 'home'), copilotHome: join(root, 'copilot'),
    kind: 'code', scope: { changedFiles }, reviewers: [] };
  const initial = reviewPreparation(options);
  assert.ok(initial.required.includes('report-policy'));
  assert.ok(!initial.required.includes('java-reviewer'));
  const packet = reviewPreparation({ ...options, reviewers: ['java-reviewer', 'python-reviewer'] });
  for (const name of [...initial.required, 'java-reviewer', 'python-reviewer']) assert.ok(packet.required.includes(name));
  assert.deepEqual(packet.preparation.failures, []);
  assert.ok(preparationIsCurrent(workspace, packet.preparation, options));
  writeFileSync(join(workspace, 'Report.java'), 'corrected');
  assert.equal(preparationIsCurrent(workspace, packet.preparation, options), false);
  const missing = reviewPreparation({ ...options, reviewers: ['unavailable-specialist'] });
  assert.ok(missing.preparation.failures.some(reason => reason.includes('unavailable-specialist')));
});

test('review surfaces retain harm when the fix exceeds scope', () => {
  for (const file of ['skills/code-review/SKILL.md', 'skills/code-review/references/review-personas.md',
    'skills/code-review/references/findings-schema.md', 'instructions/harness-global.instructions.md']) {
    const text = read(file);
    assert.match(text, /outside repair scope/i, file);
    assert.doesNotMatch(text, /apply a finding only when|reject a finding whose fix|finding whose only fix/i, file);
  }
  assert.match(read('skills/code-review/SKILL.md'), /caller.*guard/i);
  assert.match(read('skills/engineer/references/contract.md'), /repair authority.*readiness/i);
});

test('domain routing contributes requirements before preparation and respects the resulting packet', () => {
  for (const name of ['java', 'python', 'sql', 'aws']) {
    const route = read('skills/' + name + '/SKILL.md').split('**Review route**')[1].split('##')[0];
    assert.match(route, /before preparation/i, name);
    assert.match(route, /packet/i, name);
    assert.doesNotMatch(route, /Add `@|budget includes/i);
  }
});

test('convention import can abstain and creation teaches a reversible judgment', () => {
  const importer = read('skills/import-conventions/SKILL.md');
  assert.doesNotMatch(importer, /generate a minimal instruction/i);
  assert.match(importer, /no instruction/i);
  assert.match(read('skills/create-primitive/references/creator-workflow.md'), /reverse the decision/i);
  assert.match(read('skills/create-primitive/references/agent-template.md'), /counterexample/i);
});

test('role boundaries survive the generated Engineer exports and support skills', () => {
  for (const path of ['agents/engineer.agent.md', 'hosts/claude-code/engineer.md']) {
    assert.match(read(path), /repair authority.*readiness/);
  }
  const criteria = {
    'agents/architecture-strategist.agent.md': /one caller/i,
    'agents/code-implementer.agent.md': /amendment/i,
    'agents/code-simplicity-reviewer.agent.md': /cost removed/i,
    'agents/api-integrator.agent.md': /note persistence/i,
    'skills/api-integration/SKILL.md': /separate effects/i,
    'skills/architect/SKILL.md': /local rename/i,
    'skills/brainstorming/SKILL.md': /available evidence/i,
    'skills/document-review/SKILL.md': /same.context.*independent/i,
    'skills/codebase-context/SKILL.md': /without writing/i,
    'skills/setup-models/SKILL.md': /observed model/i,
    'skills/onboard-repo/SKILL.md': /residual gap/i,
    'skills/triage-issues/SKILL.md': /change the ranking/i,
    'skills/ensure-plan/SKILL.md': /mandatory checks/i,
  };
  for (const [file, rule] of Object.entries(criteria)) assert.match(read(file), rule, file);
});
