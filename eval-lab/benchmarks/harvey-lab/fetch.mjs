#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultTasksRoot = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'harvey-labs', 'tasks');
const defaultSplitsPath = path.join(__dirname, 'splits.json');

function findTaskJsonFiles(rootDir) {
  const found = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name === 'task.json') found.push(full);
    }
  };
  walk(rootDir);
  return found.sort();
}

export function buildBalancedLabSplits(tasks, { perSplit = 12 } = {}) {
  const sorted = [...tasks].sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  const buckets = new Map();
  for (const t of sorted) {
    if (!buckets.has(t.practiceArea)) buckets.set(t.practiceArea, []);
    buckets.get(t.practiceArea).push(t);
  }
  const areas = [...buckets.keys()].sort();
  const interleaved = [];
  let round = 0;
  let more = true;
  while (more) {
    more = false;
    for (const area of areas) {
      const list = buckets.get(area);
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
    schema: 'ae-harvey-lab-splits-v1',
    dataset: 'harveyai/harvey-labs',
    createdAt: new Date().toISOString(),
    totalDiscovered: sorted.length,
    dev,
    'held-out': heldOut,
  };
}

function main() {
  if (!fs.existsSync(defaultTasksRoot)) {
    throw new Error(`harvey-labs not found at ${defaultTasksRoot}. Clone https://github.com/harveyai/harvey-labs.git first.`);
  }
  const perSplitArg = process.argv.indexOf('--per-split');
  const perSplit = perSplitArg >= 0 ? Number(process.argv[perSplitArg + 1]) : 12;

  const files = findTaskJsonFiles(defaultTasksRoot);
  const discovered = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const taskDir = path.dirname(file);
      const relDir = path.relative(defaultTasksRoot, taskDir).replace(/\\/g, '/');
      const docsDir = path.join(taskDir, 'documents');
      if (!fs.existsSync(docsDir) || !Array.isArray(raw.criteria) || raw.criteria.length === 0) continue;
      discovered.push({
        taskId: relDir.replace(/\//g, '__'),
        relDir,
        practiceArea: relDir.split('/')[0],
        workType: raw.work_type || 'unknown',
        criteriaCount: raw.criteria.length,
        deliverables: Object.keys(raw.deliverables || {}),
      });
    } catch { /* skip malformed task.json */ }
  }

  const splits = buildBalancedLabSplits(discovered, { perSplit });
  fs.mkdirSync(path.dirname(defaultSplitsPath), { recursive: true });
  fs.writeFileSync(defaultSplitsPath, JSON.stringify(splits, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({
    totalDiscovered: discovered.length,
    devCount: splits.dev.length,
    heldOutCount: splits['held-out'].length,
    splitsPath: defaultSplitsPath,
    devPracticeAreas: [...new Set(splits.dev.map(t => t.practiceArea))],
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
