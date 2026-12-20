import { rankLearnings } from './knowledge/retrieve.mjs';
import { readStoreConfig } from './knowledge/store.mjs';
import { runGate } from './gate.mjs';
import { indexStatus } from './index-status.mjs';
import { buildNeighborhood } from './repo-map/index.mjs';
import { pickActivePlan, listPlanRels, loadPlan } from './plan-parse.mjs';
import { readSession } from './session.mjs';
import { findMatchingPlans } from './recall-rank.mjs';
import { discoverInventory, routingCards, routingReadPointers, primitiveReadRoots } from './route.mjs';
import { extractGoalFromPlan } from './plan-goal.mjs';
import { parseImpactedFiles } from './plan-scope.mjs';
import { trustStatus } from './trust.mjs';
import { inspectCheckReadiness } from './check-readiness.mjs';
import { reviewCoverageFacts } from './report-facts.mjs';
import { captureWorkingSources } from './repo-map/working-sources.mjs';
import { caffeinatedPointer } from './playbook-binding.mjs';
import { PLAYBOOKS } from './routing-policy.mjs';
import { locateVerification } from './verification-location.mjs';
import { resolveObligation, intentPage } from './intent-sources.mjs';
import { buildChangeImpactContext } from './change-impact.mjs';
import { detectWorkspace, emptyLayout } from './workspace-layout.mjs';
import { withGitIdentityCache } from './git-observation-cache.mjs';
import { capabilityContext, adaptationContext } from './adaptive-context.mjs';
import { planWorkflow } from './plan-decisions.mjs';
import { repoKbDelta } from './repo-kb.mjs';
import { runInventory } from './inventory.mjs';

const INVENTORY_LIST_CAP = 32;
const INVENTORY_SLICE_BYTES = 6144;

function compactExtension(extension) {
  const row = { id: extension.id, version: extension.version };
  if (extension.enabled === false) row.enabled = false;
  return row;
}

function compactInventory(home) {
  const empty = { collected: false, editors: {} };
  const shown = runInventory({ verb: 'show', home });
  if (shown.status !== 'ok') throw new Error(shown.reason || 'Inventory cache is unreadable');
  if (!shown.collected || !shown.inventory) return empty;
  const editors = {};
  for (const [family, record] of Object.entries(shown.inventory.editors)) {
    const listed = record.extensions.slice(0, INVENTORY_LIST_CAP).map(compactExtension);
    editors[family] = {
      status: record.status,
      extensionCount: record.extensions.length,
      extensions: listed,
      ...(record.extensions.length > listed.length ? { omitted: record.extensions.length - listed.length } : {}),
    };
  }
  const slice = { collected: true, editors };
  while (Buffer.byteLength(JSON.stringify(slice)) > INVENTORY_SLICE_BYTES) {
    const family = Object.values(editors).filter(record => record.extensions.length).sort((left, right) => right.extensions.length - left.extensions.length)[0];
    if (!family) break;
    family.extensions.pop();
    family.omitted = family.extensionCount - family.extensions.length;
  }
  return slice;
}

function indexPlane(plane) {
  if (!plane?.indexed) return 'missing';
  if (plane.unreadable?.length) return 'unreadable';
  return plane.stale ? 'stale' : 'current';
}

export function collectOrientationFacts(options = {}) {
  return withGitIdentityCache(() => readOrientationFacts(options));
}

function readOrientationFacts({ workspace, copilotHome, flags = {}, query = '', files, graphPreparation } = {}) {
  const home = flags.harnessHome || flags.home;
  const session = readSession(workspace, { home }) || {};
  const q = query || flags.query || (flags.contextVersion === 2 ? session.lastQuery || '' : '');
  const sourceSnapshot = flags.contextVersion === 2 ? captureWorkingSources(workspace) : null;
  const failures = [];
  const advisory = (name, fallback, read) => {
    try { return read(); } catch { failures.push(name); return fallback; }
  };
  const matches = advisory('plans', [], () => findMatchingPlans(workspace, q, flags.limit || 3, { home }));
  const active = advisory('active-plan', null, () => flags.plan ? loadPlan(workspace, flags.plan, { home }) : pickActivePlan(workspace, session, matches, listPlanRels(workspace, { home }), { home }));
  const supplied = Array.isArray(files) ? files : flags.files;
  const priorFiles = flags.contextVersion === 2 ? session.lastContextFiles || session.files : session.files;
  const namedFiles = supplied?.length ? supplied : active ? parseImpactedFiles(active) : priorFiles || [];
  const learnings = advisory('learnings', [], () => {
    const { mode } = readStoreConfig(workspace, { home });
    return mode === 'off' || mode === 'capture-only' ? [] : rankLearnings({ workspace, query: q, limit: flags.limit || 3, home, signals: namedFiles });
  });
  const gate = advisory('gate', { pass: false, blockedReason: 'gate unavailable' }, () => runGate({ workspace, flags: { ...flags, phase: 'implement' }, query: q }));
  const status = advisory('index', null, () => indexStatus({ workspace, copilotHome, home }));
  const capabilities = advisory('capabilities', null, () => capabilityContext({ workspace, copilotHome, home, skillsHome: flags.skillsHome, query: q, limit: 8 }));
  const adaptation = capabilities?.configured ? advisory('adaptation', { candidates: [], assessment: 'Candidate evidence unavailable; inspect resources candidates before promotion.' }, () => adaptationContext({ workspace, copilotHome, home, query: q })) : null;
  let skills = [], instructions = [], contacts = [], routingLines = null;
  if (active?.fm?.routing) {
    const routing = advisory('routing', null, () => {
      const inventory = discoverInventory(primitiveReadRoots(copilotHome), { workspace, copilotHome, home, skillsHome: flags.skillsHome });
      return { ...routingCards(active.fm.routing, inventory), lines: routingReadPointers(active.fm.routing, inventory) };
    });
    if (routing) ({ skills, instructions, contacts, lines: routingLines } = routing);
  }
  if (capabilities) {
    const cards = kind => capabilities.resources.filter(item => item.kind === kind).map(item => ({ id: item.id, path: item.path, digest: item.digest, invocable: item.invocable }));
    const merge = (prior, next) => [...new Map([...prior, ...next].map(item => [item.id, item])).values()];
    skills = merge(skills, cards('skill')); instructions = merge(instructions, cards('instruction'));
    contacts = merge(contacts, cards('agent').map(item => ({ ...item, when: 'Task-relevant included capability; confirm native invocation.' })));
  }
  const neighborhood = namedFiles.length ? advisory('neighborhood', null, () => buildNeighborhood({ workspace, files: namedFiles, home, includeEvidence: flags.contextVersion === 2 })) : null;
  const procedure = caffeinatedPointer(active, { copilotHome });
  const activating = PLAYBOOKS.filter((id) => id !== 'investigation');
  const procedureFact = procedure
    ? { id: procedure.id, path: procedure.path, command: 'Read <copilot-home>/skills/caffeinated/SKILL.md with the host read tool. A not-truncated read of that SKILL.md is activation' }
    : {
        id: null,
        reason: active?.fm?.playbook === 'investigation'
          ? `Playbook investigation does not activate caffeinated. The playbooks that activate it are ${activating.join(', ')}.`
          : active?.fm?.playbook
            ? `Playbook ${active.fm.playbook} does not activate caffeinated. The playbooks that activate it are ${activating.join(', ')}. investigation does not.`
            : `No playbook is bound. caffeinated activates when the plan playbook is ${activating.join(', ')}. investigation does not. The CLI does not choose a playbook.`,
      };
  const obligation = resolveObligation(workspace, active, q);
  let trust = trustStatus({ workspace, copilotHome, home });
  const repoDelta = advisory('repo-delta', null, () => repoKbDelta({ workspace, home, copilotHome }));
  const checkReadiness = inspectCheckReadiness({ workspace, copilotHome, home });
  // Check preparation can change policy bytes, so defer the approval handoff until checks are ready.
  if (!checkReadiness.ready && trust.recovery?.afterInspection) trust = { ...trust, recovery: { ...trust.recovery, afterInspection: null } };
  const slice = {
    ...(capabilities ? { capabilities, adaptation } : {}),
    neighborhood,
    graph: { commands: ['ae graph deps', 'ae graph dependents', 'ae graph path', 'ae graph explain', 'ae graph impact', 'ae graph audit'], source: 'current-worktree', scope: 'git-tracked-source', semanticCompleteness: 'unverified', bounded: true, calls: 'approximate references only' },
    intentSources: obligation.paths,
    intentDiscovery: obligation.metadata,
    intentDetail: flags.intentPage ? intentPage(workspace, active?.fm?.intent || q, { page: flags.intentPage, pageSize: flags.intentPageSize || 8 }) : null,
    verification: locateVerification(workspace, active?.fm?.verification?.recipe),
    planGoal: active ? extractGoalFromPlan(active) : null,
    trust,
    checkReadiness,
    reviewCoverage: reviewCoverageFacts({ workspace, plan: active, copilotHome, home }),
    learnings, skills: procedure && !skills.some(skill => skill.id === procedure.id) ? [...skills, procedure] : skills, procedure: procedureFact, instructions, contacts,
    index: { knowledge: indexPlane(status?.knowledge), structural: indexPlane(status?.structural) },
    gateStatus: gate.pass ? 'pass' : 'blocked',
    activePlan: active ? { path: active.path, status: active.status, plan_lock: active.plan_lock } : null,
    workflow: planWorkflow(active, { workspace, evaluatedAction: 'start', missing: gate.checks?.filter(check => !check.pass).map(check => check.message) || (gate.pass ? [] : [gate.blockedReason || 'Implement gate unavailable']) }),
    layout: advisory('layout', emptyLayout(), () => detectWorkspace(workspace, { home })),
    ...(flags.contextVersion === 2 ? (() => {
      try { return { inventory: compactInventory(home) }; }
      catch { failures.push('inventory'); return {}; }
    })() : {}),
  };
  if (flags.questionKind) slice.impactContext = buildChangeImpactContext({ workspace, copilotHome, home, query: q, files: flags.files || [], questionKind: flags.questionKind, graphPreparation });
  return { slice, repoDelta, active, session, namedFiles, matches, gate, status, routingLines, failures, sourceSnapshot, query: q, procedure, obligation };
}
