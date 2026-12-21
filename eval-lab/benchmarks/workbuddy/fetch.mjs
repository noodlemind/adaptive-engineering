#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSimpleToml } from '../tbench/fetch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultTasksRoot = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'workbuddy-bench', 'code', 'wb-bench-code-v1.0', 'tasks');
const defaultSplitsPath = path.join(__dirname, 'splits.json');

export function buildWorkbuddySplits(tasks, { perSplit = 15 } = {}) {
  const sorted = [...tasks].sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  const buckets = new Map();
  for (const t of sorted) {
    const key = t.category || 'general';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }
  const cats = [...buckets.keys()].sort();
  const interleaved = [];
  let round = 0;
  let more = true;
  while (more) {
    more = false;
    for (const c of cats) {
      const list = buckets.get(c);
      if (round < list.length) { interleaved.push(list[round]); more = true; }
    }
    round++;
  }
  const dev = [];
  const heldOut = [];
  for (let i = 0; i < interleaved.length && (dev.length < perSplit || heldOut.length < perSplit); i++) {
    const t = interleaved[i];
    if (i % 2 === 0 && dev.length < perSplit) dev.push({ ...t, split: 'dev' });
    else if (heldOut.length < perSplit) heldOut.push({ ...t, split: 'held-out' });
    else if (dev.length < perSplit) dev.push({ ...t, split: 'dev' });
  }
  return {
    schema: 'ae-workbuddy-code-splits-v1',
    dataset: 'tencent/workbuddy-bench (wb-bench-code-v1.0)',
    createdAt: new Date().toISOString(),
    totalDiscovered: sorted.length,
    dev,
    'held-out': heldOut,
  };
}

function main() {
  if (!fs.existsSync(defaultTasksRoot)) {
    throw new Error(`WorkBuddy-Bench code tasks not found at ${defaultTasksRoot}. Download wb-bench-code-v1.0.tar.gz from huggingface.co/datasets/tencent/workbuddy-bench first.`);
  }
  const perSplitArg = process.argv.indexOf('--per-split');
  const perSplit = perSplitArg >= 0 ? Number(process.argv[perSplitArg + 1]) : 15;
  const tasks = [];
  for (const e of fs.readdirSync(defaultTasksRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const taskDir = path.join(defaultTasksRoot, e.name);
    const tomlPath = path.join(taskDir, 'task.toml');
    const wsArchive = path.join(taskDir, 'environment', 'workspace.tar.gz');
    if (!fs.existsSync(tomlPath) || !fs.existsSync(wsArchive)) continue;
    const toml = parseSimpleToml(fs.readFileSync(tomlPath, 'utf8'));
    tasks.push({
      taskId: e.name,
      category: toml['metadata.category'] || 'unknown',
      difficulty: toml['metadata.difficulty'] || 'unknown',
      repo: toml['metadata.repo'] || null,
      complexity: toml['metadata.complexity'] || null,
      workspaceBytes: fs.statSync(wsArchive).size,
    });
  }
  const splits = buildWorkbuddySplits(tasks, { perSplit });
  fs.mkdirSync(path.dirname(defaultSplitsPath), { recursive: true });
  fs.writeFileSync(defaultSplitsPath, JSON.stringify(splits, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ totalDiscovered: tasks.length, devCount: splits.dev.length, heldOutCount: splits['held-out'].length, splitsPath: defaultSplitsPath }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
