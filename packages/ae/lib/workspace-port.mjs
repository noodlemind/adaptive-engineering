import { createBlinkClient, BLINK_BATCH_OPS } from './blink-client.mjs';
import { resolveConfig } from './config.mjs';
import { LEARNINGS_DATA_PREAMBLE } from './context-pack.mjs';
import {
  blinkProjectNotebook,
  configuredBlinkHome,
  formatUntrustedBlinkMemories,
  knowledgeStoreMode,
  verifyPlanDigest,
} from './knowledge/blink-store.mjs';
import { parsePlanFrontmatter } from './plan-parse.mjs';
import { redactSecrets, scanSecrets } from './secret-scan.mjs';

const BLINK_BATCH_OP_SET = new Set(BLINK_BATCH_OPS);

function inertText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ');
}

function serializePropOpStrings(propOps = []) {
  const parts = [];
  for (const op of Array.isArray(propOps) ? propOps : []) {
    if (!op || typeof op !== 'object') continue;
    if (op.key !== undefined) parts.push(String(op.key));
    if (op.value !== undefined) parts.push(String(op.value));
    if (Array.isArray(op.values)) {
      for (const item of op.values) parts.push(String(item));
    }
  }
  return parts;
}

/** Run AE's secret scanner across every distinct string input before crossing the Blink boundary. */
export function scanStringsForSecrets(values = []) {
  const seen = new Set();
  const secrets = [];
  for (const raw of values) {
    if (raw === undefined || raw === null) continue;
    const text = String(raw);
    if (!text) continue;
    for (const finding of scanSecrets(text)) {
      const key = `${finding.id}:${finding.match || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        secrets.push(finding);
      }
    }
  }
  if (secrets.length > 0) {
    return {
      ok: false,
      code: 'E_SECRET',
      secrets,
      reason: `secret-shaped content refused (${secrets.map((s) => s.id).join(', ')})`,
    };
  }
  return { ok: true, secrets: [] };
}

export function isSealedPlanFrontmatter(fm) {
  if (!fm || typeof fm !== 'object') return false;
  if (fm.sealed === true || fm.sealed === 'yes' || fm.sealed === 1 || fm.sealed === '1') return true;
  if (fm.plan_lock !== undefined && fm.plan_lock !== null && fm.plan_lock !== false) return true;
  if (fm.plan_digest !== undefined && fm.plan_digest !== null && String(fm.plan_digest).trim() !== '') return true;
  return false;
}

/** Frame retrieved Blink documents/search rows as untrusted memory with redacted secrets. */
export function frameUntrustedBlinkDocs(docs = [], { preamble = LEARNINGS_DATA_PREAMBLE } = {}) {
  const normalized = docs.map((doc) => ({
    id: doc.stable_id || doc.rel_path || doc.id || 'unknown',
    relPath: doc.rel_path || doc.relPath,
    title: doc.title,
    fm: doc.frontmatter || doc.fm || {},
    body: doc.body ?? doc.snippet ?? '',
  }));
  return formatUntrustedBlinkMemories(normalized, { preamble });
}

/**
 * Resolve centralized Blink settings from explicit overrides, env vars, and AE user/project config.
 * `blink.home` and `blink.mode` remain strictly user-scoped in `config.mjs`.
 */
export function resolveBlinkSettings({
  workspace,
  copilotHome,
  home,
  blinkHome,
  blinkBin,
  notebook,
  mode,
  repoId,
  projectTrusted = true,
} = {}) {
  let configValues = {};
  if (copilotHome && workspace) {
    try {
      const resolved = resolveConfig({ copilotHome, workspace, projectTrusted, home });
      configValues = resolved?.values || {};
    } catch {
      configValues = {};
    }
  }
  const effectiveHome = configuredBlinkHome(blinkHome, configValues);
  const explicitMode = mode && String(mode).trim().toLowerCase();
  const effectiveMode = ['fs', 'dual', 'blink'].includes(explicitMode)
    ? explicitMode
    : knowledgeStoreMode(configValues);
  const effectiveNotebook = blinkProjectNotebook(workspace, {
    override: notebook,
    repoId,
    configValues,
  });

  return {
    configured: Boolean(effectiveHome),
    blinkHome: effectiveHome,
    blinkBin: blinkBin || null,
    mode: effectiveMode,
    notebook: effectiveNotebook,
    configValues,
  };
}

/**
 * Unified AE WorkspacePort boundary over Blink v0.11.0 (CLI + --batch NDJSON, never MCP):
 * enforces pre-write secret scanning, sealed-plan digest verification, untrusted-memory framing,
 * and deterministic project/<repo-id> notebook isolation.
 */
export function createWorkspacePort({
  workspace,
  copilotHome,
  home,
  blinkHome,
  blinkBin,
  notebook,
  repoId,
  mode,
  timeoutMs,
  client: injectedClient = null,
  projectTrusted = true,
} = {}) {
  const settings = resolveBlinkSettings({
    workspace,
    copilotHome,
    home,
    blinkHome,
    blinkBin,
    notebook,
    mode,
    repoId,
    projectTrusted,
  });

  function ensureClient() {
    if (injectedClient) return injectedClient;
    if (!settings.blinkHome) {
      throw new Error('Blink home is not configured (set blink.home via ae config, AE_BLINK_HOME, or BLINK_HOME)');
    }
    return createBlinkClient({
      blinkBin: settings.blinkBin || undefined,
      blinkHome: settings.blinkHome,
      notebook: settings.notebook,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }

  return {
    notebook: settings.notebook,
    blinkHome: settings.blinkHome,
    mode: settings.mode,
    configured: Boolean(injectedClient || settings.configured),

    ping() {
      return ensureClient().ping();
    },

    listNotebooks() {
      const data = ensureClient().listNotebooks();
      return {
        ...data,
        notebooks: Array.isArray(data?.notebooks) ? data.notebooks : [],
        contentTrust: 'untrusted',
      };
    },

    putDocument({ relPath, content, expectRev = undefined, createOnly = false, useJsonStdin = false } = {}) {
      const scan = scanStringsForSecrets([content]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().putPage({
        path: relPath,
        content,
        expectRev,
        createOnly,
        useJsonStdin,
      });
      return { ok: true, receipt };
    },

    amendDocument({ target, expectRev, propOps = [], replaceBody = undefined } = {}) {
      const scan = scanStringsForSecrets([replaceBody, ...serializePropOpStrings(propOps)]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().amendPage({
        target,
        expectRev,
        propOps,
        replaceBody,
      });
      return { ok: true, receipt };
    },

    supersedeDocument({
      oldTarget,
      expectRev,
      newPath,
      newContent,
      updateOld = true,
      opId = undefined,
      actor = undefined,
      reason = undefined,
    } = {}) {
      const scan = scanStringsForSecrets([newContent, reason]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().supersedePage({
        oldTarget,
        expectRev,
        newPath,
        newContent,
        updateOld,
        opId,
        actor,
        reason,
      });
      return { ok: true, receipt };
    },

    retireDocument({ target, expectRev, reason = undefined, actor = undefined } = {}) {
      const scan = scanStringsForSecrets([reason]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().retirePage({
        target,
        expectRev,
        reason,
        actor,
      });
      return { ok: true, receipt };
    },

    appendTrail({ target, op = 'note', actor = undefined, prevRev = undefined, newRev = undefined, opId = undefined, note = undefined } = {}) {
      const scan = scanStringsForSecrets([note]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().appendTrail({
        target,
        op,
        actor,
        prevRev,
        newRev,
        opId,
        note,
      });
      return { ok: true, receipt };
    },

    batch(ops = []) {
      const list = Array.isArray(ops) ? ops : [];
      for (let idx = 0; idx < list.length; idx++) {
        const item = list[idx];
        if (!item || !BLINK_BATCH_OP_SET.has(item.op)) {
          return {
            ok: false,
            code: 'E_USAGE',
            failedOpId: item?.id ?? idx,
            reason: `unsupported blink batch op: ${item?.op}`,
          };
        }
        const args = item.args || {};
        let values = [];
        if (item.op === 'put') values = [args.content];
        else if (item.op === 'amend') values = [args.replace_body, ...serializePropOpStrings(args.prop_ops)];
        else if (item.op === 'supersede') values = [args.new_content, args.reason];
        else if (item.op === 'retire') values = [args.reason];
        else if (item.op === 'trail_append') values = [args.note];
        const scan = scanStringsForSecrets(values);
        if (!scan.ok) {
          return { ...scan, failedOpId: item.id ?? idx };
        }
      }
      return ensureClient().batch(list);
    },

    sealPlan({
      relPath,
      planText,
      expectedDigest,
      expectRev = undefined,
      createOnly = false,
      actor = 'ae',
      opId = undefined,
    } = {}) {
      const text = String(planText ?? '');
      const digestCheck = verifyPlanDigest(text, expectedDigest);
      if (!digestCheck.ok) {
        return { ok: false, code: 'E_PLAN_DIGEST', ...digestCheck };
      }
      const scan = scanStringsForSecrets([text]);
      if (!scan.ok) return scan;
      const fm = parsePlanFrontmatter(text);
      if (!isSealedPlanFrontmatter(fm)) {
        return {
          ok: false,
          code: 'E_PLAN_UNSEALED',
          reason: 'sealed plans must declare sealed: true, plan_lock, or plan_digest in frontmatter',
        };
      }
      const client = ensureClient();
      const receipt = client.putPage({
        path: relPath,
        content: text,
        expectRev,
        createOnly,
      });
      const trail = client.appendTrail({
        target: relPath,
        op: 'plan_sealed',
        actor,
        newRev: receipt.rev,
        opId,
        note: `sha256:${digestCheck.actual}`,
      });
      return { ok: true, receipt, trail, sha256: digestCheck.actual };
    },

    verifySealedPlan({ target, expectedDigest = undefined } = {}) {
      const doc = ensureClient().getPage({ target, allowMissing: true });
      if (!doc) {
        return { ok: false, code: 'E_NOT_FOUND', reason: `sealed plan not found: ${target}` };
      }
      const fm = doc.frontmatter || parsePlanFrontmatter(doc.body || '');
      if (!isSealedPlanFrontmatter(fm)) {
        return {
          ok: false,
          sealed: false,
          code: 'E_PLAN_UNSEALED',
          reason: 'plan lacks sealed, plan_lock, or plan_digest guard',
          contentTrust: 'untrusted',
        };
      }
      const digestSource = expectedDigest || fm.plan_digest;
      const digestCheck = verifyPlanDigest(doc.body || '', digestSource);
      if (!digestCheck.ok) {
        return {
          ok: false,
          sealed: true,
          code: 'E_PLAN_DIGEST',
          ...digestCheck,
          contentTrust: 'untrusted',
        };
      }
      return {
        ok: true,
        sealed: true,
        doc,
        sha256: digestCheck.actual,
        expected: digestCheck.expected,
        contentTrust: 'untrusted',
      };
    },

    appendPlanTrail({ target, op = 'execution', actor = 'ae', prevRev = undefined, newRev = undefined, opId = undefined, note = undefined } = {}) {
      return this.appendTrail({ target, op, actor, prevRev, newRev, opId, note });
    },

    supersedeSealedPlan({
      oldTarget,
      expectRev,
      newPath,
      newContent,
      expectedNewDigest = undefined,
      opId = undefined,
      actor = 'ae',
      reason = undefined,
    } = {}) {
      const text = String(newContent ?? '');
      if (expectedNewDigest !== undefined) {
        const digestCheck = verifyPlanDigest(text, expectedNewDigest);
        if (!digestCheck.ok) {
          return { ok: false, code: 'E_PLAN_DIGEST', ...digestCheck };
        }
      }
      const scan = scanStringsForSecrets([text, reason]);
      if (!scan.ok) return scan;
      const receipt = ensureClient().supersedePage({
        oldTarget,
        expectRev,
        newPath,
        newContent: text,
        updateOld: false,
        opId,
        actor,
        reason,
      });
      return { ok: true, receipt };
    },

    getDocument({ target, backlinks = false, allowMissing = false } = {}) {
      const doc = ensureClient().getPage({ target, backlinks, allowMissing });
      if (!doc) return null;
      return {
        ...doc,
        framedPreview: frameUntrustedBlinkDocs([doc]),
        contentTrust: 'untrusted',
      };
    },

    listDocuments({ where = [], prefix = undefined, limit = 50 } = {}) {
      const results = ensureClient().listPages({ where, prefix, limit });
      return { results, contentTrust: 'untrusted' };
    },

    searchDocuments({ query, where = [], prefix = undefined, limit = 20 } = {}) {
      const results = ensureClient().searchPages({ query, where, prefix, limit });
      return {
        results,
        framedText: frameUntrustedBlinkDocs(results),
        contentTrust: 'untrusted',
      };
    },

    showTrail({ target = undefined } = {}) {
      const events = ensureClient().showTrail({ target });
      return {
        events: events.map((ev) => ({
          ...ev,
          ...(ev.note !== undefined ? { safeNote: inertText(redactSecrets(String(ev.note))) } : {}),
        })),
        contentTrust: 'untrusted',
      };
    },

    loadContextBundle({
      target,
      depth = 2,
      direction = 'both',
      kinds = ['wikilink', 'fm:*'],
      maxDocs = 12,
    } = {}) {
      const client = ensureClient();
      const graph = client.getGraph({
        target,
        depth,
        direction,
        kinds,
        format: 'json',
        limit: Math.max(maxDocs * 2, 24),
      });
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
      const edges = Array.isArray(graph?.edges) ? graph.edges : [];
      const candidates = [];
      const seenPaths = new Set();
      for (const node of nodes) {
        if (!node || node.resolved === false || !node.rel_path || node.status === 'retired') continue;
        if (seenPaths.has(node.rel_path)) continue;
        seenPaths.add(node.rel_path);
        candidates.push(node.rel_path);
        if (candidates.length >= maxDocs) break;
      }
      const docs = [];
      if (candidates.length > 0) {
        const batchRes = client.batch(
          candidates.map((relPath, idx) => ({ id: idx, op: 'get', args: { target: relPath } }))
        );
        for (const row of batchRes.results || []) {
          if (row?.ok && row.data) docs.push(row.data);
        }
      }
      return {
        target,
        nodes,
        edges,
        docs,
        framedText: frameUntrustedBlinkDocs(docs),
        contentTrust: 'untrusted',
      };
    },

    checkImpactLineage({ target, depth = 3 } = {}) {
      const edges = ensureClient().getLinks({
        target,
        depth,
        direction: 'in',
        kinds: ['fm:supersedes', 'fm:related'],
      });
      return { target, edges, contentTrust: 'untrusted' };
    },

    traceProvenance({ from, to, depth = 6, direction = 'both', kinds = [] } = {}) {
      const trace = ensureClient().getPath({ from, to, depth, direction, kinds });
      return {
        ...(trace && typeof trace === 'object' ? trace : {}),
        contentTrust: 'untrusted',
      };
    },

    auditKnowledgeHygiene({ prefix = 'learnings/', limit = 500 } = {}) {
      const graph = ensureClient().getGraph({
        prefix,
        orphans: true,
        dangling: true,
        cycles: true,
        format: 'json',
        limit,
      });
      return {
        ok: true,
        orphans: Array.isArray(graph?.orphans) ? graph.orphans : [],
        dangling: Array.isArray(graph?.dangling) ? graph.dangling : [],
        cycles: Array.isArray(graph?.cycles) ? graph.cycles : [],
        nodeCount: Array.isArray(graph?.nodes) ? graph.nodes.length : 0,
        edgeCount: Array.isArray(graph?.edges) ? graph.edges.length : 0,
        contentTrust: 'untrusted',
      };
    },
  };
}
