import fs from 'node:fs';
import path from 'node:path';
import { runSingleInstance } from '../../benchmarks/swebench/run.mjs';
import { runSingleWorkbuddyTask } from '../../benchmarks/workbuddy/run.mjs';
import { candidates, readJSON } from './tasks.mjs';

const [directory, snapshotId, size = '12', parallel = '3'] = process.argv.slice(2);
if (!directory || !snapshotId || !/^[1-9]\d*$/.test(size) || !/^[1-6]$/.test(parallel)) {
  throw new Error('Usage: qualify.mjs <new study directory> <snapshot ID> [size per group] [concurrency 1-6]');
}
const opts = { verifyOracle: true, maxSeconds: 300, maxPassToPass: Number.MAX_SAFE_INTEGER };
const armDef = { id: 'oracle', attach: null };
const out = path.resolve(directory, 'qualification');
fs.mkdirSync(out, { recursive: true });
const queues = Object.values(candidates());
const jobs = queues.flatMap(queue => queue.map((task, i) => ({ task, i }))).sort((a, b) => a.i - b.i);
const qualified = new Map();
async function worker() {
  while (jobs.length) {
    const { task, i } = jobs.shift();
    const { id, suite, promptSha256 } = task;
    if (i >= Number(size) * 3 || (qualified.get(suite) ?? 0) >= Number(size)) continue;
    const trialDir = path.join(out, id);
    const result = path.join(trialDir, 'result.json');
    fs.mkdirSync(trialDir, { recursive: true });
    let record;
    if (fs.existsSync(result)) {
      record = readJSON(result);
      if (record.promptSha256 !== promptSha256 || record.snapshotId !== snapshotId) throw new Error('Changed source for ' + id);
    } else {
      const run = suite === 'swebench' ? runSingleInstance : runSingleWorkbuddyTask;
      const data = await run({ ...task, armDef, snapshotId, opts, trialDir });
      record = { id, suite, rank: i + 1, promptSha256, snapshotId, ...data };
      fs.writeFileSync(result, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    }
    if (record.status === 'oracle-ok') qualified.set(suite, (qualified.get(suite) ?? 0) + 1);
    console.log(suite, i + 1, id, record.status, qualified.get(suite) ?? 0);
  }
}
await Promise.all(Array.from({ length: Number(parallel) }, worker));
