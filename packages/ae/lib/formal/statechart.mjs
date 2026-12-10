import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertNoSymlinkAncestors, readFileNoFollow, writeFileContained } from '../fs-safe.mjs';
import { runProcess } from '../runner.mjs';
import { detectFormalTools } from './detect.mjs';

const DEFAULT_MAX_STATES = 500;
const TLC_TIMEOUT_DEFAULT_MS = 60_000;

function parseVarAssignments(lines) {
  const vars = {};
  for (const raw of lines) {
    const trimmed = raw.trim().replace(/^\/\\\s*/, '');
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (!key) continue;
    if (rawVal === 'TRUE') vars[key] = true;
    else if (rawVal === 'FALSE') vars[key] = false;
    else if (/^-?\d+$/.test(rawVal)) vars[key] = Number(rawVal);
    else if (rawVal.startsWith('"') && rawVal.endsWith('"')) vars[key] = rawVal.slice(1, -1);
    else vars[key] = rawVal;
  }
  return vars;
}

/** Parse TLC stdout/stderr into structured summary metrics and counterexample states. */
export function parseTlcOutput(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/);

  let statesFound = null;
  let distinctStates = null;
  const countMatch = /(\d+)\s+states generated,\s+(\d+)\s+distinct states found/.exec(raw);
  if (countMatch) {
    statesFound = Number(countMatch[1]);
    distinctStates = Number(countMatch[2]);
  }

  const violatedInvariants = [];
  for (const match of raw.matchAll(/Error:\s*Invariant\s+(\S+)\s+is violated\./g)) {
    if (!violatedInvariants.includes(match[1])) violatedInvariants.push(match[1]);
  }
  const deadlock = /Error:\s*Deadlock reached\./.test(raw);
  const noErrors = /Model checking completed\.\s*No error has been found\./.test(raw);

  const counterexample = [];
  let current = null;
  for (const line of lines) {
    const stateMatch = /^State\s+(\d+):\s*<([^>]+)>/.exec(line.trim());
    if (stateMatch) {
      if (current) counterexample.push({ step: current.step, action: current.action, vars: parseVarAssignments(current.varLines) });
      const actionRaw = stateMatch[2].trim();
      const actionName = actionRaw.split(/\s+/)[0] || actionRaw;
      current = { step: Number(stateMatch[1]), action: actionName, varLines: [] };
      continue;
    }
    if (current) {
      const trimmed = line.trim();
      if (!trimmed || /^\d+\s+states generated/.test(trimmed) || /^Finished in/.test(trimmed) || /^Error:/.test(trimmed)) {
        counterexample.push({ step: current.step, action: current.action, vars: parseVarAssignments(current.varLines) });
        current = null;
      } else {
        current.varLines.push(trimmed);
      }
    }
  }
  if (current) {
    counterexample.push({ step: current.step, action: current.action, vars: parseVarAssignments(current.varLines) });
  }

  const errorLine = lines.find((line) => /^Error:/.test(line.trim()))?.trim() || null;
  const passed = noErrors && violatedInvariants.length === 0 && !deadlock && errorLine === null;

  return {
    passed,
    statesFound,
    distinctStates,
    violatedInvariants,
    deadlock,
    counterexample,
    error: errorLine,
  };
}

function unescapeDotLabel(raw) {
  return String(raw || '')
    .replaceAll('\\n', '\n')
    .replaceAll('\\"', '"')
    .replaceAll('\\\\', '\\');
}

/** Parse TLC `-dump dot` output into a bounded state graph (`nodes`, `edges`). */
export function parseTlcDot(dotText) {
  const nodes = new Map();
  const edges = [];
  const raw = String(dotText || '');
  for (const line of raw.split(/\r?\n/)) {
    const edgeMatch = /^\s*"?([^"\s]+)"?\s*->\s*"?([^"\s;[]+)"?(?:\s*\[label="((?:\\.|[^"\\])*)"\])?/.exec(line);
    if (edgeMatch) {
      edges.push({ from: edgeMatch[1], to: edgeMatch[2], action: (unescapeDotLabel(edgeMatch[3] || 'step')).trim() || 'step' });
      continue;
    }
    const nodeMatch = /^\s*"?([^"\s;[]+)"?\s*\[label="((?:\\.|[^"\\])*)"/.exec(line);
    if (nodeMatch) {
      const id = nodeMatch[1];
      const label = unescapeDotLabel(nodeMatch[2]);
      const vars = parseVarAssignments(label.split('\n'));
      nodes.set(id, { id, label, vars });
    }
  }
  return { nodes, edges };
}

function sanitizeId(index) {
  return `S${index}`;
}

function escapeMermaidLabel(value) {
  return String(value || '')
    .replaceAll('"', "'")
    .replaceAll('\r', '')
    .replace(/\n+/g, ' / ');
}

function serializeStateLabel(projected) {
  if (typeof projected === 'string') return projected;
  if (Array.isArray(projected)) return projected.join(' > ');
  if (projected && typeof projected === 'object') {
    return Object.entries(projected).map(([k, v]) => `${k}: ${v}`).join(', ');
  }
  return String(projected ?? 'state');
}

function defaultStateLabel(vars) {
  const entries = Object.entries(vars || {});
  if (!entries.length) return 'state';
  return entries.slice(0, 4).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
}

/** Project parsed TLC output + graph + optional `--view` module into a Mermaid `stateDiagram-v2` string. */
export function buildMermaidStatechart({
  nodes = new Map(),
  edges = [],
  counterexample = [],
  violatedInvariants = [],
  deadlock = false,
  view = null,
  maxStates = DEFAULT_MAX_STATES,
} = {}) {
  const stateFn = typeof view?.state === 'function' ? view.state : defaultStateLabel;
  const stepFn = typeof view?.step === 'function' ? view.step : (action) => action;
  const title = typeof view?.title === 'string' ? view.title : null;

  const bugLastStep = counterexample.length ? counterexample[counterexample.length - 1] : null;
  const bugLastSig = bugLastStep ? JSON.stringify(bugLastStep.vars) : null;
  const truncatedToBugPaths = nodes.size > maxStates && counterexample.length > 0 || (nodes.size === 0 && counterexample.length > 0);
  const truncated = nodes.size > maxStates && counterexample.length === 0;

  const labelToId = new Map();
  const labelInfo = new Map();
  const ensureLabelNode = (label) => {
    if (!labelToId.has(label)) {
      labelToId.set(label, sanitizeId(labelToId.size + 1));
      labelInfo.set(label, { label, total: 0, broken: 0 });
    }
    return labelToId.get(label);
  };

  const emittedEdges = new Set();
  const transitions = [];
  let startNodeId = null;

  if (!truncatedToBugPaths && nodes.size > 0) {
    const activeNodes = new Map();
    for (const [id, node] of nodes) {
      if (truncated && activeNodes.size >= maxStates) break;
      activeNodes.set(id, node);
      const label = serializeStateLabel(stateFn(node.vars));
      ensureLabelNode(label);
      const info = labelInfo.get(label);
      info.total += 1;
      if (bugLastSig && JSON.stringify(node.vars) === bugLastSig) info.broken += 1;
      if (!startNodeId) startNodeId = labelToId.get(label);
    }
    for (const edge of edges) {
      const fromNode = activeNodes.get(edge.from);
      const toNode = activeNodes.get(edge.to);
      if (!fromNode || !toNode) continue;
      const fromLabel = serializeStateLabel(stateFn(fromNode.vars));
      const toLabel = serializeStateLabel(stateFn(toNode.vars));
      const stepLabel = stepFn(edge.action, fromNode.vars, toNode.vars);
      if (stepLabel === null) continue;
      const fromId = ensureLabelNode(fromLabel);
      const toId = ensureLabelNode(toLabel);
      if (fromId === toId) continue;
      const sig = `${fromId}->${toId}:${stepLabel}`;
      if (!emittedEdges.has(sig)) {
        emittedEdges.add(sig);
        transitions.push({ fromId, toId, label: stepLabel });
      }
    }
  } else {
    for (let i = 0; i < counterexample.length; i++) {
      const curr = counterexample[i];
      const currLabel = serializeStateLabel(stateFn(curr.vars));
      const currId = ensureLabelNode(currLabel);
      const info = labelInfo.get(currLabel);
      info.total += 1;
      if (i === counterexample.length - 1 && (violatedInvariants.length > 0 || deadlock)) {
        info.broken += 1;
      }
      if (i === 0) startNodeId = currId;
      else {
        const prev = counterexample[i - 1];
        const prevLabel = serializeStateLabel(stateFn(prev.vars));
        const prevId = ensureLabelNode(prevLabel);
        const stepLabel = stepFn(curr.action, prev.vars, curr.vars) ?? curr.action;
        const sig = `${prevId}->${currId}:${stepLabel}`;
        if (!emittedEdges.has(sig)) {
          emittedEdges.add(sig);
          transitions.push({ fromId: prevId, toId: currId, label: stepLabel });
        }
      }
    }
  }

  const outLines = [];
  if (title) outLines.push('---', `title: ${escapeMermaidLabel(title)}`, '---');
  outLines.push('stateDiagram-v2');
  outLines.push('  classDef breaks fill:#fee2e2,stroke:#dc2626,color:#7f1d1d,stroke-width:2px');
  outLines.push('  classDef mayBreak fill:#fef3c7,stroke:#d97706,color:#78350f,stroke-width:2px');

  for (const [label, id] of labelToId.entries()) {
    outLines.push(`  state "${escapeMermaidLabel(label)}" as ${id}`);
  }
  if (startNodeId) outLines.push(`  [*] --> ${startNodeId}`);
  for (const edge of transitions) {
    outLines.push(`  ${edge.fromId} --> ${edge.toId} : ${escapeMermaidLabel(edge.label)}`);
  }
  for (const [label, info] of labelInfo.entries()) {
    if (info.broken === 0) continue;
    const id = labelToId.get(label);
    outLines.push(`  class ${id} ${info.broken === info.total ? 'breaks' : 'mayBreak'}`);
  }

  const bugPathSteps = counterexample.map((entry, idx) => {
    const label = serializeStateLabel(stateFn(entry.vars));
    const prevVars = idx > 0 ? counterexample[idx - 1].vars : entry.vars;
    const actionLabel = idx === 0 ? 'Initial state' : (stepFn(entry.action, prevVars, entry.vars) ?? entry.action);
    return { step: entry.step, action: actionLabel, state: label };
  });

  return {
    chartMmd: `${outLines.join('\n')}\n`,
    stateCount: labelToId.size,
    transitionCount: transitions.length,
    truncated,
    truncatedToBugPaths,
    bugPathSteps,
  };
}

function resolveContainedWorkspaceFile(workspace, relPath, label) {
  const posix = typeof relPath === 'string' ? relPath.replaceAll('\\', '/') : '';
  if (!posix || /^[a-zA-Z]:/.test(relPath) || posix.startsWith('/') || posix.split('/').includes('..')) {
    throw Object.assign(new Error(`${label} must be a workspace-relative path: ${relPath}`), { code: 'E_USAGE', exit: 2 });
  }
  if (!assertNoSymlinkAncestors(workspace, relPath)) {
    throw Object.assign(new Error(`${label} has a symlinked ancestor: ${relPath}`), { code: 'E_TARGET', exit: 1 });
  }
  const full = path.join(workspace, relPath);
  if (readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024 }) === null) {
    throw Object.assign(new Error(`${label} is missing or unreadable: ${relPath}`), { code: 'E_NOT_FOUND', exit: 3 });
  }
  return full;
}

/** Run local TLC on a `.tla` spec (no auto-download) and emit Mermaid `chart.mmd` + structured report. */
export async function runFormalStatechart({
  workspace,
  specPath,
  configPath = null,
  viewPath = null,
  outDir = null,
  maxStates = DEFAULT_MAX_STATES,
  timeoutMs = TLC_TIMEOUT_DEFAULT_MS,
  env = process.env,
} = {}) {
  const specFull = resolveContainedWorkspaceFile(workspace, specPath, 'spec');
  const inferredCfg = configPath || specPath.replace(/\.tla$/i, '.cfg');
  const cfgFull = resolveContainedWorkspaceFile(workspace, inferredCfg, 'config');
  const viewFull = viewPath ? resolveContainedWorkspaceFile(workspace, viewPath, 'view') : null;

  const detected = detectFormalTools({ env });
  const tlc = detected.tools.tlc;
  if (!tlc?.installed) {
    return {
      schema: 1,
      ok: false,
      code: 'E_TOOL_MISSING',
      message: 'Local TLC (TLA+ model checker) was not found on PATH or TLA2TOOLS_JAR.',
      installHint: tlc?.installHint || 'Install TLA+ tools (tla2tools.jar + Java)',
      availableTools: detected.available,
    };
  }

  let viewMod = null;
  if (viewFull) {
    viewMod = await import(pathToFileURL(viewFull).href);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-formal-tlc-'));
  const dotOut = path.join(tmpDir, 'states.dot');
  try {
    const tlcArgs = ['-workers', '1', '-config', cfgFull, '-dump', 'dot', dotOut, specFull];
    const argv = tlc.mode === 'java-jar'
      ? [tlc.path, '-cp', tlc.jarPath, 'tlc2.TLC', ...tlcArgs]
      : [tlc.path, ...tlcArgs];

    const proc = await runProcess({ argv, cwd: path.dirname(specFull), timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    const combined = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const parsed = parseTlcOutput(combined);
    const dotText = fs.existsSync(dotOut) ? fs.readFileSync(dotOut, 'utf8') : '';
    const dotGraph = dotText ? parseTlcDot(dotText) : { nodes: new Map(), edges: [] };

    const chart = buildMermaidStatechart({
      nodes: dotGraph.nodes,
      edges: dotGraph.edges,
      counterexample: parsed.counterexample,
      violatedInvariants: parsed.violatedInvariants,
      deadlock: parsed.deadlock,
      view: viewMod,
      maxStates,
    });

    const ok = parsed.passed && proc.status === 'ok' && proc.exitCode === 0;
    const report = {
      schema: 1,
      ok,
      tool: 'tlc',
      spec: specPath,
      config: inferredCfg,
      view: viewPath || null,
      statesFound: parsed.statesFound,
      distinctStates: parsed.distinctStates,
      violatedInvariants: parsed.violatedInvariants,
      deadlock: parsed.deadlock,
      error: parsed.error || (!ok && proc.exitCode !== 0 ? `TLC exited with status ${proc.exitCode ?? proc.status}` : null),
      chartStateCount: chart.stateCount,
      chartTransitionCount: chart.transitionCount,
      truncated: chart.truncated,
      truncatedToBugPaths: chart.truncatedToBugPaths,
      bugPathSteps: chart.bugPathSteps,
      chartMmd: chart.chartMmd,
    };

    if (outDir) {
      if (/^[a-zA-Z]:/.test(String(outDir))) {
        throw Object.assign(new Error('--out directory must stay within workspace'), { code: 'E_USAGE', exit: 2 });
      }
      const resolvedOut = path.resolve(workspace, outDir);
      const relOut = path.relative(workspace, resolvedOut);
      if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
        throw Object.assign(new Error('--out directory must stay within workspace'), { code: 'E_USAGE', exit: 2 });
      }
      if (!assertNoSymlinkAncestors(workspace, relOut)) {
        throw Object.assign(new Error(`--out directory has symlinked ancestor: ${outDir}`), { code: 'E_TARGET', exit: 1 });
      }
      fs.mkdirSync(path.join(workspace, relOut), { recursive: true });
      writeFileContained(workspace, path.posix.join(relOut.replaceAll('\\', '/'), 'chart.mmd'), chart.chartMmd);
      writeFileContained(workspace, path.posix.join(relOut.replaceAll('\\', '/'), 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
      report.outDir = relOut;
    }

    return report;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
