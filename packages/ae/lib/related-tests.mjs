import fs from 'node:fs';
import path from 'node:path';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { assertNoSymlinkAncestors } from './fs-safe.mjs';
import { impactDependents } from './review-impact.mjs';
import { TEST_FILE } from './review-synthesis.mjs';

export const NOISY_TEST_PATH = /(?:^|\/)(?:asv_bench|benchmarks?|bench|rubi_tests|examples|vendor|third_party|node_modules)\//i;
export const RELATED_TEST_MODES = Object.freeze(['py', 'django', 'js']);

const PROSE_OR_MEDIA = /\.(?:md|markdown|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.harness', '.ae-project', '__pycache__', '.venv', 'venv']);
const EXCLUDED_STEMS = new Set(['index', '__init__']);
const DJANGO_LABEL_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/;
const SAFE_REL_RE = /^[^\0\r\n]+$/;

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isJsTest = file => /[._-](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)
  || /(?:^|\/)test(?:-[^/]+|\/.*)?\.[cm]?[jt]s$/.test(file);

function fileStemLower(rel) {
  const base = path.posix.basename(String(rel || '').replace(/\\/g, '/'));
  const ext = path.posix.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).toLowerCase();
}

function topTwoDirPrefix(rel) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/').slice(0, -1);
  return parts.slice(0, 2).join('/');
}

function isExactCompanionMatch(testBaseLower, stem) {
  if (!stem) return false;
  const dot = testBaseLower.lastIndexOf('.');
  const testStem = dot >= 0 ? testBaseLower.slice(0, dot) : testBaseLower;
  return (
    testStem === `test_${stem}` ||
    testStem === `${stem}_test` ||
    testStem === `${stem}.test` ||
    testStem === `${stem}.spec`
  );
}

function walkTestFiles(workspace, maxFiles = 500) {
  const found = [];
  const walk = (dir, rel, depth) => {
    if (depth > 6 || found.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
      } else if (entry.isFile()) {
        const posixRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (TEST_FILE.test(posixRel) && !NOISY_TEST_PATH.test(posixRel)) found.push(posixRel);
      }
    }
  };
  walk(workspace, '', 0);
  return found;
}

function isSafeRegularRel(workspace, rel) {
  if (typeof rel !== 'string' || !rel || !SAFE_REL_RE.test(rel)) return false;
  const posix = rel.replace(/\\/g, '/');
  if (posix.startsWith('-') || posix.startsWith('/') || path.posix.isAbsolute(posix) || path.win32.isAbsolute(posix)) return false;
  const parts = posix.split('/');
  if (parts.some(p => p === '..' || p === '' || p === '.')) return false;
  const full = assertNoSymlinkAncestors(workspace, posix);
  if (!full) return false;
  try {
    const stat = fs.lstatSync(full);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function listAllTestFiles(workspace) {
  try {
    const res = spawnGitSync(['-C', workspace, 'ls-files', '-z'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const trackedTests = res.stdout
        .split('\0')
        .filter(f => f && TEST_FILE.test(f) && !NOISY_TEST_PATH.test(f) && isSafeRegularRel(workspace, f));
      if (trackedTests.length) return trackedTests.map(f => f.replace(/\\/g, '/'));
    }
  } catch {
    // Fall back to bounded filesystem walk.
  }
  return walkTestFiles(workspace, 500).filter(file => isSafeRegularRel(workspace, file));
}

// Suggestions only. Verification resolves targets again from the actual diff.
export function scopedTestPaths(files = []) {
  const paths = files.filter(file => TEST_FILE.test(file) && file.length <= 256 && !/[*?\[\]]/.test(file));
  return paths.length ? paths.slice(0, 4) : undefined;
}

export function relatedImpactFiles(impact, changedFiles) {
  const changed = new Set(changedFiles);
  return impactDependents(impact).map(row => row.file).filter(file => !changed.has(file)).sort(compareText);
}

export function discoverRelatedTestFiles(workspace, changedFiles = [], impactFiles = [], maxFiles = 8) {
  const impactSet = new Set((impactFiles || []).map(f => String(f).replace(/\\/g, '/')));
  const changedSet = new Set((changedFiles || []).map(f => String(f).replace(/\\/g, '/')));
  const editedTests = [...changedSet].filter(file => TEST_FILE.test(file) && isSafeRegularRel(workspace, file));
  const allTests = [...new Set([...editedTests, ...listAllTestFiles(workspace)])];
  const changedNonTests = [...changedSet].filter(f => !TEST_FILE.test(f) && !PROSE_OR_MEDIA.test(f));
  const changedStems = new Set(
    changedNonTests
      .map(fileStemLower)
      .filter(s => s && s.length >= 3 && !EXCLUDED_STEMS.has(s)),
  );
  const changedDirs = new Set(changedNonTests.map(topTwoDirPrefix).filter(Boolean));
  const scored = allTests.map(file => {
    let score = 0;
    const base = path.posix.basename(file).toLowerCase();
    let exactMatch = false;
    let stemMatch = false;
    for (const stem of changedStems) {
      if (isExactCompanionMatch(base, stem)) {
        exactMatch = true;
        break;
      }
      if (base.includes(stem)) {
        stemMatch = true;
      }
    }
    if (exactMatch) score += 40;
    else if (stemMatch) score += 12;
    if (impactSet.has(file)) score += 20;
    const dir = topTwoDirPrefix(file);
    if (dir && changedDirs.has(dir)) score += 6;
    if (changedSet.has(file)) score += 100;
    return { file, score };
  });
  return scored
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || compareText(a.file, b.file))
    .slice(0, maxFiles)
    .map(item => item.file);
}

function toDjangoLabel(rel) {
  const posix = String(rel || '').replace(/\\/g, '/');
  const m = posix.match(/^tests\/([A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)\.py$/);
  if (!m) return null;
  const label = m[1].replace(/\//g, '.');
  if (!DJANGO_LABEL_RE.test(label) || label.startsWith('.')) return null;
  return label;
}

export function resolveRelatedTestArgs(workspace, { mode = true, changedFiles = [], impactFiles = [], maxFiles = 3 } = {}) {
  const candidates = discoverRelatedTestFiles(workspace, changedFiles, impactFiles, Infinity);
  return selectRelatedTestArgs(candidates, mode, changedFiles, maxFiles);
}

export function selectRelatedTestArgs(candidates, mode, changedFiles, maxFiles = 3) {
  const cap = Number.isInteger(maxFiles) && maxFiles > 0 ? Math.min(maxFiles, 10) : 3;
  const changed = new Set(changedFiles.map(file => file.replace(/\\/g, '/')));
  const select = files => files.slice(0, Math.max(cap, files.filter(file => changed.has(file)).length));
  if (!candidates.length) return [];

  if (mode === 'django') {
    const files = select(candidates.filter(file => toDjangoLabel(file)));
    return [...new Set(files.map(toDjangoLabel))];
  }

  const pyFiles = candidates.filter(f => f.endsWith('.py'));
  const jsFiles = candidates.filter(isJsTest);

  if (mode === 'py') return select(pyFiles);
  if (mode === 'js') return select(jsFiles);
  // mode === true: auto-select Python if present, else JS/TS test files.
  if (pyFiles.length) return select(pyFiles);
  return select(jsFiles);
}

export function buildRecommendedTestCmd(workspace, relatedTests = []) {
  if (!relatedTests.length) return null;
  if (relatedTests[0].endsWith('.py')) {
    const pyFiles = relatedTests.filter(f => f.endsWith('.py')).slice(0, 3);
    const pytestBin = ['/opt/venv/bin/pytest', path.join(workspace, '.venv', 'bin', 'pytest')].find(p => {
      try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
    }) || 'pytest';
    return `${pytestBin} ${pyFiles.join(' ')}`;
  }
  const jsFiles = relatedTests.filter(isJsTest).slice(0, 3);
  if (jsFiles.length) return `node --test ${jsFiles.join(' ')}`;
  return null;
}
