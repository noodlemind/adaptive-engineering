#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBlendedScore, DEFAULT_WEIGHTS } from './scoring.mjs';

function parseArgs(argv) {
  const command = argv[0];
  const opts = { command, study: null, k: 5, a: null, b: null, iter: null, arm: 'ae-both' };
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--study') opts.study = path.resolve(argv[++i]);
    else if (t === '--k') opts.k = Number(argv[++i]);
    else if (t === '--a') opts.a = argv[++i];
    else if (t === '--b') opts.b = argv[++i];
    else if (t === '--iter') opts.iter = argv[++i];
    else if (t === '--arm') opts.arm = argv[++i];
    else throw new Error(`Unknown option: ${t}`);
  }
  if (!opts.study) throw new Error('--study <study-dir> is required');
  return opts;
}

function readJson(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function loadStudyRecords(studyDir, { arm = 'ae-both', weights = DEFAULT_WEIGHTS } = {}) {
  const itersDir = path.join(studyDir, 'iterations');
  if (!fs.existsSync(itersDir)) return [];
  const entries = fs.readdirSync(itersDir, { withFileTypes: true }).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  const records = [];
  for (const ent of entries) {
    const dir = path.join(itersDir, ent.name);
    const meta = readJson(path.join(dir, 'meta.json'), {});
    const summary = readJson(path.join(dir, 'eval', 'summary.json'), {});
    const raw = summary[arm] || summary[Object.keys(summary)[0]] || null;
    const score = raw ? computeBlendedScore(raw, weights) : null;
    records.push({
      id: ent.name,
      dir,
      name: meta.name || ent.name,
      parent: meta.parent || null,
      promoted: Boolean(meta.promoted),
      hypothesis: meta.hypothesis || '',
      armUsed: summary[arm] ? arm : Object.keys(summary)[0] || null,
      rawMetrics: raw,
      score,
    });
  }
  return records;
}

export function runQuery(opts) {
  const frontier = readJson(path.join(opts.study, 'frontier.json'), { weights: DEFAULT_WEIGHTS, current: null, lineage: [] });
  const weights = frontier.weights || DEFAULT_WEIGHTS;
  const records = loadStudyRecords(opts.study, { arm: opts.arm, weights });

  if (opts.command === 'frontier') {
    const promoted = records.filter(r => r.promoted);
    const orphans = records.filter(r => !r.promoted);
    return {
      current: frontier.current,
      weights,
      lineage: promoted.map(r => ({ id: r.id, score: r.score, rawMetrics: r.rawMetrics, hypothesis: r.hypothesis })),
      orphans: orphans.map(r => ({ id: r.id, score: r.score, rawMetrics: r.rawMetrics, hypothesis: r.hypothesis })),
    };
  }
  if (opts.command === 'top') {
    return [...records]
      .filter(r => r.score !== null)
      .sort((x, y) => y.score - x.score)
      .slice(0, opts.k || 5)
      .map(r => ({ id: r.id, promoted: r.promoted, score: r.score, rawMetrics: r.rawMetrics, hypothesis: r.hypothesis }));
  }
  if (opts.command === 'failures') {
    const rec = records.find(r => r.id === opts.iter || r.name === opts.iter);
    if (!rec) throw new Error(`Iteration not found: ${opts.iter}`);
    const results = readJson(path.join(rec.dir, 'eval', 'results.json'), { rows: [] });
    const failures = [];
    for (const row of results.rows || []) {
      const failedCriteria = (row.score?.criterionResults || []).filter(c => !c.passed);
      const hasIssues = failedCriteria.length > 0 || !row.score?.gatedAllPass || (row.score?.governance?.friction?.nonZeroExits || 0) > 0;
      if (!hasIssues) continue;
      failures.push({
        trialId: row.trialId,
        caseId: row.caseId,
        arm: row.arm,
        denseCriterionRate: row.score?.denseCriterionRate,
        rawAllPass: row.score?.rawAllPass,
        gatedAllPass: row.score?.gatedAllPass,
        failedCriteria: failedCriteria.map(c => ({ id: c.id, message: c.message })),
        groundingFlags: row.score?.grounding?.materialFlags || [],
        governanceFlags: row.score?.governance?.flags || {},
        aeFriction: row.score?.governance?.friction || {},
        scopeViolations: row.score?.scope?.violations || [],
        transcriptPath: path.join(rec.dir, 'eval', row.traceDir, 'transcript.jsonl'),
        aeCallsPath: path.join(rec.dir, 'eval', row.traceDir, 'ae-calls.json'),
      });
    }
    return { id: rec.id, failureCount: failures.length, failures };
  }
  if (opts.command === 'diff') {
    const recA = records.find(r => r.id === opts.a || r.name === opts.a);
    const recB = records.find(r => r.id === opts.b || r.name === opts.b);
    if (!recA || !recB) throw new Error(`Could not find iterations: ${opts.a}, ${opts.b}`);
    const resA = readJson(path.join(recA.dir, 'eval', 'results.json'), { rows: [] });
    const resB = readJson(path.join(recB.dir, 'eval', 'results.json'), { rows: [] });
    const meanByCase = rows => {
      const map = new Map();
      for (const r of rows) {
        if (r.arm !== opts.arm) continue;
        if (!map.has(r.caseId)) map.set(r.caseId, []);
        map.get(r.caseId).push(r);
      }
      const out = new Map();
      for (const [k, list] of map.entries()) {
        const n = list.length || 1;
        out.set(k, {
          dense: list.reduce((s, r) => s + (r.score?.denseCriterionRate || 0), 0) / n,
          gatedAllPass: list.reduce((s, r) => s + (r.score?.gatedAllPass ? 1 : 0), 0) / n,
          tokens: list.reduce((s, r) => s + (r.driver?.tokens?.total || 0), 0) / n,
        });
      }
      return out;
    };
    const mA = meanByCase(resA.rows || []);
    const mB = meanByCase(resB.rows || []);
    const caseIds = [...new Set([...mA.keys(), ...mB.keys()])].sort();
    return {
      a: recA.id,
      b: recB.id,
      arm: opts.arm,
      scoreDelta: recA.score !== null && recB.score !== null ? Number((recB.score - recA.score).toFixed(6)) : null,
      perCase: caseIds.map(id => {
        const a = mA.get(id) || { dense: 0, gatedAllPass: 0, tokens: 0 };
        const b = mB.get(id) || { dense: 0, gatedAllPass: 0, tokens: 0 };
        return {
          caseId: id,
          denseDelta: Number((b.dense - a.dense).toFixed(4)),
          gatedAllPassDelta: Number((b.gatedAllPass - a.gatedAllPass).toFixed(4)),
          tokenDelta: Math.round(b.tokens - a.tokens),
        };
      }),
      diffPath: path.join(recB.dir, 'candidate.diff'),
    };
  }
  throw new Error(`Unknown query subcommand: ${opts.command} (use frontier|top|failures|diff)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  console.log(JSON.stringify(runQuery(opts), null, 2));
}
