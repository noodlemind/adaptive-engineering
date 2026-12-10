import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { eventPath } from './events.mjs';
import { harnessGlobalHome } from './paths.mjs';
import { createRedactor, redactedJson } from './redact.mjs';

const MAX_STORE_BYTES = 5 * 1024 * 1024; // per-project cap; oldest lines rotated out
const KEEP_LINES_ON_ROTATE = 5000;

function telemetryDir() {
  return path.join(harnessGlobalHome(), 'telemetry');
}

function sanitizeSlug(raw) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'unknown';
  return cleaned;
}

/** Extract a credential-free, filesystem-safe slug from a git remote URL. */
export function slugFromRemoteUrl(url, workspace = '') {
  const trimmed = String(url || '').trim();
  let repoPath = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      repoPath = new URL(trimmed).pathname;
    } catch {
      repoPath = '';
    }
  } else if (trimmed.includes(':')) {
    const withoutUser = trimmed.replace(/^[^/:]+@/, '');
    const colon = withoutUser.indexOf(':');
    if (colon !== -1) repoPath = withoutUser.slice(colon + 1);
  }
  const segments = repoPath
    .replace(/\.git$/i, '')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..');
  if (segments.length >= 2) {
    return sanitizeSlug(segments.slice(-2).join('-'));
  }
  if (segments.length === 1) {
    return sanitizeSlug(segments[0]);
  }
  return sanitizeSlug(workspace ? path.basename(path.resolve(workspace)) : '');
}

/** Stable, filesystem-safe project slug from the git remote, else the dir name. */
export function projectSlug(workspace) {
  const remote = spawnGitSync(['-C', workspace, 'config', '--get', 'remote.origin.url'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const url = remote.status === 0 ? remote.stdout.trim() : '';
  return slugFromRemoteUrl(url, workspace);
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function rotateIfNeeded(file, redactor) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_STORE_BYTES) {
      const kept = readJsonl(file).slice(-KEEP_LINES_ON_ROTATE);
      fs.writeFileSync(file, kept.map((e) => redactedJson(e, { redactor })).join('\n') + '\n', 'utf8');
    }
  } catch {
    // Rotation is best-effort; a failed rotate must not block reporting.
  }
}

/** Copy this workspace's events into the global store, deduped by event id. */
export function syncWorkspaceEvents({ workspace, home }) {
  const redactor = createRedactor();
  const local = readJsonl(eventPath(workspace, { home }));
  const dir = telemetryDir();
  fs.mkdirSync(dir, { recursive: true });
  const slug = projectSlug(workspace);
  const file = path.join(dir, `${slug}.jsonl`);
  const existingIds = new Set(readJsonl(file).map((e) => e.id).filter(Boolean));
  const fresh = local.filter((e) => e.id && !existingIds.has(e.id)).map((e) => ({ ...e, project: slug }));
  if (fresh.length) {
    fs.appendFileSync(file, fresh.map((e) => redactedJson(e, { redactor })).join('\n') + '\n', 'utf8');
    rotateIfNeeded(file, redactor);
  }
  return { added: fresh.length, file, slug };
}

/** Merge every project's telemetry from the global store. */
export function readGlobalEvents() {
  const dir = telemetryDir();
  if (!fs.existsSync(dir)) return [];
  const events = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.jsonl')) events.push(...readJsonl(path.join(dir, name)));
  }
  return events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}
