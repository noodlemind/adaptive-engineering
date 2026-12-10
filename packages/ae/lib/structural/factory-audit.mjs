import path from 'node:path';
import YAML from 'yaml';
import { assertNoSymlinkAncestors, readFileNoFollow } from '../fs-safe.mjs';
import { readStructuralIndex } from '../repo-map/structural-index.mjs';
import { EXIT } from '../style.mjs';

export const DEFAULT_ENTRY_POINTS = Object.freeze([
  '**/bin/**',
  '**/scripts/**',
  '**/test/**',
  '**/eval/**',
  '**/*.test.*',
  '**/index.*',
]);

const DEFAULT_BOUNDARIES_REL = '.ae-project/boundaries.yaml';
const MAX_BOUNDARIES_BYTES = 256 * 1024;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function usageError(message, hint = 'ae help graph') {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function normalizeRel(value) {
  return String(value || '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function toStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v || '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function expandBraces(pattern) {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const out = [];
  for (const alt of match[1].split(',')) {
    for (const expanded of expandBraces(`${prefix}${alt}${suffix}`)) {
      out.push(expanded);
    }
  }
  return out;
}

function singleGlobToRegex(glob) {
  const clean = normalizeRel(glob);
  let regex = '^';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      continue;
    }
    regex += ch.replace(/[.+^$|()[\]\\]/g, '\\$&');
  }
  regex += '$';
  return new RegExp(regex);
}

/** Match a POSIX-normalized repository path against a glob (`*`, `**`, `?`, `{a,b}`). */
export function matchesGlob(relPath, pattern) {
  const normalized = normalizeRel(relPath);
  if (!normalized || !pattern) return false;
  return expandBraces(String(pattern)).some((variant) => singleGlobToRegex(variant).test(normalized));
}

function matchesAny(relPath, patterns = []) {
  return patterns.some((pattern) => matchesGlob(relPath, pattern));
}

/**
 * Load `.ae-project/boundaries.yaml` (or an explicit `--boundaries <path>`) with
 * symlink-safe contained reads. Missing default config returns empty rules cleanly.
 */
export function loadBoundaryConfig(workspace, { boundariesPath = null } = {}) {
  const root = path.resolve(workspace);
  const rel = boundariesPath ? path.relative(root, path.resolve(root, boundariesPath)) : DEFAULT_BOUNDARIES_REL;
  const relPosix = rel.split(path.sep).join('/');
  if (!relPosix || relPosix === '..' || relPosix.startsWith('../') || path.isAbsolute(relPosix)) {
    throw usageError(`boundaries config must stay inside the workspace: ${boundariesPath || relPosix}`);
  }

  const safePath = assertNoSymlinkAncestors(root, relPosix);
  if (!safePath) {
    if (boundariesPath) throw usageError(`unsafe or missing boundaries file: ${boundariesPath}`);
    return { source: null, schema: 1, entryPoints: null, rules: [] };
  }

  const raw = readFileNoFollow(safePath, { root, maxBytes: MAX_BOUNDARIES_BYTES });
  if (raw === null) {
    if (boundariesPath) throw usageError(`boundaries file not found or unreadable: ${boundariesPath}`);
    return { source: null, schema: 1, entryPoints: null, rules: [] };
  }

  let parsed;
  try {
    parsed = YAML.parse(raw) || {};
  } catch (error) {
    throw usageError(`invalid YAML in ${relPosix}: ${error.message}`);
  }
  if (parsed.schema !== undefined && parsed.schema !== 1) {
    throw usageError(`unsupported boundaries schema "${parsed.schema}" in ${relPosix} (expected 1)`);
  }

  const rawRules = Array.isArray(parsed.rules) ? parsed.rules : [];
  const rules = rawRules.map((rule, idx) => {
    const id = String(rule?.id || `rule-${idx + 1}`).trim();
    const from = toStringArray(rule?.from);
    if (!from.length) throw usageError(`boundary rule "${id}" requires "from" glob(s)`);
    return {
      id,
      description: String(rule?.description || '').trim(),
      from,
      deny: toStringArray(rule?.deny),
      allow: toStringArray(rule?.allow),
      allowOnly: toStringArray(rule?.allowOnly),
    };
  });

  const entryPoints = parsed.entryPoints !== undefined ? toStringArray(parsed.entryPoints) : null;
  return { source: relPosix, schema: 1, entryPoints, rules };
}

/** Check resolved module import edges against declarative boundary rules. */
export function checkImportBoundaries(modules = [], rules = []) {
  const violations = [];
  for (const edge of modules) {
    if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
    const from = normalizeRel(edge.from);
    const to = normalizeRel(edge.to);
    for (const rule of rules) {
      if (!matchesAny(from, rule.from)) continue;
      if (rule.allow.length > 0 && matchesAny(to, rule.allow)) continue;

      let violationKind = null;
      if (rule.deny.length > 0 && matchesAny(to, rule.deny)) {
        violationKind = 'deny';
      } else if (rule.allowOnly.length > 0 && !matchesAny(to, rule.allowOnly)) {
        violationKind = 'allowOnly';
      }
      if (!violationKind) continue;

      violations.push({
        ruleId: rule.id,
        ...(rule.description ? { description: rule.description } : {}),
        kind: violationKind,
        from,
        to,
        ...(edge.via ? { via: String(edge.via) } : {}),
      });
    }
  }
  return violations.sort((a, b) => compare(a.ruleId, b.ruleId) || compare(a.from, b.from) || compare(a.to, b.to));
}

/**
 * Iterative Tarjan strongly-connected-components scan over module edges.
 * Returns cycles (SCCs of size >= 2 plus self-loops) in deterministic order.
 */
export function findImportCycles(modules = []) {
  const nodes = new Set();
  const adj = new Map();
  const selfLoops = new Set();

  for (const edge of modules) {
    if (!edge?.from || !edge?.to) continue;
    const from = normalizeRel(edge.from);
    const to = normalizeRel(edge.to);
    nodes.add(from);
    nodes.add(to);
    if (from === to) {
      selfLoops.add(from);
      continue;
    }
    let bucket = adj.get(from);
    if (!bucket) adj.set(from, (bucket = new Set()));
    bucket.add(to);
  }

  const sortedNodes = [...nodes].sort(compare);
  const indexMap = new Map();
  const lowLink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  let nextIndex = 0;
  const cycles = [];

  for (const start of sortedNodes) {
    if (indexMap.has(start)) continue;
    const callStack = [{
      node: start,
      neighbors: [...(adj.get(start) || [])].sort(compare),
      idx: 0,
    }];
    indexMap.set(start, nextIndex);
    lowLink.set(start, nextIndex);
    nextIndex += 1;
    tarjanStack.push(start);
    onStack.add(start);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame.node;
      if (frame.idx < frame.neighbors.length) {
        const w = frame.neighbors[frame.idx++];
        if (!indexMap.has(w)) {
          indexMap.set(w, nextIndex);
          lowLink.set(w, nextIndex);
          nextIndex += 1;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({
            node: w,
            neighbors: [...(adj.get(w) || [])].sort(compare),
            idx: 0,
          });
        } else if (onStack.has(w)) {
          lowLink.set(v, Math.min(lowLink.get(v), indexMap.get(w)));
        }
        continue;
      }

      if (lowLink.get(v) === indexMap.get(v)) {
        const component = [];
        while (tarjanStack.length > 0) {
          const w = tarjanStack.pop();
          onStack.delete(w);
          component.push(w);
          if (w === v) break;
        }
        if (component.length > 1 || (component.length === 1 && selfLoops.has(component[0]))) {
          const sortedComponent = component.sort(compare);
          const compSet = new Set(sortedComponent);
          const edges = [];
          for (const u of sortedComponent) {
            for (const target of [...(adj.get(u) || [])].sort(compare)) {
              if (compSet.has(target)) edges.push({ from: u, to: target });
            }
            if (sortedComponent.length === 1 && selfLoops.has(u)) {
              edges.push({ from: u, to: u });
            }
          }
          cycles.push({ nodes: sortedComponent, edges });
        }
      }

      callStack.pop();
      if (callStack.length > 0) {
        const parent = callStack[callStack.length - 1].node;
        lowLink.set(parent, Math.min(lowLink.get(parent), lowLink.get(v)));
      }
    }
  }

  return cycles.sort((a, b) => compare(a.nodes[0], b.nodes[0]) || a.nodes.length - b.nodes.length);
}

/**
 * Detect tracked non-entry modules with zero incoming edges and surface their symbols
 * as module-graph unreferenced candidates (`scope: 'module-graph'`).
 */
export function findOrphansAndUnusedExports({
  trackedFiles = [],
  modules = [],
  symbols = null,
  entryPoints = null,
} = {}) {
  const effectiveEntries = entryPoints && entryPoints.length > 0 ? entryPoints : DEFAULT_ENTRY_POINTS;
  const incomingCounts = new Map();
  for (const edge of modules) {
    if (!edge?.from || !edge?.to || edge.from === edge.to) continue;
    const to = normalizeRel(edge.to);
    incomingCounts.set(to, (incomingCounts.get(to) || 0) + 1);
  }

  const orphanModules = [];
  const unusedExports = [];
  const sortedFiles = [...trackedFiles].map(normalizeRel).sort(compare);

  for (const file of sortedFiles) {
    if (matchesAny(file, effectiveEntries)) continue;
    if ((incomingCounts.get(file) || 0) > 0) continue;
    orphanModules.push(file);

    const fileSymbols = symbols?.[file];
    if (Array.isArray(fileSymbols)) {
      for (const rawSym of fileSymbols) {
        const sym = typeof rawSym === 'string' ? { name: rawSym, exported: true } : rawSym;
        if (!sym?.name || sym.exported === false) continue;
        unusedExports.push({
          file,
          symbol: String(sym.name),
          ...(sym.kind ? { kind: String(sym.kind) } : {}),
          ...(Number.isSafeInteger(sym.line) ? { line: sym.line } : {}),
          scope: 'module-graph',
        });
      }
    }
  }

  return { orphanModules, unusedExports };
}

/**
 * Evaluate architectural boundaries, import cycles, orphan modules, and unreferenced
 * module exports against already-resolved structural graph facts.
 */
export function auditGraphFacts({
  workspace,
  trackedFiles = [],
  modules = [],
  symbols = null,
  boundariesPath = null,
  entryPoints = null,
  limit = 50,
} = {}) {
  const config = loadBoundaryConfig(workspace, { boundariesPath });
  const effectiveEntries = entryPoints && entryPoints.length > 0 ? entryPoints : config.entryPoints;
  const allViolations = checkImportBoundaries(modules, config.rules);
  const allCycles = findImportCycles(modules);
  const { orphanModules: allOrphans, unusedExports: allUnusedExports } = findOrphansAndUnusedExports({
    trackedFiles,
    modules,
    symbols,
    entryPoints: effectiveEntries,
  });

  const maxRows = Math.max(1, Math.min(Number(limit) || 50, 500));
  const counts = {
    trackedFiles: trackedFiles.length,
    moduleEdges: modules.length,
    rules: config.rules.length,
    violations: allViolations.length,
    cycles: allCycles.length,
    orphanModules: allOrphans.length,
    unusedExports: allUnusedExports.length,
  };

  return {
    ok: counts.violations === 0 && counts.cycles === 0,
    outcome: counts.violations > 0 || counts.cycles > 0 ? 'violations' : 'clean',
    boundariesSource: config.source,
    entryPoints: effectiveEntries && effectiveEntries.length > 0 ? effectiveEntries : [...DEFAULT_ENTRY_POINTS],
    counts,
    violations: allViolations.slice(0, maxRows),
    cycles: allCycles.slice(0, maxRows),
    orphanModules: allOrphans.slice(0, maxRows),
    unusedExports: allUnusedExports.slice(0, maxRows),
    truncated: {
      violations: Math.max(0, allViolations.length - maxRows),
      cycles: Math.max(0, allCycles.length - maxRows),
      orphanModules: Math.max(0, allOrphans.length - maxRows),
      unusedExports: Math.max(0, allUnusedExports.length - maxRows),
    },
  };
}

/** Run static factory audit directly from the persisted structural snapshot (no LLM calls). */
export function runFactoryAudit({
  workspace,
  home = null,
  boundariesPath = null,
  entryPoints = null,
  generation = null,
  limit = 50,
} = {}) {
  const index = readStructuralIndex(workspace, { home, generation });
  if (!index?.meta || index.unreadable?.length) {
    return {
      ok: false,
      outcome: 'unavailable',
      reason: 'structural index missing or unreadable — run "ae index --structural" or "ae graph audit"',
      boundariesSource: boundariesPath || null,
      generation: null,
      counts: { trackedFiles: 0, moduleEdges: 0, rules: 0, violations: 0, cycles: 0, orphanModules: 0, unusedExports: 0 },
      violations: [],
      cycles: [],
      orphanModules: [],
      unusedExports: [],
    };
  }
  const trackedFiles = Object.keys(index.files || {});
  const modules = Array.isArray(index.graph?.modules) ? index.graph.modules : [];
  const symbolMap = Object.fromEntries(trackedFiles.map((file) => [
    file,
    index.files?.[file]?.defs?.length ? index.files[file].defs : (Array.isArray(index.symbols?.[file]) ? index.symbols[file] : index.files?.[file]?.symbols || []),
  ]));
  const audit = auditGraphFacts({
    workspace,
    trackedFiles,
    modules,
    symbols: symbolMap,
    boundariesPath,
    entryPoints,
    limit,
  });
  return {
    ...audit,
    generation: index.generation || index.meta?.generation || null,
  };
}
