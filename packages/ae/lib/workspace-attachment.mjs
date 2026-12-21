import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildPluginPackage } from './hosts/plugin-package.mjs';
import { projectStoreDir } from './project-layout.mjs';
import { assertExternalStateHome } from './project-authority.mjs';
import { harnessGlobalHome } from './paths.mjs';
import { assertNoSymlinkAncestors, readFileNoFollow, writeFileContained } from './fs-safe.mjs';
import { EXIT } from './style.mjs';

export const ATTACHMENT_MODES = Object.freeze(['cli', 'mcp', 'both']);
export const MANAGED_BEGIN = '<!-- ae:workspace-attachment:begin -->';
export const MANAGED_END = '<!-- ae:workspace-attachment:end -->';

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ATTACHMENT_REL = path.join('attachment', 'plugin');

function conflict(message) {
  return Object.assign(new Error(message), { code: 'E_ATTACHMENT_CONFLICT', exit: 1 });
}

function usage(message) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage });
}

function assertValidMode(mode) {
  if (!ATTACHMENT_MODES.includes(mode)) {
    throw usage(`invalid --attach value: ${JSON.stringify(mode)} — must be cli, mcp, or both`);
  }
}

export function renderAgentsAttachmentBlock({ mode }) {
  assertValidMode(mode);
  const useMcp = mode === 'mcp' || mode === 'both';
  const useCli = mode === 'cli' || mode === 'both';

  const lines = [
    MANAGED_BEGIN,
    '## Adaptive Engineering (AE)',
    '',
    'This repository uses Adaptive Engineering (AE) for governed delivery. AE stays external to the repo; do not copy corpus files into product directories.',
    '',
    '### Task modes (name one before acting)',
    '- **Answer**: read-only direct reply. No edits, no plan.',
    '- **Investigate**: read-only evidence-backed report. No edits.',
    '- **Review**: independent assessment against the diff and criteria. No edits.',
    '- **Deliver**: required for any file edit. Follow orient -> plan -> gate -> edit -> review -> verify -> compound -> complete.',
    '',
  ];

  if (useMcp) {
    lines.push(
      '### Workspace-bound AE MCP tools (preferred)',
      'Use the `ae` server configured in `.mcp.json` (`ae mcp serve --workspace .`):',
      '- `ae_orient` (`deliver: true` before editing), `ae_status` (`trustOnly: true`; CLI uses `ae trust status --json`, not `ae status --trust`), `ae_checks_list`, `ae_checks_configure`',
      '- `ae_plan_new`, `ae_plan_update`, `ae_gate`, `ae_review_prepare`, `ae_review_assemble`, `ae_verify`, `ae_compound`, `ae_get_reference`',
      '',
    );
  }

  if (useCli) {
    lines.push(
      '### AE CLI lifecycle (use `--compact` and `--file -` / `--learning-decision -` with exact JSON)',
      'Order: `orient --compact -> inspect code/docs/tests -> plan-new --start (skip separate ae gate when gate.pass === true) -> edit + run targeted existing tests -> review prepare/assemble --compact (verify every probeHint & impactFiles) -> verify --compact -> compound --complete`',
      '- Orient: `ae orient --read --context-version 2 --deliver --compact --query "<task>" --json` (read `checkReadiness.checks` directly for valid check IDs)',
      '- Inspect BEFORE planning: read target files, repo docs/specs, and existing tests so your plan matches exact public names, signatures, and invariants.',
      '- Plan create + start + gate (1 call): `ae plan-new --file - --start --json` with `{"version":1,"format":"short","slug":"...","goal":"...","acceptance":["..."],"constraints":["..."],"scope":["..."],"check":"<check-id from checkReadiness.checks>"}` (check `gate.pass === true` before editing — no separate `ae gate` needed; include BOTH implementation AND test files you will edit in `scope` upfront using exact relative file paths, not bare directory names like `"tests"`).',
      '- Plan update (only if amending or recording progress; use a FRESH unique `id` for every new payload — e.g. `"op-prog-1"`, `"op-amend-1"`; never reuse an `id` with a different payload): `ae plan-update --plan <path> --file - --json` with `{"version":1,"id":"op-amend-1","action":"amend|progress","expect":"<revision>"}` (put `scope` inside `"changes":{"scope":[...]}`; omit `observedIntent` unless `workflow.observedIntent.state === "pending"`; after amending a stale spec, re-run `ae gate --phase implement`).',
      '  - Stale spec amend: `{"version":1,"id":"op-amend-1","action":"amend","expect":"<rev>","rationale":"...","authority":{"scope":"plan-intent","basis":"..."},"intentSources":[{"path":"<spec-path>"}]}`',
      '- Review: `ae review prepare --plan <path> --base <ref> --compact --json` (check `impactFiles` and verify every `probeHint` against your diff), copy and fill its `assembleTemplate` (keep `status:"completed"`, `residual_risks:[]`, `testing_gaps:[]`; use one consistent `entry` name across all 8 `flow_class` rows; use `verdict:"gap"` with `test:null` when no existing test file covers a flow; never create out-of-scope test files; keep `finding:null` unless `verdict:"defect"`), then `ae review assemble --plan <path> --packet <id> --compact --file - --json`',
      '- Verify: before running `ae verify`, run the targeted existing test file(s) covering BOTH the failing case AND neighboring callers (not just syntax/import checks), and never claim tests passed unless you actually ran them. Then run `ae verify --plan <path> --base <ref> --compact --json` (AFTER review assemble passes; do not guess `ae checks configure` schema — copy `configureTemplate` from `ae checks list --json` if `checkReadiness.checks` is empty; follow `nextAction` if non-null).',
      '- Compound + complete (1 call): `ae compound --plan <path> --learning-decision - --complete --json` with `{"operation":"op-compound-1","decision":"no-learning","rationale":"..."}` (verify `completed.ok === true`)',
      '- Skill/specialist ref: `ae get --reference skills/engineer/SKILL.md --json` (or `agents/<name>.agent.md`)',
      '',
    );
  }

  lines.push(
    '### Discipline & recovery',
    '- On non-zero exits (including exit `2`), inspect stderr JSON and fix the reported issue; never treat a nonzero exit as success.',
    '- Never hand-edit managed plan files; submit structured decisions via AE tools/CLI.',
    '- Stay within the locked plan scope and run fresh `ae verify` after your final edit.',
    '- If a spec changed mid-task or trust is missing, inspect and submit an explicit amendment or surface the blocker instead of claiming completion.',
    MANAGED_END,
  );
  return `${lines.join('\n')}\n`;
}

export function resolveWorkspaceAttachmentPlugin({ workspace, home = harnessGlobalHome() } = {}) {
  if (!workspace) return null;
  const stateHome = path.resolve(home || harnessGlobalHome());
  const projectDir = projectStoreDir(path.resolve(workspace), { home: stateHome });
  const rel = path.relative(stateHome, path.join(projectDir, ATTACHMENT_REL));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const pluginRoot = assertNoSymlinkAncestors(stateHome, rel);
  if (!pluginRoot) return null;
  const stat = fs.lstatSync(pluginRoot, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const skillFile = assertNoSymlinkAncestors(pluginRoot, path.join('skills', 'engineer', 'SKILL.md'));
  if (!skillFile) return null;
  const skillStat = fs.lstatSync(skillFile, { throwIfNoEntry: false });
  if (!skillStat || !skillStat.isFile() || skillStat.isSymbolicLink()) return null;
  return { pluginRoot, skillsRoot: path.join(pluginRoot, 'skills') };
}

export function stageExternalAttachmentPlugin({ workspace, home = harnessGlobalHome(), packageRoot = DEFAULT_PACKAGE_ROOT, dryRun = false } = {}) {
  const ws = path.resolve(workspace);
  const stateHome = path.resolve(home || harnessGlobalHome());
  assertExternalStateHome(ws, stateHome);
  const projectDir = projectStoreDir(ws, { home: stateHome });
  assertExternalStateHome(ws, stateHome, projectDir);

  const attachParent = path.join(projectDir, 'attachment');
  const pluginDir = path.join(attachParent, 'plugin');
  const built = buildPluginPackage({ packageRoot, workspace: ws });

  if (dryRun) {
    return { pluginDir, fileCount: built.files.length, staged: false, dryRun: true };
  }

  fs.mkdirSync(attachParent, { recursive: true });
  const relParent = path.relative(stateHome, attachParent);
  if (!assertNoSymlinkAncestors(stateHome, relParent)) {
    throw conflict(`Unsafe or symlinked external attachment directory: ${attachParent}`);
  }

  const stageDir = path.join(attachParent, `.plugin-stage-${randomUUID()}`);
  const backupDir = path.join(attachParent, `.plugin-backup-${randomUUID()}`);
  try {
    fs.mkdirSync(stageDir, { recursive: true });
    for (const item of built.files) {
      const target = assertNoSymlinkAncestors(stageDir, item.path);
      if (!target) throw conflict(`Unsafe plugin output path: ${item.path}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.content, { flag: 'wx' });
    }
    const existing = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw conflict(`Refusing to replace non-directory attachment plugin path: ${pluginDir}`);
      }
      fs.renameSync(pluginDir, backupDir);
    }
    try {
      fs.renameSync(stageDir, pluginDir);
    } catch (err) {
      if (fs.existsSync(backupDir) && !fs.existsSync(pluginDir)) {
        fs.renameSync(backupDir, pluginDir);
      }
      throw err;
    }
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
  return { pluginDir, fileCount: built.files.length, staged: true, dryRun: false };
}

function assertSafeRegularWorkspaceFile(workspace, relName) {
  const full = assertNoSymlinkAncestors(workspace, relName);
  if (!full) throw conflict(`Refusing symlinked or unsafe path: ${relName}`);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw conflict(`Refusing non-regular file: ${relName}`);
  }
  return { full, exists: Boolean(stat) };
}

function mergeAgentsContent(existing, block) {
  const normalizedBlock = block.trimEnd();
  if (!existing) return `${normalizedBlock}\n`;

  const beginIdx = existing.indexOf(MANAGED_BEGIN);
  const endIdx = existing.indexOf(MANAGED_END);
  const secondBegin = beginIdx >= 0 ? existing.indexOf(MANAGED_BEGIN, beginIdx + MANAGED_BEGIN.length) : -1;
  const secondEnd = endIdx >= 0 ? existing.indexOf(MANAGED_END, endIdx + MANAGED_END.length) : -1;

  if (beginIdx === -1 && endIdx === -1) {
    const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    return `${existing}${sep}${normalizedBlock}\n`;
  }
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx || secondBegin !== -1 || secondEnd !== -1) {
    throw conflict('AGENTS.md has malformed AE workspace-attachment markers; fix or remove them before re-running --attach');
  }
  const before = existing.slice(0, beginIdx);
  const after = existing.slice(endIdx + MANAGED_END.length);
  return `${before}${normalizedBlock}${after}`;
}

function isEquivalentAeMcpEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (args[0] !== 'mcp' || args[1] !== 'serve') return false;
  if (entry.command === 'ae') return true;
  if (typeof entry.command === 'string' && /(?:^|[\\/])ae\.mjs$/i.test(entry.command)) return true;
  return false;
}

function isExactAeMcpEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const desired = { type: 'stdio', command: 'ae', args: ['mcp', 'serve', '--workspace', '.'] };
  return (
    Object.keys(entry).length === Object.keys(desired).length &&
    entry.type === desired.type &&
    entry.command === desired.command &&
    Array.isArray(entry.args) &&
    entry.args.length === desired.args.length &&
    entry.args.every((v, i) => v === desired.args[i])
  );
}

function updateAgentsFile({ workspace, mode, dryRun }) {
  const rel = 'AGENTS.md';
  const { full, exists } = assertSafeRegularWorkspaceFile(workspace, rel);
  let existing = '';
  if (exists) {
    const bytes = readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024 });
    if (bytes === null) throw conflict(`Unreadable or unsafe file: ${rel}`);
    existing = bytes.toString('utf8');
  }
  const next = mergeAgentsContent(existing, renderAgentsAttachmentBlock({ mode }));
  if (exists && existing === next) {
    return { path: rel, action: 'unchanged' };
  }
  if (!dryRun) {
    const written = writeFileContained(workspace, rel, next);
    if (!written) throw conflict(`Failed to write ${rel}`);
  }
  return { path: rel, action: exists ? 'updated' : 'created' };
}

function updateMcpFile({ workspace, dryRun }) {
  const rel = '.mcp.json';
  const { full, exists } = assertSafeRegularWorkspaceFile(workspace, rel);
  let parsed = {};
  let existingRaw = '';
  if (exists) {
    const bytes = readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024 });
    if (bytes === null) throw conflict(`Unreadable or unsafe file: ${rel}`);
    existingRaw = bytes.toString('utf8');
    try {
      parsed = JSON.parse(existingRaw);
    } catch {
      throw conflict('.mcp.json contains invalid JSON; repair it before running --attach');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw conflict('.mcp.json must be a JSON object');
    }
  }
  if (parsed.mcpServers !== undefined && (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))) {
    throw conflict('.mcp.json mcpServers field must be a JSON object');
  }
  const servers = { ...(parsed.mcpServers || {}) };
  if (Object.hasOwn(servers, 'ae') && !isEquivalentAeMcpEntry(servers.ae)) {
    throw conflict('.mcp.json already defines a non-AE mcpServers.ae entry; refusing to overwrite');
  }
  const desired = { type: 'stdio', command: 'ae', args: ['mcp', 'serve', '--workspace', '.'] };
  if (exists && isExactAeMcpEntry(servers.ae)) {
    return { path: rel, action: 'unchanged' };
  }
  servers.ae = desired;
  const next = `${JSON.stringify({ ...parsed, mcpServers: servers }, null, 2)}\n`;
  if (exists && existingRaw === next) {
    return { path: rel, action: 'unchanged' };
  }
  if (!dryRun) {
    const written = writeFileContained(workspace, rel, next);
    if (!written) throw conflict(`Failed to write ${rel}`);
  }
  return { path: rel, action: exists ? 'updated' : 'created' };
}

export function attachWorkspace({ workspace, home = harnessGlobalHome(), mode, dryRun = false, packageRoot = DEFAULT_PACKAGE_ROOT } = {}) {
  assertValidMode(mode);
  const ws = path.resolve(workspace);
  const stateHome = path.resolve(home || harnessGlobalHome());
  assertExternalStateHome(ws, stateHome);
  assertExternalStateHome(ws, stateHome, projectStoreDir(ws, { home: stateHome }));

  // Validate workspace target files before staging external plugin so conflicts fail cleanly.
  const actions = [];
  const workspaceFiles = [];
  if (mode === 'cli' || mode === 'both') {
    const res = updateAgentsFile({ workspace: ws, mode, dryRun });
    actions.push(res);
    workspaceFiles.push(res.path);
  }
  if (mode === 'mcp' || mode === 'both') {
    const res = updateMcpFile({ workspace: ws, dryRun });
    actions.push(res);
    workspaceFiles.push(res.path);
  }
  const staged = stageExternalAttachmentPlugin({ workspace: ws, home: stateHome, packageRoot, dryRun });
  const unchanged = actions.every(item => item.action === 'unchanged');

  return {
    mode,
    dryRun: Boolean(dryRun),
    externalPluginDir: staged.pluginDir,
    externalPluginFiles: staged.fileCount,
    workspaceFiles,
    actions,
    unchanged,
  };
}
