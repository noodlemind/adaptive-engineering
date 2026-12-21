#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREFERRED_REPOS, getRepoEnv } from './repo-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const defaultCachePath = path.join(repoRoot, 'eval-lab', '.cache', 'datasets', 'swebench-verified.json');
const defaultSplitsPath = path.join(__dirname, 'splits.json');

function parseArgs(argv) {
  const opts = {
    perSplit: 20,
    repos: PREFERRED_REPOS,
    refresh: false,
    maxRows: 500,
    outCache: defaultCachePath,
    outSplits: defaultSplitsPath,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--refresh') { opts.refresh = true; continue; }
    if (a === '--per-split') { opts.perSplit = Number(argv[++i]); continue; }
    if (a === '--max-rows') { opts.maxRows = Number(argv[++i]); continue; }
    if (a === '--repos') { opts.repos = argv[++i].split(',').map(s => s.trim()).filter(Boolean); continue; }
    throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

export function normalizeInstanceRow(raw) {
  const row = raw?.row || raw;
  const parseList = val => {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch { return []; }
    }
    return [];
  };
  return {
    instance_id: row.instance_id,
    repo: row.repo,
    base_commit: row.base_commit,
    version: row.version || null,
    problem_statement: row.problem_statement || '',
    hints_text: row.hints_text || '',
    patch: row.patch || '',
    test_patch: row.test_patch || '',
    FAIL_TO_PASS: parseList(row.FAIL_TO_PASS),
    PASS_TO_PASS: parseList(row.PASS_TO_PASS),
  };
}

function versionAtLeast(actual, minimum) {
  if (!minimum) return true;
  if (!actual) return false;
  const a = String(actual).split('.').map(Number);
  const b = String(minimum).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

export function buildBalancedSplits(rows, { repos = PREFERRED_REPOS, perSplit = 20 } = {}) {
  const allowed = new Set(repos);
  const filtered = rows
    .filter(r => {
      if (!allowed.has(r.repo) || !r.instance_id || !r.base_commit || !r.FAIL_TO_PASS?.length || !r.patch || !r.test_patch) return false;
      const minVer = getRepoEnv(r.repo).minVersion;
      if (minVer && !versionAtLeast(r.version, minVer)) return false;
      return true;
    })
    .sort((a, b) => (a.instance_id < b.instance_id ? -1 : a.instance_id > b.instance_id ? 1 : 0));

  // Round-robin across repos so both splits have broad repository diversity, with zero instance overlap.
  const buckets = new Map();
  for (const r of filtered) {
    if (!buckets.has(r.repo)) buckets.set(r.repo, []);
    buckets.get(r.repo).push(r);
  }
  const repoOrder = [...buckets.keys()].sort();
  const interleaved = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const repo of repoOrder) {
      const list = buckets.get(repo);
      if (round < list.length) {
        interleaved.push(list[round]);
        added = true;
      }
    }
    round++;
  }

  const dev = [];
  const heldOut = [];
  for (let i = 0; i < interleaved.length && (dev.length < perSplit || heldOut.length < perSplit); i++) {
    const r = interleaved[i];
    const meta = {
      instance_id: r.instance_id,
      repo: r.repo,
      base_commit: r.base_commit,
      version: r.version,
      failToPassCount: r.FAIL_TO_PASS.length,
      passToPassCount: r.PASS_TO_PASS.length,
    };
    if (i % 2 === 0 && dev.length < perSplit) dev.push({ ...meta, split: 'dev' });
    else if (heldOut.length < perSplit) heldOut.push({ ...meta, split: 'held-out' });
    else if (dev.length < perSplit) dev.push({ ...meta, split: 'dev' });
  }
  return {
    schema: 'ae-swebench-splits-v1',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    createdAt: new Date().toISOString(),
    dev,
    'held-out': heldOut,
  };
}

async function fetchDatasetRows(maxRows = 500) {
  const rows = [];
  const pageSize = 100;
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const length = Math.min(pageSize, maxRows - offset);
    const url = `https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Verified&config=default&split=test&offset=${offset}&length=${length}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) {
      throw new Error(`HuggingFace Datasets API failed (${res.status}) at offset=${offset}: ${await res.text()}`);
    }
    const json = await res.json();
    const page = (json.rows || []).map(normalizeInstanceRow);
    if (page.length === 0) break;
    rows.push(...page);
    if (page.length < length) break;
  }
  return rows;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rows;
  if (!opts.refresh && fs.existsSync(opts.outCache)) {
    rows = JSON.parse(fs.readFileSync(opts.outCache, 'utf8'));
  } else {
    rows = await fetchDatasetRows(opts.maxRows);
    fs.mkdirSync(path.dirname(opts.outCache), { recursive: true });
    fs.writeFileSync(opts.outCache, JSON.stringify(rows, null, 2), 'utf8');
  }

  const splits = buildBalancedSplits(rows, { repos: opts.repos, perSplit: opts.perSplit });
  fs.mkdirSync(path.dirname(opts.outSplits), { recursive: true });
  fs.writeFileSync(opts.outSplits, JSON.stringify(splits, null, 2) + '\n', 'utf8');

  const countByRepo = list => list.reduce((acc, r) => { acc[r.repo] = (acc[r.repo] || 0) + 1; return acc; }, {});
  console.log(JSON.stringify({
    cachedRows: rows.length,
    cachePath: opts.outCache,
    splitsPath: opts.outSplits,
    devCount: splits.dev.length,
    heldOutCount: splits['held-out'].length,
    devByRepo: countByRepo(splits.dev),
    heldOutByRepo: countByRepo(splits['held-out']),
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err?.stack || err?.message || String(err));
    process.exitCode = 1;
  });
}
