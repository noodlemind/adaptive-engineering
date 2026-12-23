import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { armOrder, trialPrompt } from './study.mjs';
import { digest, wbRoot } from './tasks.mjs';

const lab = fileURLToPath(new URL('../../', import.meta.url));
const arms = ['bare', 'previous', 'check', 'candidate'];
const implementation = [
  'benchmarks/arms.mjs', 'benchmarks/cohort.mjs', 'benchmarks/swebench/fetch.mjs',
  'benchmarks/swebench/run.mjs', 'benchmarks/swebench/repo-env.mjs', 'benchmarks/workbuddy/run.mjs',
  'benchmarks/tbench/fetch.mjs', 'drivers/delivery-receipt.mjs', 'drivers/pi.mjs', 'deliver/scorer.mjs',
  'docker/run-container.mjs', 'sandbox/vercel-sandbox.mjs', 'package-lock.json',
  ...['fork.mjs', 'guest.mjs', 'observe.mjs', 'protocol.mjs', 'qualify.mjs', 'run.mjs', 'runtime.mjs',
    'study.mjs', 'tasks.mjs', 'trial.mjs', 'vercel.mjs', 'package-lock.json'].map(file => 'studies/evo11/' + file),
];

function filesDigest(dir, files) {
  return digest(JSON.stringify(files.map(file => [file, digest(fs.readFileSync(path.join(dir, file)))])));
}

export function makeBlocks(tasks) {
  const unique = key => new Set(tasks.map(t => t[key])).size === tasks.length;
  if (!unique('id') || !unique('promptSha256')) throw new Error('Duplicate task or prompt');
  const positions = new Map();
  return tasks.map(({ id, suite, promptSha256 }) => {
    const index = positions.get(suite) ?? 0;
    const order = armOrder(arms, index + (suite === 'workbuddy' ? 2 : 0));
    if ([0, 6].includes(index)) order.push('repeat');
    positions.set(suite, index + 1);
    return { id, suite, promptSha256, order };
  });
}

function source(task) {
  trialPrompt(task);
  if (task.instance) {
    const i = task.instance;
    return digest(JSON.stringify([i.base_commit, i.version, i.repo, i.test_patch, i.FAIL_TO_PASS, i.PASS_TO_PASS, i.patch]));
  }
  const dir = path.join(wbRoot, task.id);
  const files = ['task.toml', 'environment/workspace.tar.gz', 'environment/Dockerfile'];
  for (const rel of fs.readdirSync(path.join(dir, 'tests'), { recursive: true }).sort()) {
    if (fs.statSync(path.join(dir, 'tests', rel)).isFile()) files.push('tests/' + rel);
  }
  return filesDigest(dir, files);
}

export function inputs(tasks, bundles) {
  const blocks = makeBlocks(tasks).map((block, i) => {
    const task = tasks[i];
    const q = task.qualified;
    const control = task.instance
      ? { baseF2p: q.baseF2p, baseP2p: q.baseP2p, goldF2p: q.goldF2p, goldP2p: q.goldP2p }
      : { basePassed: q.basePassed, baseTotal: q.baseTotal, goldPassed: q.goldPassed, goldTotal: q.goldTotal };
    return { ...block, rank: q.rank, stratum: task.stratum, source: source(task), control };
  });
  return { code: filesDigest(lab, implementation), candidate: digest(bundles.candidate), previous: digest(bundles.previous), blocks };
}

export function authenticate(bytes, expected) {
  if (digest(bytes) !== expected) throw new Error('Protocol manifest hash mismatch');
  return JSON.parse(bytes);
}

export function verifyInputs(manifest, current) {
  if (!isDeepStrictEqual(manifest.inputs, current)) throw new Error('Study inputs changed');
}
