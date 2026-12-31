import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAX_BYTES,
  readFileNoFollow,
  writeFileContained,
  appendFileContained,
  assertNoSymlinkAncestors,
  assertRealpathContained,
} from '../fs-safe.mjs';
import { createBlinkClient } from '../blink-client.mjs';
import { blinkNotebookForStore, configuredBlinkHome, knowledgeStoreMode } from './blink-store.mjs';
import { scanSecrets } from '../secret-scan.mjs';

/** Quarantine bucket for planted symlinks. Gitignored by the store `.gitignore`
 * (S2), so a quarantined link is never staged into store history nor swept by
 * `git clean -fd`. */
export const QUARANTINE_DIR = '.quarantine';

const STORE_ROOT_FILES = new Set([
  'INDEX.md',
  'consolidated.jsonl',
  'governance.jsonl',
  'config.json',
  'store.json',
  'stale.json',
  '.gitignore',
]);
const BUCKET_FILES = new Set(['INDEX.md', 'consolidated.jsonl', 'meta.json']);

const NESTED_STORE_FILES = new Set(['.git/harness-txn.json', '.lock/owner.json']);

const STORE_PARENT_DIR = 'knowledge';

function isPlausibleStoreRoot(storeRoot) {
  return path.basename(path.dirname(storeRoot)) === STORE_PARENT_DIR;
}

function parts(rootParts, full, kind, bucket) {
  const storeRoot = rootParts.join(path.sep) || path.sep;
  if (!isPlausibleStoreRoot(storeRoot)) return null;
  const rel = path.relative(storeRoot, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { storeRoot, rel, full, kind, bucket };
}

export function storePathParts(file) {
  if (typeof file !== 'string' || !file) return null;
  const full = path.resolve(file);
  const seg = full.split(path.sep);
  const n = seg.length;
  const at = (i) => (i >= 0 && i < n ? seg[i] : undefined);

  // <layerRoot>/learnings/<domain>/<slug>.md — exactly one domain level.
  if (n >= 4 && at(n - 3) === 'learnings' && at(n - 2) && String(at(n - 1)).endsWith('.md')) {
    const layerParts = seg.slice(0, n - 3);
    const isBucket = layerParts.length >= 2 && layerParts[layerParts.length - 2] === 'branches';
    const rootParts = isBucket ? layerParts.slice(0, layerParts.length - 2) : layerParts;
    return parts(rootParts, full, 'learning', isBucket);
  }
  // <storeRoot>/.git/harness-txn.json, <storeRoot>/.lock/owner.json
  if (n >= 3 && NESTED_STORE_FILES.has(`${at(n - 2)}/${at(n - 1)}`)) {
    return parts(seg.slice(0, n - 2), full, 'nested', false);
  }
    if (n >= 4 && at(n - 3) === 'branches' && at(n - 2) && BUCKET_FILES.has(at(n - 1))) {
    return parts(seg.slice(0, n - 3), full, 'bucket-meta', true);
  }
  // <storeRoot>/<store metadata>
  if (n >= 3 && at(n - 2) === 'operations' && /^[a-f0-9]{64}\.json$/.test(at(n - 1))) {
    return parts(seg.slice(0, n - 2), full, 'operation', false);
  }
  if (n >= 2 && STORE_ROOT_FILES.has(at(n - 1))) {
    return parts(seg.slice(0, n - 1), full, 'store-meta', false);
  }
  return null;
}

/** The learning-only view of the same derivation: used by the learning-specific
 * wrappers below so a caller reaching for `writeLearningFile` can never be
 * handed a metadata path (and vice versa). */
export function learningPathParts(file) {
  const p = storePathParts(file);
  return p && p.kind === 'learning' ? p : null;
}

// A fresh store has no HEAD. Otherwise Git can restore clean paths, but
// pending edits and the index need their exact bytes, including local flags.
function snapshotStoreFiles(root, files, before = null) {
  const paths = new Map();
  const dirs = files ? [] : [''];
  let remaining = DEFAULT_MAX_BYTES;
  function capture(rel) {
    const file = assertNoSymlinkAncestors(root, rel);
    if (!file) throw new Error('unsafe store snapshot path');
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      if (files) throw new Error('expected a regular store file');
      dirs.push(rel);
      paths.set(rel, null);
    } else if (before && before.get(rel)?.bytes.length !== stat.size) {
      // The failed write can exceed the admission budget. New and resized
      // files need only a path for removal or replacement.
      paths.set(rel, { bytes: null });
    } else {
      const bytes = readFileNoFollow(file, { root, encoding: null, maxBytes: remaining });
      if (!bytes) throw new Error('unreadable or oversized store snapshot');
      remaining -= bytes.length;
      paths.set(rel, { bytes, mode: stat.mode & 0o777 });
    }
    if (!before && paths.size > 4096) throw new Error('too many store snapshot entries');
  }
  for (const rel of files || []) {
    const parent = assertNoSymlinkAncestors(root, path.dirname(rel));
    if (!parent) throw new Error('unsafe pending store path');
    const stat = fs.lstatSync(path.join(parent, path.basename(rel)), { throwIfNoEntry: false });
    // A planted link may be quarantined by the writer. Never recreate it.
    if (stat && !stat.isSymbolicLink()) capture(rel);
  }
  for (const dir of dirs) {
    const folder = assertNoSymlinkAncestors(root, dir);
    if (!folder) throw new Error('unsafe initial store directory');
    for (const name of fs.readdirSync(folder)) {
      // Ignore rules are completed before entry and never rewritten by a transaction.
      if (!dir && (name === '.git' || name === '.gitignore' || name === '.lock' || name.startsWith('.lock.stale-') || name === QUARANTINE_DIR)) continue;
      capture(path.join(dir, name));
    }
  }
  const git = assertNoSymlinkAncestors(root, '.git');
  if (!git) throw new Error('unsafe store Git directory');
  const metadata = fs.readdirSync(git);
  if (metadata.includes('index.lock')) throw new Error('store Git index is locked');
  if (metadata.includes('index')) capture(path.join('.git', 'index'));
  return paths;
}

function sameEntry(a, b) {
  return a === b || Boolean(a && b && a.mode === b.mode && a.bytes.equals(b.bytes));
}

export function captureStoreRollback(root, files = null) {
  if (!isPlausibleStoreRoot(path.resolve(root))) return null;
  let before;
  try {
    before = snapshotStoreFiles(root, files);
  } catch {
    return null;
  }
  return () => {
    try {
      const now = snapshotStoreFiles(root, files, before);
      for (const [rel, entry] of [...now].reverse()) {
        if (before.has(rel)) continue;
        const file = assertNoSymlinkAncestors(root, rel);
        if (!file) return false;
        if (entry) fs.rmSync(file);
        else fs.rmdirSync(file);
      }
      for (const [rel, entry] of before) {
        if (sameEntry(entry, now.get(rel))) continue;
        if (entry) {
          if (!writeFileContained(root, rel, entry.bytes, { mode: entry.mode })) return false;
        } else {
          const folder = assertNoSymlinkAncestors(root, rel);
          if (!folder) return false;
          fs.mkdirSync(folder);
        }
      }
      const after = snapshotStoreFiles(root, files);
      return after.size === before.size && [...before].every(([rel, entry]) => sameEntry(entry, after.get(rel)));
    } catch {
      return false;
    }
  };
}

export function storeFileState(file) {
  const p = storePathParts(file);
  if (!p) return 'blocked';
  if (!assertNoSymlinkAncestors(p.storeRoot, path.dirname(p.rel))) return 'blocked';
  let stat;
  try {
    stat = fs.lstatSync(p.full);
  } catch {
    return 'absent';
  }
  if (stat.isSymbolicLink()) return 'symlink';
  return stat.isFile() ? 'file' : 'other';
}

export function readStoreFile(file) {
  const p = storePathParts(file);
  if (!p) return null;
    if (!assertNoSymlinkAncestors(p.storeRoot, p.rel)) return null;
  return readFileNoFollow(p.full, { root: p.storeRoot, maxBytes: DEFAULT_MAX_BYTES });
}

export function writeStoreFile(file, content) {
  const p = storePathParts(file);
  if (!p) return false;
  quarantineSymlinkedStorePath(p.full);
  return Boolean(writeFileContained(p.storeRoot, p.rel, content));
}

export function appendStoreFile(file, content, { newlineGuard = false } = {}) {
  const p = storePathParts(file);
  if (!p) return false;
  quarantineSymlinkedStorePath(p.full);
  return Boolean(appendFileContained(p.storeRoot, p.rel, content, { newlineGuard }));
}

export function removeStoreFile(file) {
  const p = storePathParts(file);
  if (!p) return false;
  const full = assertRealpathContained(p.storeRoot, p.rel);
  if (!full) return false;
  try {
    fs.rmSync(full, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function quarantineSymlinkedStorePath(file) {
  const p = storePathParts(file);
  if (!p) return null;
  return quarantineLink(p.storeRoot, p.rel);
}

function quarantineLink(storeRoot, rel) {
  if (!assertNoSymlinkAncestors(storeRoot, path.dirname(rel))) return null;
  const full = path.join(storeRoot, rel);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    return null; // nothing there (or unreadable) — nothing to quarantine
  }
  if (!stat.isSymbolicLink()) return null;
  const destRel = path.join(QUARANTINE_DIR, `${rel.split(path.sep).join('__')}.${Date.now()}-${process.pid}.symlink`);
  const dest = assertNoSymlinkAncestors(storeRoot, destRel);
  if (!dest) return null;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(full, dest);
  } catch {
    return null;
  }
  return destRel.split(path.sep).join('/');
}

/** `learnings/` and, one level down, its domain directories. A store `learnings`
 * directory may contain ONLY real domain directories, so ANY symlink directly
 * inside it is a plant regardless of name. */
function scanLearningsTree(storeRoot, layerRel, found) {
  const rel = layerRel ? path.join(layerRel, 'learnings') : 'learnings';
  const full = path.join(storeRoot, rel);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    return; // absent — nothing to scan
  }
  if (stat.isSymbolicLink()) {
    found.push(rel);
    return; // never descend through a link
  }
  if (!stat.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) found.push(path.join(rel, e.name));
  }
}

export function findSymlinkedStoreDirectories(storeRoot) {
  const root = path.resolve(storeRoot);
  if (!isPlausibleStoreRoot(root)) return [];
  const found = [];
  scanLearningsTree(root, '', found);
  const branchesFull = path.join(root, 'branches');
  let branchesStat = null;
  try {
    branchesStat = fs.lstatSync(branchesFull);
  } catch {
    branchesStat = null;
  }
  if (branchesStat) {
    if (branchesStat.isSymbolicLink()) {
      found.push('branches');
    } else if (branchesStat.isDirectory()) {
      let keys = [];
      try {
        keys = fs.readdirSync(branchesFull, { withFileTypes: true });
      } catch {
        keys = [];
      }
      for (const k of keys) {
        const keyRel = path.join('branches', k.name);
        if (k.isSymbolicLink()) found.push(keyRel);
        else if (k.isDirectory()) scanLearningsTree(root, keyRel, found);
      }
    }
  }
  return found.map((r) => r.split(path.sep).join('/'));
}

export function reclaimSymlinkedStoreDirectory(storeRoot, rel) {
  const root = path.resolve(storeRoot);
  if (!isPlausibleStoreRoot(root)) return { quarantined: null, ok: false };
  const relNative = String(rel).split('/').join(path.sep);
  const quarantinedTo = quarantineLink(root, relNative);
  if (!quarantinedTo) return { quarantined: null, ok: false };
  const full = assertNoSymlinkAncestors(root, relNative);
  if (!full) return { quarantined: quarantinedTo, ok: false };
  try {
    fs.mkdirSync(full, { recursive: true });
  } catch {
    return { quarantined: quarantinedTo, ok: false };
  }
  return { quarantined: quarantinedTo, ok: true };
}

/** Read a learning file, or null when it must not be read (see readStoreFile). */
export function readLearningFile(file) {
  return learningPathParts(file) ? readStoreFile(file) : null;
}

function mirrorLearningWriteIfEnabled(storeRoot, rel, content) {
  const mode = knowledgeStoreMode();
  if (mode !== 'dual' && mode !== 'blink') return;
  const blinkHome = configuredBlinkHome();
  if (!blinkHome) return;
  if (scanSecrets(String(content ?? '')).length > 0) return;

  const notebook = blinkNotebookForStore(storeRoot);
  const posixRel = String(rel).split(path.sep).join('/');
  const client = createBlinkClient({ blinkHome, notebook });
  client.putPage({ path: posixRel, content });
}

/** Contained, atomic learning write. False on any refusal. */
export function writeLearningFile(file, content) {
  const p = learningPathParts(file);
  if (!p) return false;
  if (!writeStoreFile(file, content)) return false;
  mirrorLearningWriteIfEnabled(p.storeRoot, p.rel, content);
  return true;
}

/** Remove a learning file; refuses a symlink or an escaping path. */
export function removeLearningFile(file) {
  return learningPathParts(file) ? removeStoreFile(file) : false;
}

/** Quarantine a symlink planted at a LEARNING path (absorb's reporting path). */
export function quarantineSymlinkedLearning(file) {
  return learningPathParts(file) ? quarantineSymlinkedStorePath(file) : null;
}
