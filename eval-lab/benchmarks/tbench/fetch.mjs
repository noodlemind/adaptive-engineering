#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultDatasetDir = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'terminal-bench-2');
const defaultSplitsPath = path.join(__dirname, 'splits.json');

const UNSUPPORTED_NAME_RE = /qemu|windows|cuda|nvidia|torch|pytorch|gpu|doom|mips|ocaml|cobol|pov-ray|caffe|stan|mjcf|sam-cell|video-processing|extract-moves|protein-assembly|compile-compcert|install-windows/i;
const UNSUPPORTED_DOCKER_RE = /docker-compose|nvidia|cuda|systemd|systemctl|qemu|wine|apt-get install[^\n]*(?:gcc|g\+\+|rustc|cargo|texlive|latex|ffmpeg|opencv|blender)/i;
const PREFERRED_CATEGORIES = new Set(['software-engineering', 'security', 'data-processing', 'debugging', 'system-administration', 'file-operations', 'data-querying', 'mathematics']);

export function parseSimpleToml(text) {
  const out = {};
  let section = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else if (/^-?\d+(\.\d+)?$/.test(val)) {
      val = Number(val);
    } else if (val === 'true' || val === 'false') {
      val = val === 'true';
    }
    const key = section ? `${section}.${kv[1]}` : kv[1];
    out[key] = val;
  }
  return out;
}

export function parseDockerfile(dockerfileText) {
  const lines = String(dockerfileText || '').replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const steps = [];
  let baseImage = '';
  let workdir = '/app';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Z]+)\s+([\s\S]+)$/);
    if (!m) continue;
    const [, instr, arg] = m;
    if (instr === 'FROM') {
      baseImage = arg.trim().split(/\s+/)[0];
    } else if (instr === 'WORKDIR') {
      const next = arg.trim();
      workdir = next.startsWith('/') ? next : path.posix.join(workdir, next);
      steps.push({ type: 'workdir', value: workdir });
    } else if (instr === 'ENV') {
      steps.push({ type: 'env', value: arg.trim() });
    } else if (instr === 'COPY') {
      const parts = arg.trim().split(/\s+/).filter(p => !p.startsWith('--'));
      if (parts.length >= 2) {
        const dest = parts[parts.length - 1];
        const srcs = parts.slice(0, -1);
        steps.push({ type: 'copy', srcs, dest, workdir });
      }
    } else if (instr === 'RUN') {
      steps.push({ type: 'run', value: arg.trim(), workdir });
    }
  }
  return { baseImage, finalWorkdir: workdir, steps };
}

export function isSandboxCompatible({ taskId, toml, dockerfile, taskDir }) {
  if (!taskDir) return { ok: false, reason: 'missing-dir' };
  if (!fs.existsSync(path.join(taskDir, 'instruction.md'))) return { ok: false, reason: 'missing-instruction' };
  if (!fs.existsSync(path.join(taskDir, 'tests', 'test.sh'))) return { ok: false, reason: 'missing-test-sh' };
  if (!fs.existsSync(path.join(taskDir, 'solution', 'solve.sh'))) return { ok: false, reason: 'missing-solve-sh' };
  if (fs.existsSync(path.join(taskDir, 'environment', 'docker-compose.yaml')) || fs.existsSync(path.join(taskDir, 'environment', 'docker-compose.yml'))) {
    return { ok: false, reason: 'docker-compose' };
  }
  if ((toml['environment.gpus'] ?? 0) > 0) return { ok: false, reason: 'requires-gpu' };
  if ((toml['environment.memory_mb'] ?? 0) > 4096) return { ok: false, reason: 'high-memory' };
  if (UNSUPPORTED_NAME_RE.test(taskId)) return { ok: false, reason: 'heavy-domain' };
  if (UNSUPPORTED_DOCKER_RE.test(dockerfile)) return { ok: false, reason: 'heavy-docker-dep' };
  const parsed = parseDockerfile(dockerfile);
  if (parsed.baseImage && !/python|debian|ubuntu|alpine|node|slim|bookworm|bullseye/i.test(parsed.baseImage)) {
    return { ok: false, reason: `unsupported-base:${parsed.baseImage}` };
  }
  return { ok: true, reason: null, baseImage: parsed.baseImage, finalWorkdir: parsed.finalWorkdir };
}

export function buildTbenchSplits(tasks, { perSplit = 15 } = {}) {
  const rank = t => (PREFERRED_CATEGORIES.has(t.category) ? 0 : 1);
  const sorted = [...tasks].sort((a, b) => rank(a) - rank(b) || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  const dev = [];
  const heldOut = [];
  for (let i = 0; i < sorted.length && (dev.length < perSplit || heldOut.length < perSplit); i++) {
    const t = sorted[i];
    if (i % 2 === 0 && dev.length < perSplit) dev.push({ ...t, split: 'dev' });
    else if (heldOut.length < perSplit) heldOut.push({ ...t, split: 'held-out' });
    else if (dev.length < perSplit) dev.push({ ...t, split: 'dev' });
  }
  return {
    schema: 'ae-tbench-splits-v1',
    dataset: 'harbor-framework/terminal-bench-2',
    createdAt: new Date().toISOString(),
    dev,
    'held-out': heldOut,
  };
}

function main() {
  if (!fs.existsSync(defaultDatasetDir)) {
    throw new Error(`Terminal-Bench 2.0 repo not found at ${defaultDatasetDir}. Clone harbor-framework/terminal-bench-2 there first.`);
  }
  const perSplitArg = process.argv.indexOf('--per-split');
  const perSplit = perSplitArg >= 0 ? Number(process.argv[perSplitArg + 1]) : 15;

  const entries = fs.readdirSync(defaultDatasetDir, { withFileTypes: true });
  const compatible = [];
  const skipped = {};
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const taskDir = path.join(defaultDatasetDir, e.name);
    const tomlPath = path.join(taskDir, 'task.toml');
    const dockerPath = path.join(taskDir, 'environment', 'Dockerfile');
    if (!fs.existsSync(tomlPath) || !fs.existsSync(dockerPath)) continue;
    const toml = parseSimpleToml(fs.readFileSync(tomlPath, 'utf8'));
    const dockerfile = fs.readFileSync(dockerPath, 'utf8');
    const check = isSandboxCompatible({ taskId: e.name, toml, dockerfile, taskDir });
    if (!check.ok) {
      skipped[check.reason] = (skipped[check.reason] || 0) + 1;
      continue;
    }
    compatible.push({
      taskId: e.name,
      difficulty: toml['metadata.difficulty'] || 'unknown',
      category: toml['metadata.category'] || 'unknown',
      baseImage: check.baseImage,
      finalWorkdir: check.finalWorkdir,
    });
  }

  const splits = buildTbenchSplits(compatible, { perSplit });
  fs.mkdirSync(path.dirname(defaultSplitsPath), { recursive: true });
  fs.writeFileSync(defaultSplitsPath, JSON.stringify(splits, null, 2) + '\n', 'utf8');

  console.log(JSON.stringify({
    datasetDir: defaultDatasetDir,
    compatibleCount: compatible.length,
    devCount: splits.dev.length,
    heldOutCount: splits['held-out'].length,
    skippedReasons: skipped,
    devTasks: splits.dev.map(t => `${t.taskId} (${t.difficulty}/${t.category})`),
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
