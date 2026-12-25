import fs from 'fs';
import path from 'path';
import { findEntryByDocid, resolveDocPath } from './recall-rank.mjs';
import { safeResolveUnderRoot } from './path-safe.mjs';
import { readFileNoFollow } from './fs-safe.mjs';
import { getCorpusRoot } from './assets.mjs';
import { assertSourceCurrent, parseSourceReference, sourceContext, sourceHash } from './retrieval/source-evidence.mjs';
import { redactSecrets } from './secret-scan.mjs';
import { externalPlansDir, checkoutRuntimeDir } from './project-layout.mjs';
import { planRecordRoot } from './plan-authority.mjs';
import { installedCorpusHomes, resolveInstalledReference } from './corpus-reference.mjs';
import { resolveWorkspaceAttachmentPlugin } from './workspace-attachment.mjs';

const PACKAGED_REL = /^(skills|agents|instructions)\//;
const RUNTIME_RECORD_REL = /^(?:evidence|reviews|completions|learning|proposals|operations\/plans|intent-observations|consolidation|undo)\/|^(?:promote-ops\.json|context-pack\.md|repo-map\.md|codebase-map\.md|events\.jsonl|runs\.jsonl|session\.json|todo\.json|undo\.jsonl)$/;
// Internal read provenance for the headless adapter; omitted from CLI JSON.
export const READ_SOURCE = Symbol('ae.readSource');

function resolvePackagedRel(relPath, copilotHome) {
  const normalized = path.posix.normalize(String(relPath).replace(/\\/g, '/'));
  if (!PACKAGED_REL.test(normalized)) return null;
  const roots = [];
  if (copilotHome) roots.push(path.resolve(copilotHome));
  try {
    roots.push(getCorpusRoot());
  } catch {
    // Fall through to the workspace when the package corpus is missing.
  }
  for (const root of roots) {
    const fullPath = safeResolveUnderRoot(root, normalized);
    if (fullPath && fs.existsSync(fullPath)) return { fullPath, readRoot: root };
  }
  return null;
}

function resolveReadPointer(fullPath, workspace, copilotHome, home) {
  if (!path.isAbsolute(fullPath)) return null;
  let corpusRoot = null;
  try {
    corpusRoot = getCorpusRoot();
  } catch {
    corpusRoot = null;
  }
  const roots = [{ root: workspace, allow: () => true },
    { root: copilotHome, allow: rel => PACKAGED_REL.test(rel) },
    ...(corpusRoot ? [{ root: corpusRoot, allow: rel => PACKAGED_REL.test(rel) }] : []),
    { root: checkoutRuntimeDir(workspace, { home }), allow: rel => RUNTIME_RECORD_REL.test(rel) },
    { root: externalPlansDir(workspace, { home }), allow: rel => !rel.includes('/') && /\.(?:md|hplan)$/.test(rel) }];
  for (const { root, allow } of roots) {
    if (!root) continue;
    const rel = path.relative(root, fullPath).replace(/\\/g, '/');
    if (!rel || !allow(rel)) continue;
    const safe = safeResolveUnderRoot(root, rel);
    if (safe) return { fullPath: safe, readRoot: root };
  }
  return null;
}

export const GET_DEFAULT_LINES = 40;
export const GET_DEFAULT_MAX_BYTES = 2048;

function truncateUtf8(text, maxBytes) {
  const marker = '\n…(truncated)';
  const markerBytes = Buffer.byteLength(marker);
  if (maxBytes < markerBytes) return new TextDecoder().decode(Buffer.from(marker).subarray(0, maxBytes), { stream: true });
  const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, maxBytes - markerBytes), { stream: true });
  return prefix + marker;
}

export function runGet({ workspace, copilotHome, flags, home, authorizedPlan = null, workspaceOnly = false }) {
  if (flags.reference && (flags.docid || flags.path)) {
    throw Object.assign(new Error('get accepts only one of --reference, --docid, or --path'), { code: 'E_USAGE', exit: 2 });
  }
  const reference = parseSourceReference(flags.docid || flags.path);
  const documentReference = reference.sha256 && reference.path.startsWith('docid:');
  const docid = documentReference ? reference.path.slice('docid:'.length) : flags.docid ? reference.path : null;
  let relPath = flags.path && !documentReference ? reference.path : null;
  const maxLines = flags.lines || GET_DEFAULT_LINES;
  const maxBytes = flags.maxBytes || GET_DEFAULT_MAX_BYTES;
  const offset = Math.max(1, Math.floor(flags.offset || 1));
  const workspaceResolved = path.resolve(workspace);
  const stateHome = home || flags.home || flags.harnessHome;

  let entry = null;
  let fullPath = null;
  let readRoot = null;

  if (flags.reference) {
    let found = resolveInstalledReference(flags.reference, installedCorpusHomes({ copilotHome }));
    if (!found && !flags.copilotHome && !process.env.AE_SKILLS_HOME) {
      const attached = resolveWorkspaceAttachmentPlugin({ workspace: workspaceResolved, home: stateHome });
      if (attached) {
        found = resolveInstalledReference(flags.reference, [attached.pluginRoot]);
      }
    }
    if (!found) {
      throw new Error(`installed reference not found: ${flags.reference}. Pass a path under skills/, agents/, or instructions/ from ae install. Do not search the workspace.`);
    }
    fullPath = found.fullPath;
    readRoot = found.readRoot;
    relPath = found.rel;
    entry = { docid: null, path: found.rel, title: path.basename(found.fullPath) };
  } else if (docid) {
    entry = findEntryByDocid(copilotHome, workspace, docid, { home: stateHome });
    if (!entry) throw new Error(`docid not found in manifest: ${docid}`);
    const resolved = resolveDocPath(copilotHome, workspace, entry, {
      home: stateHome,
    });
    fullPath = resolved?.full ?? null;
    readRoot = resolved?.root ?? null;
  } else if (relPath) {
    const packaged = workspaceOnly
      ? null
      : resolveReadPointer(relPath, workspaceResolved, copilotHome, stateHome) || resolvePackagedRel(relPath, copilotHome);
    if (packaged) {
      fullPath = packaged.fullPath;
      readRoot = packaged.readRoot;
    } else {
      fullPath = safeResolveUnderRoot(workspaceResolved, relPath);
      if (!fullPath) throw new Error(`path escapes workspace: ${relPath}`);
      readRoot = workspaceResolved;
      const normalized = path.posix.normalize(String(relPath).replace(/\\/g, '/')).replace(/^\.\//, '');
      if (!fs.existsSync(fullPath) && RUNTIME_RECORD_REL.test(normalized)) {
        const runtimeDir = checkoutRuntimeDir(workspaceResolved, { home: stateHome });
        const runtimeCandidate = safeResolveUnderRoot(runtimeDir, normalized);
        if (runtimeCandidate) {
          fullPath = runtimeCandidate;
          readRoot = runtimeDir;
        }
      }
    }
    entry = findEntryByDocid(copilotHome, workspace, path.basename(relPath, '.md'), { home: stateHome }) || {
      docid: null,
      path: relPath,
      title: path.basename(relPath),
    };
  } else {
    throw new Error('get requires --docid <id>, --path <relative-path>, or --reference <installed-corpus-path>');
  }

  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error(`file not found for ${docid || relPath}`);
  }

  const rawBytes = readFileNoFollow(fullPath, { root: readRoot, encoding: null });
  if (rawBytes === null) throw new Error(`file not found for ${docid || relPath}`);
  const raw = rawBytes.toString('utf8');
  const sha256 = sourceHash(rawBytes);
  assertSourceCurrent(reference.sha256, sha256);
  const allLines = raw.split(/\r?\n/);
  const start = Math.min(offset - 1, allLines.length);
  const lines = allLines.slice(start, start + maxLines);
  const selectedText = lines.join('\n');
  let excerpt = redactSecrets(selectedText);
  const wasRedacted = excerpt !== selectedText;
  const clipped = Buffer.byteLength(excerpt, 'utf8') > maxBytes;
  if (clipped) {
    excerpt = truncateUtf8(excerpt, maxBytes);
  }
  const sourceExcerpt = wasRedacted ? selectedText : clipped ? excerpt.split('\n…(truncated)')[0] : excerpt;
  const truncated = clipped || start > 0 || start + lines.length < allLines.length;

  const result = {
    docid: entry.docid || entry.id || docid || null,
    path: entry.path || relPath,
    title: entry.title || path.basename(fullPath),
    excerpt,
    bytes: Buffer.byteLength(excerpt, 'utf8'),
    lines: excerpt === '' ? 0 : excerpt.split('\n').length,
    offset,
    totalLines: allLines.length,
    sha256,
    truncated,
    ...(flags.contextVersion === 2 ? {
      context: sourceContext(entry.path || relPath || '', raw, offset),
      evidence: {
        reference: `${docid ? `docid:${docid}` : relPath}@sha256:${sha256}`,
        sha256,
        representationSha256: sourceHash(excerpt),
        redacted: wasRedacted,
        provenance: { root: readRoot, scope: readRoot === workspaceResolved ? 'workspace' : 'external-resource' },
        range: { startLine: offset, endLine: sourceExcerpt ? offset + sourceExcerpt.split('\n').length - 1 : null, partialLastLine: clipped },
      },
    } : {}),
  };
  Object.defineProperty(result, READ_SOURCE, { value: fullPath });
  return result;
}
