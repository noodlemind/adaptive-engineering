import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestors } from './fs-safe.mjs';

const RECEIPT = '.ae-home-migration.json';
const COPILOT_STATE_DIRS = ['projects', 'plans', 'knowledge', 'trust-index', 'checkouts', 'index', 'capabilities', 'telemetry', 'secrets', 'domains'];
const COPILOT_STATE_FILES = ['user-grants.yaml', 'storage-aliases.json'];

function fail(message) {
  return Object.assign(new Error(message), { code: 'E_MIGRATE_HOME', exit: 1 });
}

function isCopilotHome(source) {
  const hasEntry = name => Boolean(fs.lstatSync(path.join(source, name), { throwIfNoEntry: false }));
  if (['.harness-lock.json', '.ae-bin', '.harness-bin'].some(hasEntry)) return true;
  return hasEntry('agents') && hasEntry('skills');
}

function fileDigest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(fd), hash = crypto.createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    if (!before.isFile()) throw fail(`not a regular file: ${file}`);
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
    const after = fs.fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw fail('source changed during migration; stop writers and retry');
    return { bytes: before.size, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function inventory(root, { copilotHome = false } = {}) {
  const files = [], directories = [], namespaces = [], skippedHostEntries = [];
  function walk(rel) {
    const full = path.join(root, rel), stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw fail(`symlinks are not migrated: ${rel || root}`);
    if (stat.isDirectory()) {
      const name = path.basename(rel);
      if (/^\..*\.lock$/.test(name) || name === '.lock' || name === '.snapshot-lock' || name === 'locks' && fs.readdirSync(full).length) throw fail(`possible active writer at ${rel}; stop writers and release locks first`);
      directories.push(rel);
      for (const entry of fs.readdirSync(full).sort()) walk(path.join(rel, entry));
    } else if (stat.isFile()) files.push({ path: rel, ...fileDigest(full) });
    else throw fail(`special files are not migrated: ${rel}`);
  }
  if (!copilotHome) {
    walk('');
    return { files, directories, namespaces, skippedHostEntries };
  }
  directories.push('');
  for (const name of fs.readdirSync(root).sort()) {
    if (COPILOT_STATE_DIRS.includes(name) || COPILOT_STATE_FILES.includes(name)) {
      namespaces.push(name);
      walk(name);
    } else if (name === 'harness') {
      const harnessDir = path.join(root, 'harness');
      const harnessStat = fs.lstatSync(harnessDir);
      const cfgRel = path.join('harness', 'config.yaml');
      if (!harnessStat.isSymbolicLink() && harnessStat.isDirectory() && fs.lstatSync(path.join(root, cfgRel), { throwIfNoEntry: false })) {
        namespaces.push('harness');
        directories.push('harness');
        walk(cfgRel);
      } else {
        skippedHostEntries.push(name);
      }
    } else {
      skippedHostEntries.push(name);
    }
  }
  return { files, directories, namespaces, skippedHostEntries };
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function shellQuotePath(value) {
  if (/^[A-Za-z0-9_./:@%+=,\\-]+$/.test(value)) return value;
  if (process.platform === 'win32') return `"${value.replaceAll('"', '\\"')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function migrateHome({ from, to, dryRun = false, merge = false }) {
  const sourcePath = path.resolve(from), targetPath = path.resolve(to);
  if (fs.lstatSync(sourcePath).isSymbolicLink()) throw fail('source home must be a real directory');
  const source = fs.realpathSync(sourcePath);
  const parentPath = path.dirname(targetPath);
  let parent;
  try {
    parent = fs.realpathSync(parentPath);
  } catch (error) {
    if (error?.code === 'ENOENT') throw fail(`destination parent directory does not exist: ${parentPath}`);
    throw error;
  }
  const target = path.join(parent, path.basename(targetPath));
  if (source === target || source.startsWith(target + path.sep) || target.startsWith(source + path.sep)) throw fail('source and destination homes must not overlap');
  if (!fs.statSync(source).isDirectory()) throw fail('source home must be a directory');
  const copilotHome = isCopilotHome(source);
  const sourceKind = copilotHome ? 'copilot-home' : 'state-home';
  const scanned = inventory(source, { copilotHome });
  const snapshot = { files: scanned.files, directories: scanned.directories };
  const sourceDigest = digest(snapshot);
  if (snapshot.files.some(entry => entry.path === RECEIPT)) throw fail('source is already a migrated home; select its original backup');
  const quotedTarget = shellQuotePath(target);
  const base = {
    source, target, backup: source, sourceKind,
    ...(copilotHome ? { namespaces: scanned.namespaces, skippedHostEntries: scanned.skippedHostEntries } : {}),
    files: snapshot.files.length,
    bytes: snapshot.files.reduce((sum, entry) => sum + entry.bytes, 0),
    sourceDigest,
    next: [
      `Set AE_HOME=${quotedTarget} and remove a conflicting HARNESS_HOME setting.`,
      `If you use VS Code or a native host, refresh its binding: ae --ae-home ${quotedTarget} upgrade (or ae --ae-home ${quotedTarget} upgrade --host <id>).`,
      'Reload editor windows and run ae orient for each active checkout.',
      'Run ae index and ae index --structural for each checkout; rerun review and verify for active work.',
    ],
  };
  if (copilotHome && snapshot.files.length === 0) {
    return { ...base, dryRun, unchanged: true, ...(merge ? { merge: true, copied: [], alreadyPresent: [], conflicts: [] } : {}) };
  }
  const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw fail(merge ? 'destination must be a real directory' : 'destination must be an absent or empty real directory');
    if (merge) {
      const toCopy = [], alreadyPresent = [], conflicts = [];
      for (const entry of snapshot.files) {
        const dest = path.join(target, entry.path);
        if (!assertNoSymlinkAncestors(target, entry.path)) {
          conflicts.push({ path: entry.path, reason: 'destination is symlinked or unsafe' });
          continue;
        }
        const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (!destStat) {
          toCopy.push(entry);
        } else if (!destStat.isFile() || destStat.isSymbolicLink()) {
          conflicts.push({ path: entry.path, reason: 'destination is not a regular file' });
        } else {
          const destDigest = fileDigest(dest);
          if (destDigest.sha256 === entry.sha256) alreadyPresent.push(entry.path);
          else conflicts.push({ path: entry.path, reason: 'destination differs' });
        }
      }
      if (dryRun) {
        return {
          ...base,
          merge: true,
          dryRun: true,
          unchanged: toCopy.length === 0 && conflicts.length === 0,
          copied: toCopy.map(entry => entry.path),
          alreadyPresent,
          conflicts,
        };
      }
      const beforeScanned = inventory(source, { copilotHome });
      if (digest({ files: beforeScanned.files, directories: beforeScanned.directories }) !== sourceDigest) {
        throw fail('source changed during migration; stop writers and retry');
      }
      const copied = [];
      for (const entry of toCopy) {
        const input = path.join(source, entry.path);
        const output = path.join(target, entry.path);
        fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
        fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(output, fs.statSync(input).mode & 0o777);
        if (fileDigest(output).sha256 !== entry.sha256) {
          throw fail(`copied file verification failed for ${entry.path}; stop writers and retry`);
        }
        copied.push(entry.path);
      }
      const afterScanned = inventory(source, { copilotHome });
      if (digest({ files: afterScanned.files, directories: afterScanned.directories }) !== sourceDigest) {
        throw fail('source changed during migration; stop writers and retry');
      }
      return {
        ...base,
        merge: true,
        dryRun: false,
        unchanged: copied.length === 0 && conflicts.length === 0,
        copied,
        alreadyPresent,
        conflicts,
      };
    }
    let prior;
    try {
      const receiptPath = path.join(target, RECEIPT);
      if (fs.lstatSync(receiptPath).isFile() && !fs.lstatSync(receiptPath).isSymbolicLink()) prior = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    } catch { /* an unrecognized destination is never merged */ }
    if (prior?.schema === 1 && prior.source === source && prior.target === target && prior.sourceDigest === sourceDigest) {
      return { ...base, dryRun, unchanged: true, receipt: path.join(target, RECEIPT) };
    }
    if (fs.readdirSync(target).length) throw fail('destination is populated or the source changed since migration; refusing to merge or overwrite');
  }
  if (dryRun) return { ...base, dryRun: true, unchanged: false };
  const staging = fs.mkdtempSync(path.join(parent, '.ae-migrate-'));
  try {
    for (const rel of snapshot.directories) if (rel) fs.mkdirSync(path.join(staging, rel), { recursive: true, mode: 0o700 });
    for (const entry of snapshot.files) {
      const input = path.join(source, entry.path), output = path.join(staging, entry.path);
      fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(output, fs.statSync(input).mode & 0o777);
    }
    const afterScanned = inventory(source, { copilotHome });
    const afterSnapshot = { files: afterScanned.files, directories: afterScanned.directories };
    const stagedScanned = inventory(staging);
    const stagedSnapshot = { files: stagedScanned.files, directories: stagedScanned.directories };
    if (digest(afterSnapshot) !== sourceDigest || digest(stagedSnapshot) !== sourceDigest) throw fail('source or copy changed; nothing published, stop writers and retry');
    const receipt = { schema: 1, ...base, completedAt: new Date().toISOString(), inventory: snapshot };
    fs.writeFileSync(path.join(staging, RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (targetStat) fs.rmdirSync(target);
    fs.renameSync(staging, target);
    return { ...base, dryRun: false, unchanged: false, receipt: path.join(target, RECEIPT) };
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
