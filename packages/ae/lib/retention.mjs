import fs from 'node:fs';
import path from 'node:path';

/** Below this the file is not worth reading to prune. ~1 MiB of JSONL is on the
 * order of ten thousand entries; nobody is served by rewriting less. */
export const PRUNE_MIN_BYTES = 1024 * 1024;

export const DEFAULT_RETENTION_DAYS = 30;
const STALE_LOCK_MS = 30_000;

function sleepMs(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The lock a prune holds and an append respects. Same path derivation on both
 * sides, so the two cannot disagree about which file they are coordinating on. */
export function pruneLockPath(file) {
  return `${file}.prune-lock`;
}

function tryBreakStaleLock(lockPath, { staleMs = STALE_LOCK_MS, fsImpl = fs } = {}) {
  const statFn = fsImpl.lstatSync || fsImpl.statSync;
  if (typeof statFn !== 'function') return 'fresh';
  let st;
  try {
    st = statFn.call(fsImpl, lockPath);
  } catch (error) {
    return error?.code === 'ENOENT' ? 'broken' : 'fresh';
  }
  if (st.isSymbolicLink?.() || (typeof st.isFile === 'function' && !st.isFile())) {
    return 'unsafe';
  }
  if (Date.now() - st.mtimeMs <= staleMs) return 'fresh';
  if (typeof fsImpl.readFileSync === 'function') {
    try {
      const raw = String(fsImpl.readFileSync(lockPath, 'utf8')).trim();
      const match = /^(\d+)$/.exec(raw);
      if (match) {
        const pid = Number(match[1]);
        if (Number.isSafeInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            return 'live';
          } catch (killErr) {
            if (killErr?.code !== 'ESRCH') return 'live';
          }
        }
      }
    } catch {
      /* treat unreadable/disappearing stale lock as breakable */
    }
  }
  try {
    fsImpl.unlinkSync(lockPath);
  } catch {
    return 'fresh';
  }
  return 'broken';
}

export function appendGuarded(file, line, { retries = 40, waitMs = 5, staleMs = STALE_LOCK_MS, fsImpl = fs } = {}) {
  const lockPath = pruneLockPath(file);
  let held = null;
  for (let i = 0; i < retries; i += 1) {
    try {
      held = fsImpl.openSync(lockPath, 'wx');
      if (typeof fsImpl.writeSync === 'function') {
        try { fsImpl.writeSync(held, `${process.pid}\n`); } catch { /* best effort */ }
      }
      break;
    } catch {
      const outcome = tryBreakStaleLock(lockPath, { staleMs, fsImpl });
      if (outcome === 'broken') continue;
      if (outcome === 'unsafe') break;
      sleepMs(waitMs);
    }
  }
  try {
    fsImpl.appendFileSync(file, line, 'utf8');
  } finally {
    if (held !== null) {
      try { fsImpl.closeSync(held); } catch { /* already closed */ }
      try { fsImpl.unlinkSync(lockPath); } catch { /* already gone */ }
    }
  }
}

const pruned = new Set();

export function resetRetentionState() {
  pruned.clear();
}

function cutoffIso(retentionDays, now) {
  return new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();
}

export function pruneJournalFile(file, {
  retentionDays = DEFAULT_RETENTION_DAYS,
  now = Date.now(),
  minBytes = PRUNE_MIN_BYTES,
  oncePerProcess = true,
  markerFor = null,
  staleMs = STALE_LOCK_MS,
} = {}) {
  if (oncePerProcess && pruned.has(file)) return { removed: 0, kept: 0, skipped: true };
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { removed: 0, kept: 0, skipped: true };
  }
  if (oncePerProcess) pruned.add(file);
  if (size < minBytes) return { removed: 0, kept: 0, skipped: true };

  const cutoffMs = now - retentionDays * 24 * 60 * 60 * 1000;
  const cutoff = cutoffIso(retentionDays, now);
  const lockPath = pruneLockPath(file);
  let lockFd = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(lockFd, `${process.pid}\n`); } catch { /* best effort */ }
      break;
    } catch {
      if (attempt === 0 && tryBreakStaleLock(lockPath, { staleMs }) === 'broken') continue;
      return { removed: 0, kept: 0, skipped: true };
    }
  }
  if (lockFd === null) return { removed: 0, kept: 0, skipped: true };

  try {
    let snapshot;
    try {
      snapshot = fs.statSync(file);
    } catch {
      return { removed: 0, kept: 0, skipped: true };
    }
    const currentLines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const parsed = currentLines.map((line) => {
      try {
        const record = JSON.parse(line);
        const at = Date.parse(record?.ts);
        return { line, record, at: Number.isFinite(at) ? at : null };
      } catch {
        return { line, record: null, at: null };
      }
    });

    const newestByRun = new Map();
    for (const entry of parsed) {
      const id = entry.record?.run;
      if (!id) continue;
      const current = newestByRun.get(id);
      if (entry.at === null) newestByRun.set(id, Infinity);
      else if (current === undefined || entry.at > current) newestByRun.set(id, entry.at);
    }

    const finalLines = [];
    let removed = 0;
    for (const entry of parsed) {
      const id = entry.record?.run;
      const age = id ? newestByRun.get(id) : entry.at;
      if (age !== null && age !== undefined && Number.isFinite(age) && age < cutoffMs) {
        removed += 1;
        continue;
      }
      finalLines.push(entry.line);
    }
    if (removed === 0) return { removed: 0, kept: finalLines.length, skipped: false };

    if (markerFor) finalLines.push(JSON.stringify(markerFor({ removed, cutoff })));

    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.prune-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, finalLines.length ? `${finalLines.join('\n')}\n` : '', 'utf8');

    const currentStat = fs.statSync(file);
    if (currentStat.size !== snapshot.size || currentStat.mtimeMs !== snapshot.mtimeMs || currentStat.ino !== snapshot.ino) {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      return { removed: 0, kept: 0, skipped: true, abandoned: 'the journal changed while pruning' };
    }
    fs.renameSync(tmp, file);
    return { removed, kept: finalLines.length, skipped: false };
  } finally {
    fs.closeSync(lockFd);
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* best effort */
    }
  }
}
