import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBlock } from '../run.mjs';
import { makeBlocks, authenticate, verifyInputs } from '../protocol.mjs';
import { digest } from '../tasks.mjs';

const tasks = Array.from({ length: 24 }, (_, index) => ({
  id: String(index), suite: index % 2 ? 'workbuddy' : 'swebench', promptSha256: digest(String(index)),
}));
const counts = list => [...new Map(list.map(k => [k, list.filter(item => k === item).length])).values()];

test('retry setup only, keep the attempted result and delete only the temporary image', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-study-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = tasks[0];
  let deleted = 0, forks = 0;
  const fork = async () => {
    if (++forks === 1) throw Error('setup');
    return { base: 'rev', tree: 'tree', dependencies: 'deps', policy: 'policy',
      snapshot: { snapshotId: 'temporary', delete: async () => deleted++ } };
  };
  const seen = [];
  const attempt = async ({ arm, dir, bundle }) => {
    fs.mkdirSync(dir);
    seen.push(arm);
    if (seen.length === 1) throw Error('before host');
    fs.writeFileSync(path.join(dir, 'host.json'), '{}');
    if (arm === 'candidate') {
      assert.equal(bundle, 'new');
      throw Error('after host');
    }
    const result = { arm, id: task.id, promptSha256: task.promptSha256, status: 'ok', tokens: { total: 100 } };
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
    return result;
  };
  const options = { root, task, order: ['bare', 'candidate'], bundles: { candidate: 'new' },
    protocol: { snapshotId: 'original', limits: {} }, fork, attempt };
  await assert.rejects(runBlock(options), /after host/);
  assert.equal(deleted, 1);
  await assert.rejects(runBlock(options), /already started/);
  assert.deepEqual(seen, ['bare', 'bare', 'candidate']);
  assert.equal(forks - 1, deleted);
});

test('every arm appears equally often in every position within each suite, repeats are separate', () => {
  const blocks = makeBlocks(tasks);
  assert.equal(blocks.length, tasks.length);
  for (const suite of ['swebench', 'workbuddy']) {
    const rows = blocks.filter(b => b.suite === suite);
    assert.equal(rows.filter(b => b.order.at(-1) === 'repeat').length, 2);
    for (const row of rows) assert.deepEqual(row.order.slice(0, 4).toSorted(), ['bare', 'candidate', 'check', 'previous']);
    for (const i of [0, 1, 2, 3]) assert.deepEqual(counts(rows.map(row => row.order[i])), [3, 3, 3, 3]);
    const adjacent = rows.flatMap(({ order }) => [1, 2, 3].map(i => order[i - 1] + '/' + order[i]));
    assert.deepEqual(counts(adjacent), Array(12).fill(3));
  }
  assert.throws(() => makeBlocks([...tasks, tasks[0]]), /duplicate/i);
  assert.throws(() => makeBlocks(tasks.map(t => ({ ...t, promptSha256: digest('same') }))), /duplicate/i);
});

test('refuse unfrozen code, study settings, grader, task order or package content before a request', () => {
  const original = '{"model":"a"}';
  assert.deepEqual(authenticate(original, digest(original)), { model: 'a' });
  assert.throws(() => authenticate('{"model":"b"}', digest(original)), /manifest/i);
  const manifest = { inputs: { code: 'abc', blocks: tasks, candidate: 'a', previous: 'b' } };
  verifyInputs(manifest, manifest.inputs);
  for (const override of [{ code: 'xyz' }, { blocks: tasks.toReversed() }, { candidate: 'b' }, { previous: 'c' }]) {
    assert.throws(() => verifyInputs(manifest, { ...manifest.inputs, ...override }), /inputs/i);
  }
});
