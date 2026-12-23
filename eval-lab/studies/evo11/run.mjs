import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { redactSecrets } from '../../docker/run-container.mjs';
import { forkTask } from './fork.mjs';
import { authenticate, inputs, verifyInputs } from './protocol.mjs';
import { selection } from './study.mjs';
import { readJSON, digest } from './tasks.mjs';
import { trial } from './trial.mjs';

const maxSetupAttempts = 3;
const report = error => redactSecrets(String(error.message)).slice(-500);
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

async function retrySetup(dir, name, operation) {
  const host = path.join(dir, name, 'host.json');
  if (fs.existsSync(host)) throw new Error('Host already started for ' + name);
  for (let index = 1; index <= maxSetupAttempts; index++) {
    const log = path.join(dir, name + '-error-' + index + '.json');
    if (fs.existsSync(log)) continue;
    try {
      return await operation();
    } catch (error) {
      const started = fs.existsSync(host);
      write(log, { started, error: report(error) });
      if (started || index === maxSetupAttempts) throw error;
      if (name !== 'fork' && fs.existsSync(path.join(dir, name))) {
        fs.renameSync(path.join(dir, name), path.join(dir, name + '-setup-' + index));
      }
    }
  }
  throw new Error('Exhausted setup attempts for ' + name);
}

export async function runBlock({ root, task, order, protocol, bundles, fork = forkTask, attempt = trial }) {
  const dir = path.join(root, 'attempts', task.id);
  fs.mkdirSync(dir, { recursive: true });
  const remaining = order.filter(arm => {
    const result = path.join(dir, arm, 'result.json');
    if (!fs.existsSync(result)) {
      if (fs.existsSync(path.join(dir, arm, 'host.json'))) throw new Error('Host already started for ' + arm);
      return true;
    }
    const prior = readJSON(result);
    if (prior.id !== task.id || prior.arm !== arm || prior.promptSha256 !== task.promptSha256) throw new Error('Mismatched prior attempt');
    return false;
  });
  if (!remaining.length) return;
  const image = await retrySetup(dir, 'fork', () => fork(task, protocol.snapshotId));
  if (!image.snapshot.snapshotId || image.snapshot.snapshotId === protocol.snapshotId) throw new Error('Expected a fresh child image');
  try {
    const binding = { base: image.base, tree: image.tree, dependencies: image.dependencies, policy: digest(image.policy) };
    const pinned = path.join(dir, 'binding.json');
    if (!fs.existsSync(pinned)) write(pinned, binding);
    if (!isDeepStrictEqual(readJSON(pinned), binding)) throw new Error('Task image changed during recovery');
    for (const arm of remaining) {
      const result = await retrySetup(dir, arm, () => attempt({
        image, task, arm, candidateMode: protocol.candidateMode, bundle: bundles[arm], limits: protocol.limits,
        dir: path.join(dir, arm),
      }));
      console.log(new Date().toISOString(), task.id, arm, result.status, result.turns, result.tokens.total);
      if (result.status === 'provider-error') throw new Error('Inspect provider or missing usage before continuing');
    }
  } finally {
    await image.snapshot.delete();
  }
}

async function main() {
  const [directory, expected, parallel = '2'] = process.argv.slice(2);
  if (!directory || !/^[a-f0-9]{64}$/.test(expected) || !/^[1-3]$/.test(parallel)) {
    throw new Error('Usage: run.mjs <study directory> <frozen SHA-256> [concurrency 1-3]');
  }
  const root = path.resolve(directory);
  const protocol = authenticate(fs.readFileSync(path.join(root, 'protocol.json')), expected);
  const tasks = selection(root, protocol.perSuite);
  const bundles = Object.fromEntries(['candidate', 'previous'].map(arm => [arm, fs.readFileSync(path.join(root, arm + '.tgz'))]));
  verifyInputs(protocol, inputs(tasks, bundles));
  const jobs = tasks.map((task, index) => ({ task, order: protocol.inputs.blocks[index].order }));
  let failure;
  async function worker() {
    while (!failure && jobs.length) {
      const job = jobs.shift();
      try {
        await runBlock({ root, protocol, bundles, ...job });
      } catch (error) {
        failure = new Error(job.task.id + ': ' + report(error));
        console.error(failure.message);
      }
    }
  }
  await Promise.all(Array.from({ length: Number(parallel) }, worker));
  if (failure) throw failure;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
