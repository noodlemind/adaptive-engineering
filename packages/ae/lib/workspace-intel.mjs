import fs from 'node:fs';
import path from 'node:path';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { tokenize } from './tokenize.mjs';
import { SOURCE_EXTENSIONS, extract as lexicalExtract } from './repo-map/lexical-extractor.mjs';
import { TEST_FILE } from './review-synthesis.mjs';
import { readFileNoFollow } from './fs-safe.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.ae-project', '.harness', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 4;
const MAX_SYMBOL_READ_CANDIDATES = 15;
const MAX_SYMBOL_READ_BYTES = 65_536;
const MAX_SYMBOLS_PER_FILE = 5;
const MAX_CANDIDATES = 8;
const MAX_TEST_FILES = 8;
const MAX_SPEC_FILES = 8;
const MAX_DOC_FILES = 25;

const DOC_EXT = /\.(?:docx|pdf|csv|tsv|eml|xlsx|xls)$/i;
const DOC_DIR_PREFIX = /^(?:documents|data)\//i;
const SPEC_FILE = /^(?:README(?:\.[^/]*)?|Makefile|pyproject\.toml|setup\.cfg|package\.json|pytest\.ini|tox\.ini|scripts\/[^/]+|docs\/[^/]+\.md)$/i;
const EXCLUDED_META = /^(?:AGENTS\.md|\.mcp\.json|\.ae-project\/|\.harness\/)/i;
const NOISY_PATH = /(?:^|\/)(?:asv_bench|benchmarks?|bench|rubi_tests|examples|vendor|third_party|node_modules)\//i;
const MAX_GREP_IDENTS = 6;
const COMMON_QUERY_WORDS = new Set([
  'error', 'issue', 'value', 'values', 'return', 'returns', 'should', 'using',
  'after', 'before', 'where', 'which', 'about', 'check', 'checks', 'tests',
  'files', 'raises', 'raised', 'wrong', 'fails', 'failed', 'failing', 'unexpected',
  'following', 'repository', 'fix', 'fixes', 'fixed', 'when', 'with', 'from',
  'that', 'this', 'have', 'does', 'makes', 'make', 'instead', 'expected',
  'actual', 'problem', 'statement', 'example', 'output', 'input', 'result',
  'create', 'created', 'update', 'updated', 'remove', 'removed', 'change', 'changed',
]);

export const DOCX_HINT = 'Workspace contains .docx files: python-docx paragraph.text omits tracked changes (<w:ins>/<w:del>) and comments; inspect word/document.xml and word/comments.xml via zipfile+xml.etree.';

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function walkWorkspace(workspace, maxDepth = MAX_WALK_DEPTH, maxFiles = MAX_WALK_FILES) {
  const out = [];
  const walk = (dir, rel, depth) => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
      } else if (entry.isFile()) {
        out.push(rel ? `${rel}/${entry.name}` : entry.name);
      }
    }
  };
  walk(workspace, '', 0);
  return out;
}

function listWorkspaceFiles(workspace) {
  try {
    const res = spawnGitSync(['-C', workspace, 'ls-files', '-z'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const files = res.stdout.split('\0').filter(Boolean);
      if (files.length) return files;
    }
  } catch {
    // Fall back to bounded filesystem walk.
  }
  return walkWorkspace(workspace);
}

function fileStem(rel) {
  const base = path.posix.basename(rel);
  const ext = path.posix.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).toLowerCase();
}

function rawIdentifiers(query) {
  const matches = String(query || '').match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
  return [...new Set(matches.map(m => m.toLowerCase()))].slice(0, 24);
}

function highSignalGrepIdentifiers(query) {
  const text = String(query || '');
  const camel = [];
  const snake = [];
  const rare = [];
  const seen = new Set();
  for (const raw of text.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || []) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const lower = raw.toLowerCase();
    if (COMMON_QUERY_WORDS.has(lower)) continue;
    if (/^[A-Z][a-z]+[A-Z]\w*$/.test(raw)) camel.push(raw);
    else if (/[a-z]_[a-z0-9_]+/.test(raw) && raw.length >= 5) snake.push(raw);
    else if (raw.length >= 5 && !/^[A-Z_]+$/.test(raw)) rare.push(raw);
  }
  return [...camel, ...snake, ...rare].slice(0, MAX_GREP_IDENTS);
}

function grepIdentifierBoosts(workspace, identifiers) {
  const boosts = new Map();
  for (const ident of identifiers) {
    try {
      const res = spawnGitSync(['-C', workspace, 'grep', '-l', '-F', '--', ident], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (res.error || res.status !== 0 || !res.stdout) continue;
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const rel = rawLine.trim().replace(/\\/g, '/');
        if (!rel || NOISY_PATH.test(rel) || TEST_FILE.test(rel) || EXCLUDED_META.test(rel)) continue;
        if (!SOURCE_EXTENSIONS.has(path.posix.extname(rel).toLowerCase())) continue;
        const prev = boosts.get(rel) || 0;
        if (prev < 24) boosts.set(rel, Math.min(24, prev + 8));
      }
    } catch {
      // Best-effort acceleration; never fail workspace intel.
    }
  }
  return boosts;
}

function scorePath(rel, queryTokens, identifiers) {
  if (!queryTokens.length && !identifiers.length) return 0;
  const stem = fileStem(rel);
  const stemTokens = new Set(tokenize(stem));
  const pathTokens = new Set(tokenize(rel));
  const lowerRel = rel.toLowerCase();
  let score = 0;
  for (const tok of queryTokens) {
    if (stemTokens.has(tok) || stem === tok) score += 3;
    else if (pathTokens.has(tok)) score += 1;
  }
  for (const id of identifiers) {
    if (stem === id) score += 4;
    else if (id.length >= 4 && lowerRel.includes(id)) score += 2;
  }
  return score;
}

function detectRuntimes(workspace) {
  const candidates = {
    python: ['/opt/venv/bin/python', path.join(workspace, '.venv', 'bin', 'python')],
    pytest: ['/opt/venv/bin/pytest', path.join(workspace, '.venv', 'bin', 'pytest')],
  };
  const out = {};
  for (const [key, paths] of Object.entries(candidates)) {
    for (const p of paths) {
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          out[key] = p;
          break;
        }
      } catch {
        // Ignore unreadable probe path.
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

function collectDocuments(workspace, files) {
  const seen = new Set();
  const docPaths = [];
  const add = rel => {
    const norm = rel.replace(/\\/g, '/');
    if (seen.has(norm) || EXCLUDED_META.test(norm)) return;
    seen.add(norm);
    docPaths.push(norm);
  };
  for (const rel of files) {
    if (TEST_FILE.test(rel)) continue;
    if (DOC_DIR_PREFIX.test(rel) || DOC_EXT.test(rel)) add(rel);
  }
  // Also scan top-level documents/ and data/ directly in case files are untracked.
  for (const sub of ['documents', 'data']) {
    const subFull = path.join(workspace, sub);
    try {
      const st = fs.lstatSync(subFull);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      for (const rel of walkWorkspace(subFull, 2, MAX_DOC_FILES * 2)) {
        add(`${sub}/${rel}`);
      }
    } catch {
      // Directory absent or unreadable.
    }
  }
  docPaths.sort(compareText);
  const docs = [];
  let hasDocx = false;
  for (const rel of docPaths) {
    if (/\.docx$/i.test(rel)) hasDocx = true;
    if (docs.length >= MAX_DOC_FILES) continue;
    const full = path.join(workspace, rel);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      docs.push({ path: rel, bytes: st.size });
    } catch {
      // Skip missing or unreadable file.
    }
  }
  return { docs, hasDocx };
}

export function collectWorkspaceIntel({ workspace, query = '' } = {}) {
  const ws = path.resolve(workspace || process.cwd());
  const files = listWorkspaceFiles(ws).map(f => String(f).replace(/\\/g, '/')).filter(Boolean);
  const queryTokens = tokenize(query);
  const identifiers = rawIdentifiers(query);

  const sourceFiles = [];
  const allTestFiles = [];
  const specFiles = [];

  for (const rel of files) {
    if (EXCLUDED_META.test(rel)) continue;
    if (SPEC_FILE.test(rel)) specFiles.push(rel);
    if (NOISY_PATH.test(rel)) continue;
    if (TEST_FILE.test(rel)) {
      allTestFiles.push(rel);
      continue;
    }
    if (SOURCE_EXTENSIONS.has(path.posix.extname(rel).toLowerCase())) {
      sourceFiles.push(rel);
    }
  }

  // Stage 1: rank source paths + exact high-signal identifier git grep hits (fast on large repos).
  const grepIdents = highSignalGrepIdentifiers(query);
  const grepBoosts = grepIdents.length ? grepIdentifierBoosts(ws, grepIdents) : new Map();
  const pathRanked = sourceFiles
    .map(file => ({ file, score: scorePath(file, queryTokens, identifiers) + (grepBoosts.get(file) || 0) }))
    .sort((a, b) => b.score - a.score || compareText(a.file, b.file));

  // Stage 2: lexically extract symbols on the top 15 candidates only.
  const qTokenSet = new Set(queryTokens);
  const grepIdentLower = new Set(grepIdents.map(s => s.toLowerCase()));
  const enriched = pathRanked.slice(0, MAX_SYMBOL_READ_CANDIDATES).map(({ file, score }) => {
    let symbols = [];
    let symbolBoost = 0;
    try {
      const content = readFileNoFollow(path.join(ws, file), { root: ws, maxBytes: MAX_SYMBOL_READ_BYTES });
      if (typeof content === 'string' && content.length > 0) {
        const extracted = lexicalExtract(file, content);
        const allSymbols = Array.isArray(extracted?.symbols) ? extracted.symbols : [];
        const matched = [];
        const rest = [];
        for (const sym of allSymbols) {
          const symLower = sym.toLowerCase();
          const symTokens = tokenize(sym);
          const exactIdent = grepIdentLower.has(symLower);
          const hits = exactIdent || symTokens.some(t => qTokenSet.has(t)) || identifiers.some(id => id.length >= 4 && symLower.includes(id));
          if (hits) {
            matched.push(sym);
            symbolBoost += exactIdent ? 6 : 2;
          } else {
            rest.push(sym);
          }
        }
        symbols = [...matched, ...rest].slice(0, MAX_SYMBOLS_PER_FILE);
      }
    } catch {
      // Unreadable file stays symbol-free.
    }
    return { file, symbols, score: score + Math.min(symbolBoost, 16) };
  });

  enriched.sort((a, b) => b.score - a.score || compareText(a.file, b.file));
  const candidateFiles = enriched.slice(0, MAX_CANDIDATES).map(({ file, symbols }) => (
    symbols.length ? { file, symbols } : { file }
  ));

  // Rank test files by query overlap + candidate source file stems (only boost
  // query-matched candidates, weighted by rank so top hit wins decisively).
  const candidateStemWeights = new Map();
  const topCandidates = enriched.slice(0, MAX_CANDIDATES);
  const anyPositive = topCandidates.some(c => c.score > 0);
  topCandidates.forEach((c, idx) => {
    if (anyPositive && c.score <= 0) return;
    const stem = fileStem(c.file);
    if (!stem || stem.length < 3 || stem === 'index' || stem === '__init__' || stem === 'main' || stem === 'app') return;
    const weight = anyPositive ? Math.max(2, 10 - idx * 2) : 1;
    const prev = candidateStemWeights.get(stem) || 0;
    if (weight > prev) candidateStemWeights.set(stem, weight);
  });
  const testRanked = allTestFiles.map(file => {
    let score = scorePath(file, queryTokens, identifiers);
    const base = path.posix.basename(file).toLowerCase();
    for (const [stem, weight] of candidateStemWeights) {
      if (base.includes(stem)) score += weight;
    }
    return { file, score };
  });
  testRanked.sort((a, b) => b.score - a.score || compareText(a.file, b.file));
  const testFiles = testRanked.slice(0, MAX_TEST_FILES).map(t => t.file);

  specFiles.sort(compareText);
  const { docs: documentFiles, hasDocx } = collectDocuments(ws, files);
  const runtimes = detectRuntimes(ws);

  const intel = {};
  if (candidateFiles.length) intel.candidateFiles = candidateFiles;
  if (testFiles.length) intel.testFiles = testFiles;
  if (specFiles.length) intel.specFiles = specFiles.slice(0, MAX_SPEC_FILES);
  if (documentFiles.length) intel.documentFiles = documentFiles;
  if (hasDocx) intel.docxHint = DOCX_HINT;
  if (runtimes) intel.runtimes = runtimes;
  return intel;
}
