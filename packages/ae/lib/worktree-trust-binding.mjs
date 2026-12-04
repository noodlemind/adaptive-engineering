import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { gitMetadataEnvironment } from '../corpus/hooks/lib/product-diff.mjs';
import { assertNoSymlinkAncestors, canonicalPath, readFileNoFollow } from './fs-safe.mjs';

const MAX_POINTER_BYTES = 4096;

function git(workspace, args) {
  const result = spawnGitSync(['--no-pager', '-c', 'core.fsmonitor=false', ...args], {
    cwd: workspace, env: gitMetadataEnvironment(), encoding: 'utf8', timeout: 4000, maxBuffer: 128 * 1024,
  });
  return result.status === 0 && !result.error ? result.stdout : null;
}

function checkout(workspace) {
  const root = canonicalPath(workspace);
  const dotGit = assertNoSymlinkAncestors(root, '.git');
  const stat = dotGit && fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat?.isFile() && !stat?.isDirectory()) return null;
  const output = git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
  const lines = output?.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines?.length !== 3 || lines.some(line => !path.isAbsolute(line) || /[\0\r\n]/.test(line))) return null;
  const [top, gitDir, commonDir] = lines.map(canonicalPath);
  if (top !== root) return null;
  if (stat.isDirectory()) {
    if (canonicalPath(dotGit) !== gitDir) return null;
  } else {
    const pointer = readFileNoFollow(dotGit, { root, maxBytes: MAX_POINTER_BYTES });
    if (!pointer?.startsWith('gitdir: ') || canonicalPath(path.resolve(root, pointer.slice(8).trim())) !== gitDir) return null;
  }
  return { root, dotGit, gitDir, commonDir };
}

function directoryBinding(commonDir) {
  const stat = fs.lstatSync(commonDir, { bigint: true });
  if (!stat.isDirectory() || !stat.dev || !stat.ino || !stat.birthtimeNs) return null;
  return crypto.createHash('sha256').update(`${commonDir}\0${stat.dev}\0${stat.ino}\0${stat.birthtimeNs}`).digest('hex');
}

export function primaryTrustBinding(workspace) {
  try {
    const primary = checkout(workspace);
    return primary && primary.gitDir === primary.commonDir ? directoryBinding(primary.commonDir) : null;
  } catch { return null; }
}

/** Accept only Git's own registration of the linked checkout, outside any AE bookkeeping. */
export function linkedTrustBinding(workspace) {
  try {
    const child = checkout(workspace);
    if (!child || child.gitDir === child.commonDir) return null;
    const registrationRoot = path.join(child.commonDir, 'worktrees');
    if (path.dirname(child.gitDir) !== registrationRoot) return null;
    const backlinkFile = assertNoSymlinkAncestors(child.commonDir, path.relative(child.commonDir, path.join(child.gitDir, 'gitdir')));
    const backlink = backlinkFile && readFileNoFollow(backlinkFile, { root: child.commonDir, maxBytes: MAX_POINTER_BYTES });
    const target = backlink && path.resolve(child.gitDir, backlink.trim());
    if (!target || canonicalPath(target) !== child.dotGit) return null;

    const records = git(child.root, ['worktree', 'list', '--porcelain', '-z'])?.split('\0\0');
    const first = records?.[0];
    if (!first?.startsWith('worktree ')) return null;
    const primary = checkout(first.split('\0', 1)[0].slice(9));
    if (!primary || primary.gitDir !== child.commonDir || primary.commonDir !== child.commonDir || primary.root === child.root) return null;
    const listed = records.some(record => {
      const [entry, ...attributes] = record.split('\0');
      return entry.startsWith('worktree ') && path.relative(child.root, path.resolve(entry.slice(9))) === ''
        && !attributes.some(attribute => attribute === 'prunable' || attribute.startsWith('prunable '));
    });
    if (!listed) return null;
    const digest = directoryBinding(child.commonDir);
    return digest ? { primary: primary.root, digest } : null;
  } catch { return null; }
}
