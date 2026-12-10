import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnGitSync } from '../../corpus/hooks/lib/git-executable.mjs';
import { assertNoSymlinkAncestors, readFileNoFollow } from '../fs-safe.mjs';
import { loadConfiguredChecks } from '../plan-readiness.mjs';
import { matchesGlob } from '../structural/factory-audit.mjs';

function git(workspace, args) {
  const res = spawnGitSync(['-c', 'core.quotepath=false', '-C', workspace, ...args], { encoding: 'utf8', timeout: 10_000 });
  return res.status === 0 ? res.stdout : null;
}

function parseDirtyPaths(porcelainText) {
  if (!porcelainText) return [];
  const files = [];
  for (const rawLine of porcelainText.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const entry = rawLine.slice(3).trim();
    const arrow = entry.indexOf(' -> ');
    const rel = arrow === -1 ? entry : entry.slice(arrow + 4);
    if (rel) files.push(rel.replace(/^"(.*)"$/, '$1').replaceAll('\\', '/'));
  }
  return files;
}

function safeFileHash(workspace, rel) {
  if (!rel || !assertNoSymlinkAncestors(workspace, rel)) return null;
  const full = path.join(workspace, rel);
  if (!fs.lstatSync(full, { throwIfNoEntry: false })) return null;
  const bytes = readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024, encoding: null });
  if (bytes === null) return null;
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** Inspect registered `proof: formal` checks for spec integrity and sync_commit..HEAD drift. */
export function inspectFormalChecks({ workspace, home } = {}) {
  const configured = loadConfiguredChecks(workspace, { home });
  const headRaw = git(workspace, ['rev-parse', 'HEAD']);
  const head = headRaw ? headRaw.trim() : null;
  const dirtyFiles = parseDirtyPaths(git(workspace, ['status', '--porcelain', '--untracked-files=normal']));

  if (configured.error || !configured.checks) {
    return {
      schema: 1,
      head,
      configError: configured.error || null,
      total: 0,
      staleCount: 0,
      checks: [],
    };
  }

  const diffCache = new Map();
  const commitCountCache = new Map();
  const items = [];

  for (const [name, config] of Object.entries(configured.checks).sort(([a], [b]) => a.localeCompare(b))) {
    if (config?.proof !== 'formal') continue;
    const formal = config.formal && typeof config.formal === 'object' ? config.formal : {};
    const spec = typeof formal.spec === 'string' ? formal.spec : null;
    const specHash = spec ? safeFileHash(workspace, spec) : null;
    const coveredFiles = Array.isArray(formal.covered_files) ? formal.covered_files : [];
    const syncCommit = typeof formal.sync_commit === 'string' ? formal.sync_commit : null;

    let commitsSinceSync = null;
    let changedSinceSync = [];
    let historyUnavailable = false;

    if (syncCommit && head) {
      const resolvedSync = git(workspace, ['rev-parse', '--verify', `${syncCommit}^{commit}`])?.trim() || null;
      if (!resolvedSync) {
        historyUnavailable = true;
      } else if (resolvedSync === head) {
        commitsSinceSync = 0;
      } else {
        if (!commitCountCache.has(resolvedSync)) {
          const countOut = git(workspace, ['rev-list', '--count', `${resolvedSync}..HEAD`]);
          commitCountCache.set(resolvedSync, countOut !== null && /^\d+$/.test(countOut.trim()) ? Number(countOut.trim()) : null);
        }
        commitsSinceSync = commitCountCache.get(resolvedSync);
        if (!diffCache.has(resolvedSync)) {
          const diffOut = git(workspace, ['diff', '--name-only', `${resolvedSync}..HEAD`]);
          diffCache.set(
            resolvedSync,
            diffOut === null ? null : diffOut.split(/\r?\n/).map((s) => s.trim().replaceAll('\\', '/')).filter(Boolean),
          );
        }
        const committedChanged = diffCache.get(resolvedSync);
        if (committedChanged === null) historyUnavailable = true;
        else changedSinceSync = committedChanged;
      }
    }

    const candidateChanged = new Set([...changedSinceSync, ...dirtyFiles]);
    const matchedChangedFiles = coveredFiles.length
      ? [...candidateChanged].filter((rel) => coveredFiles.some((pattern) => matchesGlob(rel, pattern))).sort()
      : [];
    const specModified = Boolean(spec && candidateChanged.has(spec.replaceAll('\\', '/')));

    let status = 'in-sync';
    let reason = 'Covered files and formal spec match sync commit.';
    if (spec && specHash === null) {
      status = 'missing-spec';
      reason = `Declared spec missing or unreadable: ${spec}`;
    } else if (historyUnavailable) {
      status = 'stale';
      reason = `Recorded sync_commit ${syncCommit} could not be resolved against HEAD`;
    } else if (coveredFiles.length > 0 && !syncCommit) {
      status = 'untracked-sync';
      reason = 'covered_files declared without formal.sync_commit; run maintenance to establish sync baseline';
    } else if (matchedChangedFiles.length > 0 || specModified) {
      status = 'stale';
      const touched = [...new Set([...(specModified ? [spec] : []), ...matchedChangedFiles])];
      reason = `${touched.length} covered/spec file(s) changed since ${syncCommit || 'last sync'}: ${touched.slice(0, 5).join(', ')}`;
    }

    items.push({
      id: name,
      tool: formal.tool || null,
      spec,
      specHash,
      coveredFiles,
      syncCommit,
      bounds: formal.bounds || null,
      negativeControl: formal.negative_control || null,
      status,
      reason,
      commitsSinceSync,
      changedCoveredFiles: matchedChangedFiles,
      specModified,
    });
  }

  return {
    schema: 1,
    head,
    configError: null,
    total: items.length,
    staleCount: items.filter((item) => item.status === 'stale' || item.status === 'missing-spec').length,
    checks: items,
  };
}
