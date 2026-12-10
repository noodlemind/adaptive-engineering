import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { LEARNINGS_DATA_PREAMBLE } from './context-pack.mjs';
import { inspectFormalChecks } from './formal/status.mjs';
import { assertNoSymlinkAncestors, readFileNoFollow, writeFileContained } from './fs-safe.mjs';
import { inertLine } from './knowledge/store.mjs';
import { projectStoreDir } from './project-layout.mjs';
import { redactSecrets } from './secret-scan.mjs';
import { EXIT } from './style.mjs';
import { createWorkspacePort, resolveBlinkSettings, scanStringsForSecrets } from './workspace-port.mjs';

export const REPO_KB_SECTIONS = Object.freeze([
  'overview',
  'architecture',
  'flows',
  'state-machines',
  'health-and-gaps',
]);

const SECTION_RE = /^[a-z0-9][a-z0-9-]{0,48}$/;
const MAX_KB_BYTES = 512 * 1024;
const KB_SYNC_FILE = 'kb-sync.json';
const KB_DIR_REL = 'repo-kb';

function usageError(message, hint = 'ae help kb') {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function git(workspace, args) {
  const res = spawnGitSync(['-c', 'core.quotepath=false', '-C', workspace, ...args], { encoding: 'utf8', timeout: 10_000 });
  return res.status === 0 ? res.stdout : null;
}

function validateSectionName(section) {
  const clean = String(section || '').trim();
  if (!clean || !SECTION_RE.test(clean)) {
    throw usageError(
      `Invalid Repo KB section ${JSON.stringify(section)}`,
      `Use lowercase slug or standard section: ${REPO_KB_SECTIONS.join(', ')}`,
    );
  }
  return clean;
}

export function kbSyncPath(workspace, { home } = {}) {
  return path.join(projectStoreDir(workspace, { home }), KB_SYNC_FILE);
}

export function repoKbDir(workspace, { home } = {}) {
  return path.join(projectStoreDir(workspace, { home }), KB_DIR_REL);
}

export function readKbSync(workspace, { home } = {}) {
  const storeRoot = projectStoreDir(workspace, { home });
  const file = path.join(storeRoot, KB_SYNC_FILE);
  if (!assertNoSymlinkAncestors(storeRoot, KB_SYNC_FILE)) return null;
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const raw = readFileNoFollow(file, { root: storeRoot, maxBytes: 256 * 1024 });
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeKbSync(workspace, data, { home } = {}) {
  const storeRoot = projectStoreDir(workspace, { home });
  fs.mkdirSync(storeRoot, { recursive: true });
  if (!writeFileContained(storeRoot, KB_SYNC_FILE, `${JSON.stringify(data, null, 2)}\n`, { durable: true })) {
    throw Object.assign(new Error(`Unable to write Repo KB sync watermark: ${kbSyncPath(workspace, { home })}`), {
      code: 'E_IO',
      exit: 1,
    });
  }
}

function formatKbPage({ section, content, syncCommit, branch, syncedAt }) {
  const body = String(content || '').trim();
  const stripped = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
  const frontmatter = YAML.stringify({
    kind: 'repo-kb',
    section,
    status: 'active',
    sync_commit: syncCommit || null,
    branch: branch || null,
    synced_at: syncedAt,
  }).trimEnd();
  return `---\n${frontmatter}\n---\n\n${stripped}\n`;
}

/** Inspect git & formal drift since the last Repo KB sync watermark. */
export function repoKbDelta({ workspace, home, copilotHome, blinkHome, blinkBin } = {}) {
  const watermark = readKbSync(workspace, { home });
  const headCommit = git(workspace, ['rev-parse', 'HEAD'])?.trim() || null;
  const branchRaw = git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : null;
  const syncCommit = typeof watermark?.syncCommit === 'string' && watermark.syncCommit ? watermark.syncCommit : null;
  const settings = resolveBlinkSettings({ workspace, copilotHome, home, blinkHome, blinkBin });
  const formalStatus = inspectFormalChecks({ workspace, home });

  let commitsSinceSync = null;
  let mergesSinceSync = null;
  let changedFiles = [];
  let totalChangedFiles = 0;
  let recentCommits = [];
  let historyUnavailable = false;

  if (syncCommit && headCommit) {
    const resolvedSync = git(workspace, ['rev-parse', '--verify', `${syncCommit}^{commit}`])?.trim() || null;
    if (!resolvedSync) {
      historyUnavailable = true;
    } else if (resolvedSync === headCommit) {
      commitsSinceSync = 0;
      mergesSinceSync = 0;
    } else {
      const revRange = `${resolvedSync}..HEAD`;
      const countRaw = git(workspace, ['rev-list', '--count', revRange]);
      const mergeCountRaw = git(workspace, ['rev-list', '--count', '--merges', revRange]);
      const diffRaw = git(workspace, ['diff', '--name-only', revRange]);
      const logRaw = git(workspace, ['log', '--oneline', '-n', '15', revRange]);

      if (countRaw === null || diffRaw === null) {
        historyUnavailable = true;
      } else {
        commitsSinceSync = /^\d+$/.test(countRaw.trim()) ? Number(countRaw.trim()) : null;
        mergesSinceSync = mergeCountRaw && /^\d+$/.test(mergeCountRaw.trim()) ? Number(mergeCountRaw.trim()) : null;
        const allChanged = diffRaw.split(/\r?\n/).map((line) => line.trim().replaceAll('\\', '/')).filter(Boolean);
        totalChangedFiles = allChanged.length;
        changedFiles = allChanged.slice(0, 50);
        if (logRaw) {
          recentCommits = logRaw
            .split(/\r?\n/)
            .map((line) => inertLine(redactSecrets(line)).trim())
            .filter(Boolean)
            .slice(0, 15);
        }
      }
    }
  }

  const staleFormalChecks = (formalStatus?.checks || [])
    .filter((item) => item.status === 'stale' || item.status === 'missing-spec')
    .map((item) => ({
      id: item.id,
      status: item.status,
      changedCoveredFiles: item.changedCoveredFiles,
    }));

  const initialized = Boolean(watermark);
  const refreshRecommended = !initialized
    || historyUnavailable
    || (typeof commitsSinceSync === 'number' && commitsSinceSync > 0)
    || staleFormalChecks.length > 0;

  return {
    schema: 1,
    initialized,
    backend: watermark?.backend || (settings.configured ? 'blink' : 'ae-home'),
    notebook: settings.configured ? settings.notebook : null,
    syncCommit,
    headCommit,
    branch,
    syncedAt: watermark?.syncedAt || null,
    sections: Array.isArray(watermark?.sections) ? watermark.sections : [],
    summary: watermark?.summary ? inertLine(redactSecrets(String(watermark.summary))) : null,
    knownGaps: Array.isArray(watermark?.knownGaps)
      ? watermark.knownGaps.map((g) => inertLine(redactSecrets(String(g)))).slice(0, 20)
      : [],
    commitsSinceSync,
    mergesSinceSync,
    historyUnavailable,
    changedFiles,
    totalChangedFiles,
    recentCommits,
    staleFormalChecks,
    refreshRecommended,
  };
}

/** Persist one or more Repo KB sections to Blink (when configured) or external AE home and update kb-sync.json. */
export function syncRepoKb({
  workspace,
  home,
  copilotHome,
  section = null,
  content = null,
  sections = null,
  summary = null,
  knownGaps = null,
  blinkHome = null,
  blinkBin = null,
  client = null,
} = {}) {
  const entries = {};
  if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
    for (const [k, v] of Object.entries(sections)) {
      if (v === undefined || v === null) continue;
      entries[validateSectionName(k)] = String(v);
    }
  }
  if (section !== null || content !== null) {
    const cleanName = validateSectionName(section);
    if (content === null || !String(content).trim()) {
      throw usageError(`Section ${cleanName} requires non-empty content`);
    }
    entries[cleanName] = String(content);
  }
  const entryNames = Object.keys(entries);
  if (entryNames.length === 0) {
    throw usageError('ae kb sync requires --section <name> with stdin/file content or a JSON { sections } payload');
  }

  const secretCheck = scanStringsForSecrets([
    ...Object.values(entries),
    summary,
    ...(Array.isArray(knownGaps) ? knownGaps : []),
  ]);
  if (!secretCheck.ok) {
    throw Object.assign(new Error(`Refused to persist secret-shaped Repo KB content: ${secretCheck.reason}`), {
      code: 'E_SECRET',
      exit: 1,
    });
  }

  const headCommit = git(workspace, ['rev-parse', 'HEAD'])?.trim() || null;
  const branchRaw = git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : null;
  const syncedAt = new Date().toISOString();
  const prior = readKbSync(workspace, { home });
  const settings = resolveBlinkSettings({ workspace, copilotHome, home, blinkHome, blinkBin });
  const useBlink = Boolean(client || settings.configured);
  const storeRoot = projectStoreDir(workspace, { home });
  const written = [];

  if (useBlink) {
    const port = createWorkspacePort({
      workspace,
      copilotHome,
      home,
      blinkHome,
      blinkBin,
      client,
    });
    for (const sec of entryNames) {
      const relPath = `kb/${sec}.md`;
      const formatted = formatKbPage({ section: sec, content: entries[sec], syncCommit: headCommit, branch, syncedAt });
      const existing = port.getDocument({ target: relPath, allowMissing: true });
      const putRes = port.putDocument({
        relPath,
        content: formatted,
        expectRev: existing?.rev || 'none',
      });
      if (!putRes.ok) {
        throw Object.assign(new Error(putRes.reason || `Failed to write ${relPath} to Blink`), {
          code: putRes.code || 'E_IO',
          exit: 1,
        });
      }
      try {
        port.appendTrail({
          target: relPath,
          op: 'kb_sync',
          actor: 'ae',
          prevRev: existing?.rev,
          newRev: putRes.receipt?.rev,
          note: `head:${headCommit || 'unborn'}`,
        });
      } catch {
        // Trail audit append is best-effort for custom/mocked clients without breaking sync.
      }
      written.push({ section: sec, target: relPath, rev: putRes.receipt?.rev || null, backend: 'blink' });
    }
  } else {
    fs.mkdirSync(repoKbDir(workspace, { home }), { recursive: true });
    for (const sec of entryNames) {
      const rel = path.posix.join(KB_DIR_REL, `${sec}.md`);
      const formatted = formatKbPage({ section: sec, content: entries[sec], syncCommit: headCommit, branch, syncedAt });
      if (!writeFileContained(storeRoot, rel, formatted, { durable: true })) {
        throw Object.assign(new Error(`Unable to write Repo KB section: ${rel}`), { code: 'E_IO', exit: 1 });
      }
      written.push({ section: sec, target: path.join(storeRoot, rel), rev: null, backend: 'ae-home' });
    }
  }

  const mergedSections = [...new Set([...(Array.isArray(prior?.sections) ? prior.sections : []), ...entryNames])].sort();
  const nextWatermark = {
    schema: 1,
    backend: useBlink ? 'blink' : 'ae-home',
    notebook: useBlink ? settings.notebook : null,
    syncCommit: headCommit,
    branch,
    syncedAt,
    sections: mergedSections,
    summary: summary !== null ? String(summary) : (prior?.summary ?? null),
    knownGaps: Array.isArray(knownGaps) ? knownGaps.map(String) : (prior?.knownGaps ?? []),
  };
  writeKbSync(workspace, nextWatermark, { home });

  return {
    schema: 1,
    ok: true,
    backend: nextWatermark.backend,
    notebook: nextWatermark.notebook,
    syncCommit: headCommit,
    branch,
    syncedAt,
    sections: mergedSections,
    written,
  };
}

/** Read stored Repo KB sections (framed as untrusted data) alongside live delta status. */
export function showRepoKb({
  workspace,
  home,
  copilotHome,
  section = null,
  blinkHome = null,
  blinkBin = null,
  client = null,
} = {}) {
  const delta = repoKbDelta({ workspace, home, copilotHome, blinkHome, blinkBin });
  const settings = resolveBlinkSettings({ workspace, copilotHome, home, blinkHome, blinkBin });
  const useBlink = Boolean(client || settings.configured);
  const storeRoot = projectStoreDir(workspace, { home });
  const requested = section ? [validateSectionName(section)] : (delta.sections.length ? delta.sections : [...REPO_KB_SECTIONS]);
  const docs = [];

  if (useBlink) {
    const port = createWorkspacePort({ workspace, copilotHome, home, blinkHome, blinkBin, client });
    for (const sec of requested) {
      const relPath = `kb/${sec}.md`;
      const doc = port.getDocument({ target: relPath, allowMissing: true });
      if (!doc) continue;
      const rawBody = redactSecrets(doc.body || '');
      docs.push({
        section: sec,
        target: relPath,
        rev: doc.rev || null,
        frontmatter: doc.frontmatter || {},
        contentTrust: 'untrusted',
        framedPreview: `${LEARNINGS_DATA_PREAMBLE}\n\n${rawBody}`,
      });
    }
  } else {
    for (const sec of requested) {
      const rel = path.posix.join(KB_DIR_REL, `${sec}.md`);
      if (!assertNoSymlinkAncestors(storeRoot, rel)) continue;
      const full = path.join(storeRoot, rel);
      if (!fs.lstatSync(full, { throwIfNoEntry: false })) continue;
      const raw = readFileNoFollow(full, { root: storeRoot, maxBytes: MAX_KB_BYTES });
      if (raw === null) continue;
      const safe = redactSecrets(raw);
      docs.push({
        section: sec,
        target: full,
        rev: null,
        contentTrust: 'untrusted',
        framedPreview: `${LEARNINGS_DATA_PREAMBLE}\n\n${safe}`,
      });
    }
  }

  return {
    schema: 1,
    delta,
    count: docs.length,
    docs,
  };
}
