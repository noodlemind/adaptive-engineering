import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packAeTarball } from '../../docker/run-container.mjs';
import { inputs } from './protocol.mjs';
import { selection } from './study.mjs';
import { digest, readJSON } from './tasks.mjs';

const [directory, pin, previous] = process.argv.slice(2);
if (!directory || !pin || !previous) throw new Error('Usage: freeze.mjs <study directory> <baseline pin.json> <baseline archive>');
const study = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = path.resolve(study, '../../..');
const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'packages/ae', 'eval-lab')) throw new Error('Commit study and product before freezing');
const baseline = readJSON(pin);
const root = path.resolve(directory);
if (['attempts', 'protocol.json', 'candidate.tgz', 'previous.tgz'].some(name => fs.existsSync(path.join(root, name)))) {
  throw new Error('Refusing to replace a frozen study');
}
const perSuite = 12;
const tasks = selection(root, perSuite);
if (tasks.some(task => task.qualified.snapshotId !== baseline.snapshotId)) throw new Error('Oracle image mismatch');
const packed = packAeTarball({ repoRoot, cacheDir: root });
const bundles = { candidate: fs.readFileSync(packed.tgzPath), previous: fs.readFileSync(previous) };
if (digest(bundles.previous) !== baseline.sha256 || digest(bundles.candidate) === baseline.sha256) throw new Error('Invalid baseline');
const manifest = {
  version: 1, frozenAt: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), baselineCommit: baseline.head,
  snapshotId: baseline.snapshotId, perSuite, candidateMode: 'direct',
  runtime: {
    node: process.version, pi: readJSON(path.join(study, 'node_modules/@earendil-works/pi-coding-agent/package.json')).version,
    sandbox: readJSON(path.resolve(study, '../../node_modules/@vercel/sandbox/package.json')).version,
    provider: 'github-copilot', reasoning: 'low', modelVersion: 'alias only',
  },
  limits: { model: 'gpt-6-luna', maxTurns: 32, maxTokens: 300000, maxSeconds: 300 },
  primary: ['candidate', 'bare'], secondary: ['previous', 'check'], calibration: 'repeat',
  metric: 'Unchanged task prompt. One nonempty patch. All independent tests pass within the declared budget. No best of N.',
  promotion: { minimumGain: 0.10, minimumPairedLowerBoundExclusive: 0, maxExactTwoSidedP: 0.05,
    maxNewRegressions: 0, minValidatedWorkflow: 0.95, maxAggregateTokenRatio: 1.15, maxMedianDurationRatio: 1.15,
    requireCompletePairs: true },
  faultPolicy: 'Up to 3 pre-host setup attempts. Once the host is provisioned never rerun the solver. Count all failures and report missing data.',
  inputs: inputs(tasks, bundles),
};
for (const [arm, bytes] of Object.entries(bundles)) fs.writeFileSync(path.join(root, arm + '.tgz'), bytes, { flag: 'wx', mode: 0o600 });
const bytes = JSON.stringify(manifest, null, 2) + '\n';
fs.writeFileSync(path.join(root, 'protocol.json'), bytes, { flag: 'wx', mode: 0o600 });
console.log(digest(bytes));
