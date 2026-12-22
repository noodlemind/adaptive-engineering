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
    '- **Deliver (default)**: required whenever files must be created or modified, OR whenever the workspace contains unimplemented stubs, TODOs, failing tests, or a README/spec expecting code or generated deliverables (reports, memos, JSON/CSV/DOCX outputs) — even if the prompt is phrased as an analysis or question. Complete the full AE lifecycle below.',
    '- **Answer**: purely read-only direct reply when no stub, bug, or artifact deliverable exists. No edits, no plan.',
    '- **Investigate**: purely read-only evidence-backed report when no stub, bug, or artifact deliverable exists. No edits.',
    '- **Review**: independent assessment against a diff and criteria. No edits.',
    '',
  ];

  if (useMcp) {
    lines.push(
      '### Workspace-bound AE MCP tools (preferred)',
      'Use the `ae` server configured in `.mcp.json` (`ae mcp serve --workspace .`):',
      '- `ae_orient` (`deliver: true` before editing), `ae_status` (CLI: `ae trust status --json`), `ae_checks_list`, `ae_checks_configure`',
      '- `ae_plan_new`, `ae_plan_update`, `ae_gate`, `ae_review_prepare`, `ae_review_assemble`, `ae_verify`, `ae_compound`, `ae_get_reference`',
      '',
    );
  }

  if (useCli) {
    lines.push(
      '### AE CLI lifecycle (mandatory for all Deliver tasks — 4 calls, always pass `--compact` and `--base HEAD`)',
      'Run each `ae` command standalone (do NOT chain with `&&`/`;` or pipe `ae` output to `head`/`tail`).',
      'Order: `orient --compact -> inspect code/docs/tests -> plan-new --start --compact -> edit + deep tests -> review prepare --compact -> review assemble --packet latest --base HEAD --verify --complete --compact`',
      '- 1) Orient: `ae orient --read --context-version 2 --deliver --compact --query "<task>" --json` — immediately inspect `workspaceIntel` (`candidateFiles`, `specFiles`, `documentFiles`, `testFiles`, `runtimes`) and `checkReadiness.checks` (do NOT call `ae checks list` when non-empty). Read every relevant spec/doc/source file listed; if `docxHint` is present, inspect `.docx` raw XML (`<w:ins>`/`<w:del>`/`word/comments.xml`) via `zipfile`+`xml.etree`, not only `paragraph.text`.',
      '- Inspect BEFORE planning: read target files, repo docs/specs, and existing tests (and reproduce the failing case when fixing a bug) so your plan matches exact public names, signatures, and invariants.',
      '- 2) Plan + Start + Gate (1 call, MUST pass JSON on stdin via heredoc): `ae plan-new --file - --start --compact --json <<\'EOF\'` followed by `{"version":1,"format":"short","slug":"...","goal":"...","acceptance":["..."],"constraints":["..."],"scope":["..."],"check":"<check-id from checkReadiness.checks>"}` and closing `EOF` (verify `gate.pass === true` — no separate `ae gate` needed; include exact relative paths for BOTH implementation AND test files you will edit in `scope` upfront, not bare directory names like `"tests"`).',
      '- Plan update (only if amending or recording progress; use a FRESH unique `id` for every new payload): `ae plan-update --plan <path> --file - --json` with `{"version":1,"id":"op-amend-1","action":"amend|progress","expect":"<revision>"}` (put `scope` inside `"changes":{"scope":[...]}`; omit `observedIntent` unless `workflow.observedIntent.state === "pending"`; after amending a stale spec, re-run `ae gate --phase implement --compact`).',
      '- Edit + Deep Verification: fix the **root cause/origin** (trace any exception, wrong output, or corrupted invariant to the helper/mutator that causes it; never patch a caller/getter symptom workaround; verify every example and requirement in the prompt). Test boundary/edge cases (case-insensitive flags, off-by-one limits, negative/credit/empty/null inputs), and run **FULL related test files** (not only `-k` on a single new test) using `workspaceIntel.runtimes` / `relatedTests` before assembling review. Never claim tests passed unless you actually ran them.',
      '- 3) Review Prepare: `ae review prepare --plan <path> --base HEAD --compact --json` — inspect `impactFiles`, `relatedTests`, `recommendedTestCmd`, and every `probeHint`; run any unexecuted full `relatedTests` and resolve root-cause or edge-case gaps before assembling. Do NOT run standalone `ae verify` before `ae review prepare` — Step 4 runs review + verify + compound + complete atomically.',
      '- 4) Assemble + Verify + Compound + Complete (1 call, always use `--base HEAD` — NEVER an earlier commit SHA): fill `assembleTemplate` from actual reviews and change each finished reviewer from `pending` to `completed` (`verdict` must be `pass|defect|gap|not-applicable`; same `entry` across all 8 `flow_class` rows; single `<file>:<line>` hops, no ranges; `"pass"` requires an existing test path, `"gap"` uses `test:null`; `finding:null` unless `"defect"`), add `"learning_decision":{"operation":"op-compound-1","decision":"no-learning","rationale":"..."}` at top level, and pipe to `ae review assemble --plan <path> --packet latest --base HEAD --verify --complete --compact --file - --json` (verify `status === "ok"`, `verify.outcome === "passed"`, and `completed.ok === true`).',
      '- If `checkReadiness.checks` was empty during orient, copy `configureTemplate` from `ae checks list --json` (never guess the schema). Follow `nextAction` if non-null. Fallback if completing separately: `ae compound --plan <path> --learning-decision - --complete --compact --json`.',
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
  return { full, exists: Boolean(stat), permissions: stat && process.platform !== 'win32' ? stat.mode & 0o777 : undefined };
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

function planAgentsFile(workspace, mode) {
  const rel = 'AGENTS.md';
  const { full, exists, permissions } = assertSafeRegularWorkspaceFile(workspace, rel);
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
  return { path: rel, action: exists ? 'updated' : 'created', permissions, before: existing, next };
}

function planMcpFile(workspace) {
  const rel = '.mcp.json';
  const { full, exists, permissions } = assertSafeRegularWorkspaceFile(workspace, rel);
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
  if (Object.hasOwn(servers, 'ae')) {
    if (!isExactAeMcpEntry(servers.ae)) {
      throw conflict('.mcp.json already defines a non-AE or customized mcpServers.ae entry; refusing to overwrite');
    }
    return { path: rel, action: 'unchanged' };
  }
  servers.ae = { type: 'stdio', command: 'ae', args: ['mcp', 'serve', '--workspace', '.'] };
  const next = `${JSON.stringify({ ...parsed, mcpServers: servers }, null, 2)}\n`;
  return { path: rel, action: exists ? 'updated' : 'created', permissions, before: existingRaw, next };
}

export function attachWorkspace({ workspace, home = harnessGlobalHome(), mode, dryRun = false, packageRoot = DEFAULT_PACKAGE_ROOT } = {}) {
  assertValidMode(mode);
  const ws = path.resolve(workspace);
  const stateHome = path.resolve(home || harnessGlobalHome());
  assertExternalStateHome(ws, stateHome);
  assertExternalStateHome(ws, stateHome, projectStoreDir(ws, { home: stateHome }));

  const plans = [];
  if (mode !== 'mcp') plans.push(planAgentsFile(ws, mode));
  if (mode !== 'cli') plans.push(planMcpFile(ws));
  const actions = plans.map(({ path, action }) => ({ path, action }));
  const workspaceFiles = actions.map(item => item.path);
  const written = [];
  let staged;
  try {
    for (const item of plans) {
      if (dryRun || item.action === 'unchanged') continue;
      const created = item.action === 'created';
      const full = path.join(ws, item.path);
      if (!created && readFileNoFollow(full, { root: ws, maxBytes: 1024 * 1024 })?.toString('utf8') !== item.before) {
        throw conflict(`${item.path} changed during attachment`);
      }
      if (!writeFileContained(ws, item.path, item.next, { exclusive: created, mode: item.permissions })) throw conflict(`Failed to write ${item.path}`);
      written.push(item);
    }
    staged = stageExternalAttachmentPlugin({ workspace: ws, home: stateHome, packageRoot, dryRun });
  } catch (error) {
    for (const item of written.reverse()) {
      const full = path.join(ws, item.path);
      if (readFileNoFollow(full, { root: ws, maxBytes: Buffer.byteLength(item.next) })?.toString('utf8') !== item.next) continue;
      if (item.action === 'created') fs.unlinkSync(full);
      else if (!writeFileContained(ws, item.path, item.before, { mode: item.permissions })) throw conflict(`Failed to restore ${item.path} after ${error.message}`);
    }
    throw error;
  }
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
