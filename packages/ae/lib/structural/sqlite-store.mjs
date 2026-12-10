import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { assertNoSymlinkAncestors } from '../fs-safe.mjs';

export const SQLITE_FILE = 'structural.sqlite';
const TABLES = ['meta.json', 'files.json', 'symbols.json', 'graph.json'];
const GENERATION = /^[a-f0-9]{32}$/;

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

export function sqliteAvailable() {
  return Boolean(DatabaseSync);
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function safeRoot(root) {
  const home = path.resolve(root, '..', '..', '..', '..');
  return assertNoSymlinkAncestors(home, path.relative(home, root));
}

function assertSafeSqlitePaths(root) {
  if (!safeRoot(root)) return 'unsafe structural cache directory';
  const dirStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    return 'structural cache path is not a real directory';
  }
  for (const name of [SQLITE_FILE, `${SQLITE_FILE}-wal`, `${SQLITE_FILE}-shm`]) {
    const full = assertNoSymlinkAncestors(root, name);
    if (!full) return `unsafe structural database path: ${name}`;
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      return `structural database path is not a regular file: ${name}`;
    }
  }
  return null;
}

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS generations (
      generation TEXT PRIMARY KEY,
      sha TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      meta_json TEXT NOT NULL,
      files_json TEXT NOT NULL,
      symbols_json TEXT NOT NULL,
      graph_json TEXT NOT NULL,
      meta_sha TEXT NOT NULL,
      files_sha TEXT NOT NULL,
      symbols_sha TEXT NOT NULL,
      graph_sha TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS current_generation (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation TEXT NOT NULL
    );
  `);
}

function parseJsonTable(name, rawText, expectedSha) {
  if (typeof rawText !== 'string') return { value: null, error: `${name} is missing` };
  if (expectedSha && sha256(rawText) !== expectedSha) return { value: null, error: `${name} integrity mismatch` };
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { value: parsed, error: null }
      : { value: null, error: `${name} is not a JSON object` };
  } catch {
    return { value: null, error: `${name} is not valid JSON` };
  }
}

export function publishSqliteSnapshot(root, writes) {
  if (!DatabaseSync) return { ok: false, failed: 'node:sqlite is unavailable', backend: 'sqlite' };
  const generation = randomUUID().replaceAll('-', '');
  let db = null;
  try {
    const pathError = assertSafeSqlitePaths(root);
    if (pathError) return { ok: false, failed: pathError, backend: 'sqlite' };

    const entries = new Map();
    for (const [name, value] of writes) {
      if (!TABLES.includes(name)) throw new Error('unknown structural table');
      const payload = name === 'meta.json' ? { ...value, generation } : value;
      const body = JSON.stringify(payload);
      entries.set(name, { body, sha: sha256(body) });
    }
    if (TABLES.some((name) => !entries.has(name))) throw new Error('incomplete structural snapshot');

    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, SQLITE_FILE);
    db = new DatabaseSync(dbPath);
    try {
      initSchema(db);
    } catch (initError) {
      const msg = String(initError?.message || '');
      if (!/not a database|malformed|corrupt|encrypted/i.test(msg)) throw initError;
      try { db.close(); } catch { /* ignore */ }
      db = null;
      // Only remove verified regular database files so symlinks are never followed.
      for (const name of [SQLITE_FILE, `${SQLITE_FILE}-wal`, `${SQLITE_FILE}-shm`]) {
        const full = path.join(root, name);
        const st = fs.lstatSync(full, { throwIfNoEntry: false });
        if (st && st.isFile() && !st.isSymbolicLink()) fs.rmSync(full, { force: true });
      }
      db = new DatabaseSync(dbPath);
      initSchema(db);
    }

    const metaEntry = entries.get('meta.json');
    const filesEntry = entries.get('files.json');
    const symbolsEntry = entries.get('symbols.json');
    const graphEntry = entries.get('graph.json');
    const sha = JSON.parse(metaEntry.body).sha || '';

    db.exec('BEGIN IMMEDIATE');
    try {
      const prevRow = db.prepare('SELECT generation FROM current_generation WHERE id = 1').get();
      const previous = prevRow?.generation || null;

      db.prepare(`
        INSERT INTO generations (
          generation, sha, created_at,
          meta_json, files_json, symbols_json, graph_json,
          meta_sha, files_sha, symbols_sha, graph_sha
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        generation,
        String(sha),
        Date.now(),
        metaEntry.body,
        filesEntry.body,
        symbolsEntry.body,
        graphEntry.body,
        metaEntry.sha,
        filesEntry.sha,
        symbolsEntry.sha,
        graphEntry.sha
      );

      db.prepare(`
        INSERT INTO current_generation (id, generation) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET generation = excluded.generation
      `).run(generation);

      if (previous && previous !== generation) {
        db.prepare('DELETE FROM generations WHERE generation NOT IN (?, ?)').run(generation, previous);
      } else {
        db.prepare('DELETE FROM generations WHERE generation != ?').run(generation);
      }
      db.exec('COMMIT');
    } catch (txError) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
      throw txError;
    }

    const legacyManifest = assertNoSymlinkAncestors(root, 'current.json');
    if (legacyManifest) {
      try { fs.rmSync(legacyManifest, { force: true }); } catch { /* best-effort cleanup */ }
    }

    return { ok: true, dir: root, generation, failed: null, backend: 'sqlite' };
  } catch (error) {
    return { ok: false, failed: error.message, backend: 'sqlite' };
  } finally {
    try { db?.close(); } catch { /* best-effort close */ }
  }
}

/**
 * Returns `undefined` when no SQLite store exists on disk yet so callers can fall back to legacy JSON,
 * `null` when empty/expectedSha mismatch, or a full/broken snapshot matching `readSnapshot()`.
 */
export function readSqliteSnapshot(root, { expectedSha = null, generation: selectedGeneration = null } = {}) {
  if (!DatabaseSync) return undefined;
  const dbPath = path.join(root, SQLITE_FILE);
  const stat = fs.lstatSync(dbPath, { throwIfNoEntry: false });
  if (!stat) return undefined;

  const broken = (error) => ({
    root,
    dir: root,
    meta: null,
    files: {},
    symbols: {},
    graph: {},
    unreadable: [error],
    generation: null,
    legacy: false,
    backend: 'sqlite',
  });

  const pathError = assertSafeSqlitePaths(root);
  if (pathError) return broken(pathError);
  if (selectedGeneration !== null && !GENERATION.test(selectedGeneration)) {
    return broken('invalid selected structural generation');
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    let generation = selectedGeneration;
    if (!generation) {
      const cur = db.prepare('SELECT generation FROM current_generation WHERE id = 1').get();
      generation = cur?.generation || null;
      if (!generation) return null;
    }
    if (!GENERATION.test(generation)) return broken('invalid current structural generation');

    const metaRow = db.prepare(`
      SELECT generation, sha, meta_json, meta_sha
      FROM generations WHERE generation = ?
    `).get(generation);
    if (!metaRow) {
      return selectedGeneration ? broken('selected structural generation missing') : broken('current structural generation missing');
    }

    const meta = parseJsonTable('meta.json', metaRow.meta_json, metaRow.meta_sha);
    if (meta.error) return broken(meta.error);
    if (meta.value.generation !== generation) return broken('meta.json generation mismatch');
    if (expectedSha && meta.value.sha !== expectedSha) return null;

    const row = db.prepare(`
      SELECT files_json, symbols_json, graph_json,
             files_sha, symbols_sha, graph_sha
      FROM generations WHERE generation = ?
    `).get(generation);
    if (!row) {
      return selectedGeneration ? broken('selected structural generation missing') : broken('current structural generation missing');
    }

    const files = parseJsonTable('files.json', row.files_json, row.files_sha);
    const symbols = parseJsonTable('symbols.json', row.symbols_json, row.symbols_sha);
    const graph = parseJsonTable('graph.json', row.graph_json, row.graph_sha);
    const unreadable = [files.error, symbols.error, graph.error].filter(Boolean);

    return {
      root,
      dir: root,
      meta: meta.value,
      files: files.value || {},
      symbols: symbols.value || {},
      graph: graph.value || {},
      unreadable,
      generation,
      legacy: false,
      backend: 'sqlite',
    };
  } catch (error) {
    return broken(error.message);
  } finally {
    try { db?.close(); } catch { /* best-effort close */ }
  }
}
