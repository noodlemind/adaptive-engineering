import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import YAML from 'yaml';
import { bindPlaybook, caffeinatedPointer } from '../lib/playbook-binding.mjs';
import { runGet } from '../lib/get-cmd.mjs';
import { sessionPath } from '../lib/session.mjs';
import { tempDir } from './helpers/temp.mjs';
import { writeVersionedPlan } from './helpers/cli-fixtures.mjs';

const shouldLoad = [
  ['Resume the accepted feature.', 'feature', 'planned'],
  ['Implement the scoped feature.', 'feature', 'in-progress'],
  ['Address the required review.', 'feature', 'review'],
  ['Repair the reproduced bug.', 'bug-fix', 'in-progress'],
  ['Resume bug review.', 'bug-fix', 'review'],
  ['Apply the accepted refactor.', 'refactor', 'planned'],
  ['Run the bounded performance work.', 'perf', 'in-progress'],
  ['Resume the same accepted procedure.', 'refactor', 'in-progress'],
];
for (const [prompt, playbook, status] of shouldLoad) test(`procedure pointer: ${prompt}`, t => {
  const home = tempDir('caffeinated-home-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const plan = { status, plan_lock: true, fm: { plan_id: randomUUID(), playbook, playbook_binding: bindPlaybook(playbook, { copilotHome: home }) } };
  const pointer = caffeinatedPointer(plan, { copilotHome: home });
  assert.equal(pointer.id, 'caffeinated');
  assert.ok(pointer.path.endsWith(path.join('skills', 'caffeinated', 'SKILL.md')));
  assert.match(fs.readFileSync(pointer.path, 'utf8'), /todo sync/);
});

const shouldNotLoad = [
  ['Answer a quick question.', null],
  ['Investigate without edits.', 'investigation'],
  ['Clarify high uncertainty.', 'needs-info'],
  ['Finish a completed task.', 'done'],
  ['Draft an unaccepted plan.', 'open'],
  ['Resolve a hard prerequisite.', 'blocked-capability'],
  ['Use an unbound recommendation.', 'unbound'],
  ['Use an unlocked procedure.', 'unlocked'],
];
for (const [prompt, state] of shouldNotLoad) test(`no procedure pointer: ${prompt}`, t => {
  const home = tempDir('caffeinated-no-load-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const plan = state === null ? null : { status: ['unbound', 'unlocked', 'investigation'].includes(state) ? 'in-progress' : state, plan_lock: state !== 'unlocked', fm: { plan_id: randomUUID(), playbook: state === 'investigation' ? state : 'feature' } };
  if (plan && state !== 'unbound') plan.fm.playbook_binding = bindPlaybook(plan.fm.playbook, { copilotHome: home });
  assert.equal(caffeinatedPointer(plan, { copilotHome: home }), null);
});

test('changed accepted playbook content cannot activate the internal procedure', t => {
  const home = tempDir('caffeinated-drift-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = path.join(home, 'skills/references/playbooks/feature.md');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, '# Feature\n\n1. Read behavior.\n');
  const plan = { status: 'in-progress', plan_lock: true, fm: { plan_id: randomUUID(), playbook: 'feature', playbook_binding: bindPlaybook('feature', { copilotHome: home }) } };
  fs.appendFileSync(source, '2. Accepted amendment required.\n');
  assert.equal(caffeinatedPointer(plan, { copilotHome: home }), null);
});


test('core governed skills fit an untruncated get read', t => {
  const workspace = tempDir('caffeinated-complete-workspace-'), home = tempDir('caffeinated-complete-home-'), copilotHome = tempDir('caffeinated-complete-copilot-');
  t.after(() => { for (const dir of [workspace, home, copilotHome]) fs.rmSync(dir, { recursive: true, force: true }); });
  for (const name of ['caffeinated', 'create-primitive']) {
    const read = runGet({ workspace, copilotHome, home, flags: { path: `skills/${name}/SKILL.md`, lines: 500, maxBytes: 20000 } });
    assert.equal(read.truncated, false, `${name} needs a complete visible read`);
  }
});

test('explicit plan selection loads one procedure without arming a query', t => {
  const workspace = tempDir('caffeinated-orient-'), home = tempDir('caffeinated-orient-home-'), copilotHome = tempDir('caffeinated-orient-copilot-');
  t.after(() => { for (const dir of [workspace, home, copilotHome]) fs.rmSync(dir, { recursive: true, force: true }); });
  const rel = writeVersionedPlan(workspace), full = path.join(workspace, rel);
  const text = fs.readFileSync(full, 'utf8'), parts = text.split('---'), fm = YAML.parse(parts[1]);
  fm.plan_id = randomUUID();
  fm.playbook = 'feature';
  fm.playbook_binding = bindPlaybook('feature', { copilotHome });
  fs.writeFileSync(full, `---\n${YAML.stringify(fm)}---${parts.slice(2).join('---')}`);
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../bin/ae.mjs'), 'orient', '--read', '--plan', rel, '--workspace', workspace, '--harness-home', home, '--copilot-home', copilotHome, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.skills.filter(skill => skill.id === 'caffeinated').length, 1);
  assert.equal(fs.existsSync(sessionPath(workspace, { home })), false, 'plan path is not a query');
});
