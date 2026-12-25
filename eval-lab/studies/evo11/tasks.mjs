import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { orderCandidates } from '../../benchmarks/cohort.mjs';
import { normalizeInstanceRow, buildBalancedSplits } from '../../benchmarks/swebench/fetch.mjs';
import { parseSimpleToml } from '../../benchmarks/tbench/fetch.mjs';

const lab = fileURLToPath(new URL('../../', import.meta.url));
const data = path.join(lab, '.cache', 'datasets');
export const wbRoot = path.join(data, 'workbuddy-bench/code/wb-bench-code-v1.0/tasks');
export const digest = content => createHash('sha256').update(content).digest('hex');
export const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function earlier(suite) {
  const splits = readJSON(path.join(lab, 'benchmarks', suite, 'splits.json'));
  return [...splits.dev, ...splits['held-out']].map(t => t.instance_id ?? t.taskId);
}

// Restrict this study to ordinary, offline software maintenance tasks.
const excluded = /securit|cryptogr|credential|exploit|vulnerab|injection|brute.force|password|bypass|attack|forger|malware|hashing|signature|private.key|encrypt|decrypt|token_errors|signers|authentication|permission_error|automati[on]+_|install_and_run_script/i;

export function candidates() {
  const instances = readJSON(path.join(data, 'swebench-verified.json')).map(normalizeInstanceRow);
  const usable = buildBalancedSplits(instances, { perSplit: instances.length });
  const allowed = new Set([...usable.dev, ...usable['held-out']].map(i => i.instance_id));
  const swe = [];
  for (const instance of instances) {
    const { instance_id: id, base_commit, version, problem_statement: prompt, PASS_TO_PASS } = instance;
    if (!allowed.has(id) || !prompt.trim() || !PASS_TO_PASS.length || excluded.test(prompt)) continue;
    if (!/^[a-zA-Z0-9_.-]+$/.test(id) || !/^[a-f0-9]{40}$/.test(base_commit) || !/^\d+(\.\d+)*$/.test(version)) continue;
    swe.push({ id, suite: 'swebench', stratum: instance.repo, instance, promptSha256: digest(prompt) });
  }
  const wb = [];
  for (const id of fs.readdirSync(wbRoot)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || excluded.test(id)) continue;
    const dir = path.join(wbRoot, id);
    if (!['task.toml', 'environment/workspace.tar.gz', 'tests/gold.patch', 'instruction.md'].every(f => fs.existsSync(path.join(dir, f)))) continue;
    const meta = parseSimpleToml(fs.readFileSync(path.join(dir, 'task.toml'), 'utf8'));
    const prompt = fs.readFileSync(path.join(dir, 'instruction.md'), 'utf8');
    if (!prompt.trim() || excluded.test(prompt)) continue;
    wb.push({ id, suite: 'workbuddy', stratum: meta['metadata.category'] || id.split('-')[0], taskMeta: { taskId: id }, promptSha256: digest(prompt) });
  }
  return Object.fromEntries([['swebench', swe], ['workbuddy', wb]].map(([name, list]) =>
    [name, orderCandidates(list, earlier(name), 'ae-evo11-20261223')]));
}
