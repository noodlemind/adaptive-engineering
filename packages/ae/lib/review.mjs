import fs from 'node:fs';
import { runCompound } from './compound.mjs';
import { planRecordRoot, planHome } from './plan-authority.mjs';
import { pendingPlanTasks } from './plan-decisions.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseFlags } from './flags.mjs';
import { positionalsOf } from './positionals.mjs';
import { loadPlan } from './plan-parse.mjs';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { gitMetadataEnvironment } from '../corpus/hooks/lib/product-diff.mjs';
import { createEvidenceBinding, proofPolicyDigest, readEvidence, validateEvidence } from './evidence.mjs';
import { loadPolicy } from './policy.mjs';
import { collectChangedFiles, validatePlanScope } from './plan-scope.mjs';
import { readFileNoFollow, writeFileContained, readBoundedInput } from './fs-safe.mjs';
import { readSession, writeSession } from './session.mjs';
import { checkoutRuntimeDir, ensureCheckoutRuntimeDir, stripRuntimePrefix } from './project-layout.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { redactedJson } from './redact.mjs';
import { reviewPreparation, preparationIsCurrent, preparationMatchesPacket, preparationRefsCurrent, preparationChecksCurrent, packetCoversMandatoryReviewers, packetHasOpenCheckDiagnostics, liveReviewCheckFailures, selectedDocumentSources, refreshDocumentSources, reviewHash, stableJson, compareText, DOCUMENT_REVIEW_DEFINITIONS, FLOW_REVIEWER, unavailableReviewDefinition } from './review-preparation.mjs';
import { synthesizeReview, renderReview, normalizeFinding, validateFlowLedger, workspaceLines, FLOW_CLASSES, TEST_FILE } from './review-synthesis.mjs';
import { relatedImpactFiles, discoverRelatedTestFiles, buildRecommendedTestCmd, selectRelatedTestArgs, scopedTestPaths } from './related-tests.mjs';
import { loadNamedChecks } from './checks.mjs';
import { relatedTestRequirements } from './check-readiness.mjs';
import { isProjectTrusted } from './trust.mjs';
import { discoverCapabilities, discoveryPolicy } from './capability-catalog.mjs';
import { decisionChallenge, evidenceGuidance } from './decision-challenge.mjs';
import * as nativeSpecialists from './native-specialist-observation.mjs';
import { createReviewTour, reviewTourStatus } from './review-tour.mjs';

export const REVIEW_VERBS = Object.freeze(['prepare', 'assemble', 'tour']);
const ID = /^[a-f0-9]{64}$/;
export const recordHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reviewKey = plan => recordHash(plan?.path || 'standalone');
const scopePlan = plan => plan || { path: '__standalone__', text: '', phase: 0 };
const packetValue = packet => { const { id, createdAt, ...value } = packet; return value; };
const packetHash = packet => packet.version === 2 ? reviewHash(packetValue(packet)) : recordHash({ version: packet.version, plan: packet.plan, scope: packet.scope, required: packet.required });
function usage(message) { return Object.assign(new Error(message), { code: 'E_USAGE', exit: 2, hint: 'ae help review' }); }
const validBase = base => base === null || (typeof base === 'string' && Boolean(base) && !base.startsWith('-') && !/[\0\r\n]/.test(base));
const intentHash = value => value === null || (typeof value === 'string' && ID.test(value));
const validIntentSources = sources => Array.isArray(sources) && sources.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry)
  && typeof entry.path === 'string' && entry.path.length > 0 && Object.hasOwn(entry, 'accepted') && intentHash(entry.accepted)
  && Object.hasOwn(entry, 'current') && intentHash(entry.current));

function packetScopeCaptured(packet, plan) {
  const { scope, preparation } = packet;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw usage('Review packet scope is invalid');
  if (!Object.hasOwn(scope, 'mode')) {
    if (!validBase(scope.base) || ['contractVersion', 'executionPhase', 'policyDigest', 'planDigest', 'changedFiles', 'workspaceDigest', 'head'].some(key => !Object.hasOwn(scope, key)) || !Array.isArray(scope.changedFiles)
      || ![1, 2].includes(scope.contractVersion) || typeof scope.executionPhase !== 'string' || typeof scope.policyDigest !== 'string' || !ID.test(scope.policyDigest) || typeof scope.planDigest !== 'string' || !ID.test(scope.planDigest) || typeof scope.workspaceDigest !== 'string' || !ID.test(scope.workspaceDigest)
      || !scope.changedFiles.every(file => typeof file === 'string' && file.length > 0) || !(scope.head === null || (typeof scope.head === 'string' && /^[0-9a-f]{40,64}$/.test(scope.head)))
      || (Object.hasOwn(scope, 'baseCommit') && (typeof scope.baseCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(scope.baseCommit)))
      || (scope.contractVersion === 2 && !validIntentSources(scope.intentSources))
      || (scope.intentSources !== undefined && !validIntentSources(scope.intentSources))) throw usage('Review packet scope is invalid');
    return;
  }
  if (scope.mode !== 'selected-document-v1') throw usage('Review packet scope mode is unsupported');
  const regularRef = ref => ref && typeof ref === 'object' && !Array.isArray(ref)
    && ref.state === 'regular' && typeof ref.sha256 === 'string' && ID.test(ref.sha256)
    && typeof ref.path === 'string' && ref.path && !/[\\\0\r\n]/.test(ref.path)
    && Object.keys(ref).sort().join(',') === 'origin,path,sha256,state';
  const canonicalRef = ref => regularRef(ref) && (ref.origin === 'product'
    ? !path.posix.isAbsolute(ref.path) && !path.win32.isAbsolute(ref.path) && ref.path !== '.' && !ref.path.split('/').includes('..') && path.posix.normalize(ref.path) === ref.path
    : ref.origin === 'project-plan' && path.isAbsolute(ref.path) && path.resolve(ref.path).replace(/\\/g, '/') === ref.path);
  const ordered = (a, b) => compareText(a.origin, b.origin) || compareText(a.path, b.path);
  if (packet.kind !== 'document' || packet.plan !== null || plan || preparation?.kind !== 'document'
    || !validBase(scope.base) || typeof scope.policyDigest !== 'string' || !ID.test(scope.policyDigest)
    || !Array.isArray(scope.files) || !scope.files.length
    || !scope.files.every((ref, index) => canonicalRef(ref) && (index === 0 || ordered(scope.files[index - 1], ref) < 0))) throw usage('Selected document scope must contain canonical regular sources for a standalone document review');
  if (stableJson(preparation.refs) !== stableJson(scope.files)
    || !Array.isArray(preparation.checks) || preparation.checks.length
    || !Array.isArray(preparation.sources) || preparation.sources.length !== DOCUMENT_REVIEW_DEFINITIONS.length
    || !preparation.sources.every((ref, index) => regularRef(ref) && ref.origin === 'corpus' && ref.path === DOCUMENT_REVIEW_DEFINITIONS[index])) throw usage('Selected document preparation must match its captured sources and document review definitions');
}

function packetScopeNow(workspace, plan, packet, copilotHome, home) {
  packetScopeCaptured(packet, plan);
  const { scope } = packet;
  if (!Object.hasOwn(scope, 'mode')) {
    const live = currentReviewScope(workspace, plan, scope.base, copilotHome);
    if (scope.contractVersion !== live.contractVersion) throw usage('Review packet scope is invalid');
    return live;
  }
  return { mode: scope.mode, base: scope.base, policyDigest: proofPolicyDigest(workspace, copilotHome, home), files: refreshDocumentSources(workspace, scope.files, { home }) };
}

function resolveReviewCommit(workspace, base) {
  const ref = base == null || base === 'HEAD' ? 'HEAD' : base;
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) return null;
  const result = spawnGitSync(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: workspace, encoding: 'utf8', timeout: 10_000, env: gitMetadataEnvironment() });
  const sha = result.status === 0 ? String(result.stdout || '').trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}
function reviewScopesMatch(workspace, recorded, live) {
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded) || !live || typeof live !== 'object' || Array.isArray(live)) return false;
  const recordedCommit = typeof recorded.baseCommit === 'string' && /^[0-9a-f]{40,64}$/.test(recorded.baseCommit) ? recorded.baseCommit : null;
  const liveCommit = typeof live.baseCommit === 'string' && /^[0-9a-f]{40,64}$/.test(live.baseCommit) ? live.baseCommit : resolveReviewCommit(workspace, live.base);
  if (!recordedCommit || !liveCommit || recordedCommit !== liveCommit) return false;
  if (typeof recorded.base === 'string' && recorded.base) {
    const captured = resolveReviewCommit(workspace, recorded.base);
    if (!captured || captured !== recordedCommit) return false;
  }
  const { base: _recordedBase, baseCommit: _recordedCommit, ...recordedRest } = recorded;
  const { base: _liveBase, baseCommit: _liveCommit, ...liveRest } = live;
  return stableJson(recordedRest) === stableJson(liveRest);
}
function capturedScopeMatchesLive(live, captured) {
  if (JSON.stringify(live) === JSON.stringify(captured)) return true;
  if (!live || typeof live !== 'object' || Array.isArray(live) || !captured || typeof captured !== 'object' || Array.isArray(captured)) return false;
  if (Object.hasOwn(captured, 'baseCommit') || !Object.hasOwn(live, 'baseCommit')) return false;
  const { baseCommit: _liveCommit, ...liveRest } = live;
  return JSON.stringify(liveRest) === JSON.stringify(captured);
}

export function currentReviewScope(workspace, plan, base = null, copilotHome) {
  const changed = collectChangedFiles(workspace, base);
  if (changed.error) throw new Error(changed.error);
  return { ...createEvidenceBinding({ workspace, plan: scopePlan(plan), base, changedFiles: changed.files, copilotHome }), baseCommit: resolveReviewCommit(workspace, base) };
}

export function runtimeRecordPath(workspace, rel, { home } = {}) {
  return path.join(checkoutRuntimeDir(workspace, { home }), stripRuntimePrefix(rel));
}

export function readReviewRecord(workspace, rel, { home } = {}) {
  const root = checkoutRuntimeDir(workspace, { home });
  const text = readFileNoFollow(path.join(root, stripRuntimePrefix(rel)), { root, maxBytes: 1024 * 1024 });
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function publishReviewRecord(workspace, rel, record, { home } = {}) {
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > 1024 * 1024) throw usage(`Record exceeds the 1 MiB storage/read limit: ${rel}; reduce review input size`);
  const root = ensureCheckoutRuntimeDir(workspace, { home });
  if (!root || !writeFileContained(root, stripRuntimePrefix(rel), serialized)) throw new Error(`Could not publish ${rel}`);
  return rel;
}

/** Re-derived source binding for native reviewer observations, never a client pass flag. */
export function nativeReviewPacketBinding({ workspace, home, copilotHome, packetId, retained = false }) {
  try {
    if (!ID.test(packetId || '')) return { current: false, reason: 'Invalid review packet identity' };
    const relative = `reviews/packets/${packetId}.json`;
    let packet = readReviewRecord(workspace, relative, { home });
    const planPath = packet?.plan || readSession(workspace, { home })?.activePlan;
    const plan = planPath ? loadPlan(workspace, planPath, { home }) : null;
    if (!packet && plan) packet = readReviewRecord(planRecordRoot(workspace, plan), relative, { home: planHome(workspace, plan, home) });
    if (!packet || packet.version !== 2 || packet.id !== packetId || packetHash(packet) !== packetId
      || packet.plan !== (plan?.path || null) || packet.kind !== 'code' || !packet.adaptive?.independentReview) return { current: false, reason: 'Current adaptive review packet is unavailable' };
    if (retained) {
      if (!preparationMatchesPacket(packet)) return { current: false, reason: 'Review packet source, provider or consent changed' };
      return { current: true, binding: { workspace: fs.realpathSync.native(workspace), packet: packetId, plan: packet.plan, scope: packet.scope,
        policyRevision: packet.adaptive.policyRevision, preparationHash: reviewHash(packet.preparation) }, providers: packet.preparation.providers || [] };
    }
    const scope = packetScopeNow(workspace, plan, packet, copilotHome, home);
    const scopeCurrent = adaptiveHandoffRequired(plan, discoverCapabilities({ workspace, home, copilotHome }))
      ? stableJson(scope) === stableJson(packet.scope)
      : capturedScopeMatchesLive(scope, packet.scope);
    if (!scopeCurrent || !preparationMatchesPacket(packet) || !preparationIsCurrent(workspace, packet.preparation, { plan, home, copilotHome }) || !packetCoversMandatoryReviewers(workspace, plan, packet)) return { current: false, reason: 'Review packet source, provider or consent changed' };
    return { current: true, binding: { workspace: fs.realpathSync.native(workspace), packet: packetId, plan: packet.plan, scope: packet.scope,
      policyRevision: packet.adaptive.policyRevision, preparationHash: reviewHash(packet.preparation) }, providers: packet.preparation.providers || [] };
  } catch (error) { return { current: false, reason: error.message }; }
}

export function prepareReview({ workspace, plan, base = null, copilotHome, kind = 'code', reviewers = [], files = null, maxBytes = 16384, dryRun = false, home }) {
  const recordRoot = planRecordRoot(workspace, plan);
  const recordHome = plan ? planHome(workspace, plan, home) : home;
  if (!['code', 'document'].includes(kind)) throw usage('Review domain must be code or document');
  if (kind === 'document' && plan?.fm.reviews?.required?.includes('code-review')) throw usage('A document review cannot satisfy this plan\'s required code review; use a standalone document packet');
  const selectedDocument = kind === 'document' && !plan && files?.length;
  if (selectedDocument && !validBase(base)) throw usage('Review base must be a nonempty safe string or null');
  const scope = selectedDocument ? { mode: 'selected-document-v1', base, policyDigest: proofPolicyDigest(workspace, copilotHome, recordHome), files: selectedDocumentSources(workspace, files, { home: recordHome }) } : currentReviewScope(workspace, plan, base, copilotHome);
  const prepared = reviewPreparation({ workspace, scope, plan, kind, reviewers, files, maxBytes, home, copilotHome });
  if (Array.isArray(files) && files.length) {
    const missing = files.find(file => {
      const rel = path.relative(workspace, path.resolve(workspace, file)).replace(/\\/g, '/');
      return prepared.preparation.refs.some(ref => ref.path === rel && ref.state === 'missing');
    });
    if (missing) throw usage(`Review file is missing: ${missing}`);
  }
  const contract = { version: 2, plan: plan?.path || null, kind, scope, ...prepared };
  const id = reviewHash(contract);
  const packet = { ...contract, id, createdAt: new Date().toISOString() };
  const rel = `reviews/packets/${id}.json`;
  const existing = readReviewRecord(recordRoot, rel, { home: recordHome });
  if (existing) {
    if (packetHash(existing) !== id) throw usage('Stored review packet is invalid');
    if (selectedDocument && (stableJson(scope) !== stableJson(packetScopeNow(workspace, plan, existing, copilotHome, recordHome)) || !preparationIsCurrent(workspace, existing.preparation, { plan, home: recordHome, copilotHome }))) throw usage('Review scope changed during preparation');
    const latest = `reviews/latest-packet/${reviewKey(plan)}.json`;
    if (!dryRun && readReviewRecord(recordRoot, latest, { home: recordHome })?.id !== id) {
      publishReviewRecord(recordRoot, latest, { id }, { home: recordHome });
    }
    return existing;
  }
  if (JSON.stringify(scope) !== JSON.stringify(packetScopeNow(workspace, plan, packet, copilotHome, recordHome)) || !preparationIsCurrent(workspace, prepared.preparation, { plan, home: recordHome, copilotHome })) throw usage('Review scope changed during preparation');
  if (Buffer.byteLength(JSON.stringify(packet)) > 1024 * 1024) throw usage('Review packet exceeds storage limit; narrow the explicit review files');
  if (!dryRun) {
    publishReviewRecord(recordRoot, rel, packet, { home: recordHome });
    publishReviewRecord(recordRoot, `reviews/latest-packet/${reviewKey(plan)}.json`, { id: packet.id }, { home: recordHome });
  }
  return packet;
}

function resolvePacketId({ recordRoot, recordHome, plan, rawPacketId }) {
  if (!rawPacketId || typeof rawPacketId !== 'string') return rawPacketId;
  const trimmed = rawPacketId.trim();
  if (ID.test(trimmed)) return trimmed;
  if (trimmed === 'latest') {
    const rec = readReviewRecord(recordRoot, `reviews/latest-packet/${reviewKey(plan)}.json`, { home: recordHome });
    return ID.test(rec?.id || '') ? rec.id : trimmed;
  }
  if (/^[a-f0-9]{8,63}$/.test(trimmed)) {
    const dir = path.join(checkoutRuntimeDir(recordRoot, { home: recordHome }), 'reviews', 'packets');
    try {
      const matches = fs.readdirSync(dir)
        .filter(name => name.endsWith('.json') && name.startsWith(trimmed) && ID.test(name.slice(0, -5)));
      if (matches.length === 1) return matches[0].slice(0, -5);
    } catch { /* fall through */ }
  }
  return trimmed;
}

// The ledger is waived only when every changed file is prose or media; any other file may carry behavior.
const PROSE_OR_MEDIA = /\.(?:md|markdown|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i;
const touchesSource = files => (Array.isArray(files) ? files : []).some(file => !PROSE_OR_MEDIA.test(String(file)));

const SKIP_TEST_DIRS = new Set(['.git', 'node_modules', '.harness', '.ae-project']);
function discoverExistingTestFiles(workspace, maxFiles = 10) {
  const found = [];
  const walk = (dir, rel, depth) => {
    if (depth > 6 || found.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_TEST_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
      } else if (entry.isFile()) {
        const posixRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (TEST_FILE.test(posixRel)) found.push(posixRel);
      }
    }
  };
  walk(workspace, '', 0);
  return found;
}

function inapplicableFlow(flow_class, entry, reason = 'n/a') {
  return { flow_class, entry, input: 'n/a', path: [], expected: 'n/a', observed: reason, verdict: 'not-applicable', test: null, finding: null };
}

function expandFlowDecisions(result) {
  if (result?.not_applicable === undefined) return result;
  const { not_applicable: excluded, flow_ledger: ledger, ...rest } = result;
  if (result.reviewer !== FLOW_REVIEWER || !Array.isArray(ledger) || !Array.isArray(excluded)
    || excluded.length > FLOW_CLASSES.length - 1) throw usage('Use a not_applicable array on the flow reviewer only');
  const entry = ledger[0]?.entry;
  // A single-entry template can name the entry once on its positive row.
  // Never infer inputs, exclusions, verdicts or coverage across distinct entries.
  const shared = entry && ledger[0].flow_class === 'positive'
    && ledger.every(row => row && typeof row === 'object' && !Array.isArray(row)
      && (!Object.hasOwn(row, 'entry') || row.entry === entry));
  const rows = shared ? ledger.map(row => ({ entry, ...row })) : ledger;
  if (excluded.length && (!entry || rows.some(row => row?.entry !== entry))) {
    throw usage('Use full flow_ledger rows when reviewing more than one entry');
  }
  const covered = new Set(rows.map(row => row?.flow_class));
  const decisions = excluded.map(value => {
    let name, reason;
    if (typeof value === 'string') {
      const separator = value.indexOf(':');
      name = (separator < 0 ? value : value.slice(0, separator)).trim();
      if (separator >= 0) reason = value.slice(separator + 1).trim();
    } else if (value && Object.keys(value).length === 2 && Object.hasOwn(value, 'reason')) {
      name = value.flow_class;
      reason = value.reason;
    }
    if (!FLOW_CLASSES.includes(name) || name === 'positive' || covered.has(name)) {
      throw usage('not_applicable must list distinct, untraced negative flow classes');
    }
    if (reason !== undefined && (typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason))) {
      throw usage('An exclusion reason must be one line of up to 500 characters');
    }
    covered.add(name);
    return inapplicableFlow(name, entry, reason);
  });
  return { ...rest, flow_ledger: [...rows, ...decisions] };
}

function buildAssembleTemplate(packet, compactLedger) {
  const needsFlowLedger = packet.kind !== 'document' && packet.required.includes(FLOW_REVIEWER) && touchesSource(packet.scope?.changedFiles);
  const sampleFile = (packet.scope?.changedFiles || []).find(f => !PROSE_OR_MEDIA.test(String(f))) || '<file>';
  const results = packet.required.map(reviewer => {
    const entry = { reviewer, status: 'pending', findings: [], residual_risks: [], testing_gaps: [] };
    if (reviewer === FLOW_REVIEWER && needsFlowLedger) {
      entry.flow_ledger = [{
        flow_class: 'positive', entry: '<entry>', input: '<case>', path: [`${sampleFile}:1`],
        expected: '<expected>', observed: '<observed>', verdict: 'gap', test: null, finding: null,
      }];
      if (compactLedger) entry.not_applicable = [];
      else entry.flow_ledger.push(...FLOW_CLASSES.slice(1).map(name => inapplicableFlow(name, '<entry>')));
    }
    return entry;
  });
  return { needsFlowLedger, template: { packet: packet.id, results } };
}

export function assembleReview({ workspace, plan, packetId, input, copilotHome, dryRun = false, home, verificationFor }) {
  const recordRoot = planRecordRoot(workspace, plan);
  const recordHome = plan ? planHome(workspace, plan, home) : home;
  if (!ID.test(packetId || '')) throw usage('--packet requires the captured packet ID');
  const packet = readReviewRecord(recordRoot, `reviews/packets/${packetId}.json`, { home: recordHome });
  if (!packet || packet.id !== packetId || packetHash(packet) !== packetId) throw usage('Review packet is missing or tampered');
  if (packet.version !== 2) throw usage('Review packet version requires current preparation; version 1 records remain readable');
  const scope = packetScopeNow(workspace, plan, packet, copilotHome, recordHome);
  const unavailable = unavailableReviewDefinition(packet);
  if (unavailable) throw usage(unavailable);
  if (packet.plan !== (plan?.path || null) || !capturedScopeMatchesLive(scope, packet.scope) || (packet.version === 2 && (!preparationMatchesPacket(packet) || !preparationIsCurrent(workspace, packet.preparation, { plan, home: recordHome, copilotHome }) || !packetCoversMandatoryReviewers(workspace, plan, packet)))) throw usage('Review packet is stale; prepare and review the current scope');
  if (input?.packet !== packetId || !Array.isArray(input.results)) throw usage('Results must reference the packet and contain a results array — example: {"packet":"<packet-id>","results":[{"reviewer":"<name>","status":"completed","findings":[],"residual_risks":[],"testing_gaps":[]}]}');
  const capturedFailures = Array.isArray(packet.preparation?.failures) ? packet.preparation.failures : [];
  const synthesis = synthesizeReview(workspace, packet.required, input, packet.kind === 'code' ? [...new Set([...capturedFailures, ...liveReviewCheckFailures(workspace, plan, packet)])] : capturedFailures, packet.kind === 'document' ? packet.preparation.refs : [], scope.mode === 'selected-document-v1', {
    requireIndependent: Boolean(packet.adaptive?.independentReview), providers: packet.preparation?.providers || [],
    // A diff of only prose or media files needs no flow ledger; one that is supplied is still checked.
    ledgerReviewers: packet.kind !== 'document' && packet.required.includes(FLOW_REVIEWER) && (touchesSource(packet.scope?.changedFiles) || input.results.some(r => r?.reviewer === FLOW_REVIEWER && r.flow_ledger !== undefined)) ? [FLOW_REVIEWER] : [],
    packetId, verificationFor, home: recordHome,
    observationFor: (result, provider) => nativeSpecialists.validateReviewObservation?.({ workspace, home: recordHome,
      copilotHome, packetId, result, provider, sessionId: readSession(workspace, { home: recordHome })?.sessionId }),
  });
  const value = { version: packet.version, plan: packet.plan, packet: packetId, kind: packet.kind || 'code', ...(packet.adaptive ? { adaptive: packet.adaptive } : {}), scope: packet.scope, required: packet.required, declaredRequired: packet.declaredRequired || packet.required, ...synthesis };
  const id = reviewHash(value);
  const record = { ...value, id, recordedAt: new Date().toISOString() };
  if (JSON.stringify(scope) !== JSON.stringify(packetScopeNow(workspace, plan, packet, copilotHome, recordHome)) || (packet.version === 2 && (!preparationMatchesPacket(packet) || !preparationIsCurrent(workspace, packet.preparation, { plan, home: recordHome, copilotHome }) || !packetCoversMandatoryReviewers(workspace, plan, packet)))) throw usage('Review scope changed during assembly');
  if (Buffer.byteLength(JSON.stringify(record)) > 1024 * 1024) throw usage('Review record exceeds storage limit; reduce input size');
  const observationPath = `reviews/observations/${recordHash(input)}.json`;
  if (!dryRun) {
    publishReviewRecord(recordRoot, observationPath, input, { home: recordHome });
    const recordPath = `reviews/records/${id}.json`;
    if (!readReviewRecord(recordRoot, recordPath, { home: recordHome })) publishReviewRecord(recordRoot, recordPath, record, { home: recordHome });
    publishReviewRecord(recordRoot, `reviews/latest/${reviewKey(plan)}.json`, { version: packet.version, id }, { home: recordHome });
  }
  return { ...record, observationPath };
}

export function adaptiveHandoffRequired(plan, catalog) {
  if (!catalog?.configured) return false;
  const required = plan?.fm?.reviews?.required || [];
  return !(plan?.fm?.type === 'docs' && !required.includes('code-review'));
}

export function validateReview({ workspace, plan, copilotHome, home: fallbackHome, requireHandoff = false, artifacts, base } = {}) {
  const home = planHome(workspace, plan, fallbackHome);
  const recordRoot = planRecordRoot(workspace, plan);
  const required = plan.fm.reviews?.required || [];
  const snapshot = artifacts || latestReviewArtifacts(recordRoot, home, plan);
  const pointer = snapshot.pointer;
  const record = snapshot.record;
  const failure = message => ({ pass: false, record, missing: required.slice(), critical: [], message });
  const retainedAdaptive = Boolean(record?.adaptive || snapshot.packet?.adaptive);
  const optional = !required.length && !requireHandoff;
  if (optional && !record && !retainedAdaptive && !snapshot.recordBroken && !snapshot.packetBroken) return { pass: true, record: null, missing: [], critical: [], message: 'No required reviews' };
  if (snapshot.recordBroken) return failure('Review record is missing or tampered');
  if (snapshot.packetBroken) return failure('Review packet is missing or tampered');
  if (snapshot.scopeMismatch) return failure('Review record scope does not match the review packet');
  if (!record || ![1, 2].includes(record.version)) return failure('Required reviews need a bound Harness review record; declared completed strings do not supply evidence');
  if (record.version === 1 && record.adaptive) return failure('Review record is missing or tampered');
  if (requireHandoff && (record.version !== 2 || record.kind !== 'code')) return failure('Adaptive handoff requires a current independent review packet and complete specialist coverage');
  const { id, recordedAt, ...value } = record;
  if (id !== pointer.id || (record.version === 2 ? reviewHash(value) : recordHash(value)) !== id) return failure('Review record is invalid');
  if (record.scope?.mode === 'selected-document-v1') return failure('Standalone selected document review cannot satisfy delivery review obligations');
  if (record.plan !== plan.path || JSON.stringify(record.version === 2 ? record.declaredRequired : record.required) !== JSON.stringify([...new Set(required)].sort(compareText))) return failure('Review obligations changed');
  if (record.version === 2 && required.includes('code-review') && record.kind !== 'code') return failure('Required code review perspectives are missing');
  if (!validBase(record.scope?.base)) return failure('Reviewed content or policy changed; prepare and review the current scope');
  if (optional) {
    try { packetScopeCaptured(snapshot.packet || { scope: record.scope, kind: record.kind, plan: record.plan, preparation: snapshot.packet?.preparation }, plan); }
    catch { return failure('Review packet scope is invalid'); }
  } else {
    try {
      const scopeBase = base === undefined || base === null ? 'HEAD' : base;
      if (!reviewScopesMatch(workspace, record.scope, currentReviewScope(workspace, plan, scopeBase, copilotHome))) return failure('Reviewed content or policy changed; prepare and review the current scope');
    } catch {
      return failure('Reviewed content or policy changed; prepare and review the current scope');
    }
  }
  if (record.version === 2) {
    const packet = snapshot.packet;
    const unavailable = unavailableReviewDefinition(packet);
    if (unavailable) return failure(unavailable);
    if (!packet || packet.plan !== plan.path || packetHash(packet) !== record.packet || packet.kind !== record.kind || JSON.stringify(packet.required) !== JSON.stringify(record.required) || stableJson(record.scope) !== stableJson(packet.scope) || !preparationMatchesPacket(packet) || (!optional && !preparationIsCurrent(workspace, packet.preparation, { plan, home, copilotHome })) || (optional && !optionalCapturedRefsCurrent(workspace, plan, packet, copilotHome, home)) || !packetCoversMandatoryReviewers(workspace, plan, packet, { live: !optional }) || packetHasOpenCheckDiagnostics(workspace, plan, packet, { live: !optional })) return failure('Review definitions or retrieved sources changed');
    if (requireHandoff && (packet.kind !== 'code' || packet.adaptive?.independentReview !== true || !packet.preparation?.catalog || !Array.isArray(packet.preparation?.providers))) return failure('Adaptive handoff requires a current independent review packet and complete specialist coverage');
    const observationFailure = independentObservationFailure({ workspace, home, copilotHome, packet, record, retained: optional });
    if (observationFailure) return failure(observationFailure);
  }
  if (!reviewCoverageComplete(record, record.required, { workspace, home, live: !optional, sourceRefs: record.kind === 'document' ? snapshot.packet?.preparation?.refs || [] : [] })) return { ...failure('Review coverage is incomplete'), missing: record.coverage?.missing || required };
  const critical = reviewCriticalFindings(record);
  if (optional) return { pass: true, record: null, missing: [], critical, message: 'No required reviews' };
  return { pass: true, record, missing: [], critical, message: 'Required results collected; review judgment and invocation identity remain host responsibilities' };
}

function findingEntryInvalid(finding) {
  return !finding || typeof finding !== 'object' || Array.isArray(finding)
    || typeof finding.file !== 'string' || !finding.file.trim()
    || !Number.isInteger(finding.line) || finding.line < 1
    || !['P1', 'P2', 'P3'].includes(finding.severity)
    || typeof finding.title !== 'string' || !finding.title.trim()
    || typeof finding.description !== 'string' || !finding.description.trim()
    || typeof finding.suggested_fix !== 'string' || !finding.suggested_fix.trim();
}

function findingPathInvalid(file, sourceRefs = []) {
  const raw = typeof file === 'string' ? file.replace(/\\/g, '/') : '';
  const refs = Array.isArray(sourceRefs) ? sourceRefs : [];
  const externalPlan = refs.find(ref => ref?.origin === 'project-plan' && ref.path === raw);
  return !raw || (!externalPlan && (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw))) || raw.split('/').includes('..') || /[\0\r\n]/.test(raw);
}

function optionalCapturedRefsCurrent(workspace, plan, packet, copilotHome, home) {
  if (packet?.scope?.mode === 'selected-document-v1') return preparationRefsCurrent(workspace, packet, { plan, home, copilotHome });
  if (!preparationRefsCurrent(workspace, packet, { plan, home, copilotHome, rehash: false })) return false;
  try {
    const live = currentReviewScope(workspace, plan, packet?.scope?.base, copilotHome);
    if (live.workspaceDigest !== packet?.scope?.workspaceDigest) return true;
    if (!preparationChecksCurrent(workspace, packet, { plan, home, copilotHome })) return false;
    return preparationRefsCurrent(workspace, packet, { plan, home, copilotHome, rehashPaths: packet?.scope?.changedFiles });
  } catch {
    return true;
  }
}

function independentObservationFailure({ workspace, home, copilotHome, packet, record, retained = false }) {
  if (!packet?.adaptive?.independentReview && !record?.adaptive?.independentReview) return null;
  if (!Array.isArray(record?.results) || !Array.isArray(packet.preparation?.providers)) return 'Required independent native review observation is absent or stale';
  for (const result of record.results.filter(result => result?.status === 'completed')) {
    if (result.raw?.reviewer !== result.reviewer || !Array.isArray(result.errors) || result.errors.length) return 'Required independent native review observation is absent or stale';
    const provider = packet.preparation.providers.find(value => value.perspective === result.reviewer);
    const observation = nativeSpecialists.validateReviewObservation?.({ workspace, home, copilotHome, packetId: packet.id,
      result: result.raw, provider, sessionId: result.provenance?.sessionId,
      ...(retained ? { retained: true, observationId: result.provenance?.observationId, policyRevision: packet.adaptive?.policyRevision || record.adaptive?.policyRevision, packetBinding: packetId => nativeReviewPacketBinding({ workspace, home, copilotHome, packetId, retained: true }) } : {}) });
    if (result.provenance?.independence !== 'separate-reviewer' || !observation?.valid) return 'Required independent native review observation is absent or stale';
  }
  return null;
}

function reviewCriticalFindings(record) {
  const seen = new Set();
  const critical = [];
  const add = finding => {
    if (finding?.severity !== 'P1') return;
    const key = `${finding.file || ''}\0${finding.line || ''}\0${finding.title || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    critical.push(finding);
  };
  if (Array.isArray(record?.findings)) for (const finding of record.findings) add(finding);
  if (Array.isArray(record?.results)) {
    for (const result of record.results) {
      for (const finding of Array.isArray(result?.raw?.findings) ? result.raw.findings : []) {
        if (finding?.severity === 'P1' && !(typeof finding.confidence === 'number' && Number.isFinite(finding.confidence) && finding.confidence < 0.50)) add(finding);
      }
    }
  }
  return critical;
}

function rawFindingShapeValid(finding, sourceRefs = []) {
  return !findingEntryInvalid(finding)
    && !findingPathInvalid(finding.file, sourceRefs)
    && typeof finding.confidence === 'number' && Number.isFinite(finding.confidence) && finding.confidence >= 0 && finding.confidence <= 1
    && Object.hasOwn({ manual: 0, gated_auto: 1, advisory: 2, safe_auto: 3 }, finding.autofix_class)
    && Array.isArray(finding.evidence) && finding.evidence.length > 0 && finding.evidence.every(item => typeof item === 'string' && item.trim());
}

function reviewCoverageComplete(record, required, { workspace, home, live = true, sourceRefs = [] } = {}) {
  if (!record || record.coverage?.complete !== true || !Array.isArray(record.results) || !Array.isArray(required)) return false;
  if (record.failures !== undefined && (!Array.isArray(record.failures) || record.failures.length)) return false;
  if (record.status !== undefined && record.status !== 'ok') return false;
  if (!required.length) return record.version === 1 && record.results.length === 0;
  if (record.results.length !== required.length) return false;
  if (!record.results.every(result => result?.status === 'completed' && required.includes(result.reviewer) && result.raw?.reviewer === result.reviewer && result.raw?.status === 'completed' && Array.isArray(result.raw?.findings) && Array.isArray(result.raw?.residual_risks) && result.raw.residual_risks.every(item => typeof item === 'string') && Array.isArray(result.raw?.testing_gaps) && result.raw.testing_gaps.every(item => typeof item === 'string') && Array.isArray(result.errors) && !result.errors.length)) return false;
  const selectedOnly = record.scope?.mode === 'selected-document-v1';
  for (const result of record.results) {
    for (const finding of result.raw.findings) {
      if (live) {
        if (!workspace || normalizeFinding(workspace, finding, sourceRefs, selectedOnly, { home }).errors.length) return false;
      } else if (!rawFindingShapeValid(finding, sourceRefs)) return false;
    }
  }
  const ledgerNeeded = record.kind !== 'document' && required.includes(FLOW_REVIEWER) && (touchesSource(record.scope?.changedFiles) || record.results.some(result => result?.reviewer === FLOW_REVIEWER && result.raw?.flow_ledger !== undefined));
  if (ledgerNeeded) {
    const flow = record.results.find(result => result?.reviewer === FLOW_REVIEWER);
    const lineCount = live && workspace ? workspaceLines(workspace) : null;
    if (validateFlowLedger(flow?.raw?.flow_ledger, Array.isArray(flow?.raw?.findings) ? flow.raw.findings : [], { lineCount }).errors.length) return false;
  }
  return required.every(id => record.results.filter(result => result?.reviewer === id && result.status === 'completed').length === 1);
}

export function authorReviewTour({ workspace, plan, packetId, input, home, copilotHome, dryRun = false }) {
  const recordRoot = planRecordRoot(workspace, plan);
  let recordHome = plan ? planHome(workspace, plan, home) : home;
  if (!ID.test(packetId || '')) throw usage('--packet requires the captured packet ID');
  const packet = readReviewRecord(recordRoot, `reviews/packets/${packetId}.json`, { home: recordHome });
  if (!packet || packet.id !== packetId || packetHash(packet) !== packetId) throw usage('Review packet is missing or tampered');
  if (!plan && packet.plan) {
    plan = loadPlan(workspace, packet.plan, { home });
    if (!plan) throw usage('Review plan is missing or invalid');
    recordHome = planHome(workspace, plan, home);
  }
  if (packet.plan !== (plan?.path || null)) throw usage('Review packet is missing, tampered or bound to another plan');
  if (packet.version !== 2) throw usage('Review packet version requires current preparation; version 1 records remain readable');
  const scopeNow = () => packetScopeNow(workspace, plan, packet, copilotHome, recordHome);
  return createReviewTour({ workspace, home: recordHome, plan, packet, input, copilotHome, currentScope: scopeNow(), scopeNow, dryRun });
}

function reviewArtifactPresent(recordRoot, rel, home) {
  const root = checkoutRuntimeDir(recordRoot, { home });
  const full = path.join(root, stripRuntimePrefix(rel));
  try { fs.lstatSync(full); return true; }
  catch (error) {
    if (error.code !== 'ENOENT') return true;
    let current = path.dirname(full);
    while (current.startsWith(root) && current !== root) {
      try { if (fs.lstatSync(current).isSymbolicLink()) return true; }
      catch (ancestorError) { if (ancestorError.code !== 'ENOENT') return true; }
      current = path.dirname(current);
    }
    return false;
  }
}

export function latestReviewArtifacts(recordRoot, recordHome, plan) {
  const pointerRel = `reviews/latest/${reviewKey(plan)}.json`;
  const pointerPresent = reviewArtifactPresent(recordRoot, pointerRel, recordHome);
  const pointer = pointerPresent ? readReviewRecord(recordRoot, pointerRel, { home: recordHome }) : null;
  const recordRel = ID.test(pointer?.id || '') ? `reviews/records/${pointer.id}.json` : null;
  const recordPresent = Boolean(recordRel && reviewArtifactPresent(recordRoot, recordRel, recordHome));
  const record = recordPresent ? readReviewRecord(recordRoot, recordRel, { home: recordHome }) : null;
  const recordValue = record ? (({ id, recordedAt, ...value }) => value)(record) : null;
  const recordHashOk = Boolean(record && record.id && (record.version === 2 ? reviewHash(recordValue) : recordHash(recordValue)) === record.id);
  const recordIdentityBroken = pointerPresent && (!pointer || !ID.test(pointer.id || '') || !record || ![1, 2].includes(record.version) || pointer.version !== record.version || record.id !== pointer.id || record.plan !== plan.path || !recordHashOk || (record.version === 1 && record.adaptive));
  const v2PacketInvalid = record?.version === 2 && (typeof record.packet !== 'string' || !ID.test(record.packet));
  const referencedPacket = Boolean(v2PacketInvalid || (typeof record?.packet === 'string' && record.packet));
  const packet = ID.test(record?.packet || '') ? readReviewRecord(recordRoot, `reviews/packets/${record.packet}.json`, { home: recordHome }) : null;
  const packetBroken = referencedPacket && (!packet || packet.id !== record.packet || packetHash(packet) !== packet.id || packet.plan !== plan.path || ![1, 2].includes(packet.version) || packet.version !== record.version || (record.version === 2 && packet && (packet.kind !== record.kind || JSON.stringify(packet.required) !== JSON.stringify(record.required) || stableJson(packet.adaptive || null) !== stableJson(record.adaptive || null) || JSON.stringify(packet.declaredRequired || packet.required) !== JSON.stringify(record.declaredRequired))));
  const recordScopeIncomplete = Boolean(record && (!record.scope || typeof record.scope !== 'object' || Array.isArray(record.scope)
    || (record.scope.mode !== 'selected-document-v1' && ['base', 'contractVersion', 'executionPhase', 'policyDigest', 'planDigest', 'changedFiles', 'workspaceDigest', 'head'].some(key => !Object.hasOwn(record.scope, key)))));
  const recordShapeInvalid = Boolean(record && (!Array.isArray(record.findings) || record.findings.some(finding => findingEntryInvalid(finding) || findingPathInvalid(finding.file, record.kind === 'document' ? packet?.preparation?.refs || [] : [])) || !Array.isArray(record.results) || !record.coverage || typeof record.coverage !== 'object' || Array.isArray(record.coverage)));
  const scopeMismatch = Boolean(!packetBroken && packet && record && stableJson(record.scope) !== stableJson(packet.scope));
  return { pointer, record, packet, recordBroken: recordIdentityBroken || recordScopeIncomplete || recordShapeInvalid, recordIdentityBroken, recordScopeIncomplete, referencedPacket, packetBroken, scopeMismatch };
}

/** Server-derived handoff evidence for the native decision agent; input claims never establish readiness. */
export function reviewReadinessEvidence({ workspace, home, copilotHome, planPath }) {
  const failures = [];
  const plan = typeof planPath === 'string' ? loadPlan(workspace, planPath, { home }) : null;
  if (!plan) return { ready: false, binding: { plan: planPath || null }, failures: ['A current valid plan is required for review readiness'], tour: { status: 'missing', id: null, markdownPath: null } };
  try {
    const recordRoot = planRecordRoot(workspace, plan);
    const recordHome = planHome(workspace, plan, home);
    const catalog = discoverCapabilities({ workspace, home: recordHome, copilotHome, limit: 1 });
    const artifacts = latestReviewArtifacts(recordRoot, recordHome, plan);
    const evidence = readEvidence(recordRoot, plan.path, { home: recordHome });
    const verification = validateEvidence({ workspace, plan, evidence, copilotHome, maxAgeHours: loadPolicy(workspace, null, { copilotHome, home: recordHome }).evidenceTtlHours });
    const reviewBase = verification.pass ? evidence?.binding?.base ?? null : undefined;
    const review = validateReview({ workspace, plan, copilotHome, home: recordHome, requireHandoff: adaptiveHandoffRequired(plan, catalog), artifacts, ...(verification.pass ? { base: reviewBase } : {}) });
    if (!review.pass) failures.push(review.message);
    if (review.critical.length) failures.push('Critical review findings remain open');
    const { record, packet, recordBroken, recordIdentityBroken, recordScopeIncomplete, referencedPacket, packetBroken, scopeMismatch } = artifacts;
    if (recordBroken) failures.push('Review record is missing or tampered');
    if (packetBroken) failures.push('Review packet is missing or tampered');
    if (scopeMismatch) failures.push('Review record scope does not match the review packet');
    if (record && !recordBroken && !reviewCoverageComplete(record, packet?.required || record.required, { workspace, home: recordHome, sourceRefs: record.kind === 'document' ? packet?.preparation?.refs || [] : [] })) failures.push('Review coverage is incomplete');
    if (record && !recordBroken && reviewCriticalFindings(record).length) {
      failures.push('Critical review findings remain open');
    }
    if (record && !recordBroken && packet && !packetBroken) {
      const observationFailure = independentObservationFailure({ workspace, home: recordHome, copilotHome, packet, record });
      if (observationFailure) failures.push(observationFailure);
    }
    if (adaptiveHandoffRequired(plan, catalog) && (packet?.kind !== 'code' || packet?.adaptive?.independentReview !== true || packet?.adaptive?.policyRevision !== catalog.policyRevision || !packet?.preparation?.catalog || !reviewCoverageComplete(record, packet?.required || record?.required, { workspace, home: recordHome, sourceRefs: record?.kind === 'document' ? packet?.preparation?.refs || [] : [] }))) {
      failures.push('Adaptive handoff requires a current independent review packet and complete specialist coverage');
    }
    if (!verification.pass) failures.push(verification.message);
    else if ((evidence.checks?.find(check => check.id === 'required-reviews')?.record || null) !== (review.record?.id || null)) {
      failures.push('Collected review changed after verification; reverify against the current review record');
    }
    let currentScope = null;
    if (packet && !packetBroken) {
      try {
        currentScope = packetScopeNow(workspace, plan, packet, copilotHome, recordHome);
        if (!recordBroken && !scopeMismatch && stableJson(currentScope) !== stableJson(packet.scope)) {
          failures.push('Reviewed content or policy changed; prepare and review the current scope');
        }
        if (!recordBroken && !scopeMismatch && packet.scope?.mode !== 'selected-document-v1') {
          try {
            if (!reviewScopesMatch(workspace, packet.scope, currentReviewScope(workspace, plan, verification.pass ? reviewBase : null, copilotHome))) {
              failures.push('Reviewed content or policy changed; prepare and review the current scope');
            }
          } catch (error) { failures.push(error.message); }
        }
        if (!recordBroken && !scopeMismatch && packet.version === 2) {
          try {
            const unavailable = unavailableReviewDefinition(packet);
            if (unavailable) failures.push(unavailable);
            else if (!preparationMatchesPacket(packet)
              || !preparationIsCurrent(workspace, packet.preparation, { plan, home: recordHome, copilotHome })
              || !packetCoversMandatoryReviewers(workspace, plan, packet)) {
              failures.push('Review definitions or retrieved sources changed');
            }
          } catch (error) { failures.push(error.message); }
        }
      } catch (error) { failures.push(error.message); currentScope = null; }
    }
    const tour = recordIdentityBroken || recordScopeIncomplete || packetBroken
      ? { status: 'stale', id: null, markdownPath: null }
      : reviewTourStatus({ workspace, home: recordHome, packet, currentScope, plan, copilotHome });
    let scope = recordBroken || scopeMismatch ? null : currentScope;
    if (!scope && !packet && !referencedPacket && !recordBroken) {
      try {
        scope = record ? packetScopeNow(workspace, plan, { scope: record.scope }, copilotHome, recordHome) : currentReviewScope(workspace, plan, verification.pass ? reviewBase : null, copilotHome);
        if (record && stableJson(scope) !== stableJson(record.scope)) {
          failures.push('Reviewed content or policy changed; prepare and review the current scope');
        }
        if (record && verification.pass && record.scope?.mode !== 'selected-document-v1' && !reviewScopesMatch(workspace, record.scope, currentReviewScope(workspace, plan, reviewBase, copilotHome))) {
          failures.push('Reviewed content or policy changed; prepare and review the current scope');
        }
      } catch (error) { failures.push(error.message); }
    }
    const binding = { plan: plan.path, scope, policyRevision: catalog.policyRevision, review: recordBroken ? null : record?.id || null, packet: recordBroken || packetBroken ? null : packet?.id || null, verification: evidence ? reviewHash(evidence) : null };
    return { ready: failures.length === 0, binding, failures: [...new Set(failures)], tour: { status: tour.status, id: tour.id || null, markdownPath: tour.markdownPath || null } };
  } catch (error) {
    let tour = { status: 'stale', id: null, markdownPath: null };
    try {
      const recordRoot = planRecordRoot(workspace, plan);
      const recordHome = planHome(workspace, plan, home);
      const { record, packet, recordIdentityBroken, recordScopeIncomplete, packetBroken } = latestReviewArtifacts(recordRoot, recordHome, plan);
      let currentScope = null;
      if (packet && !packetBroken) {
        try { currentScope = packetScopeNow(workspace, plan, packet, copilotHome, recordHome); }
        catch { currentScope = null; }
      }
      if (recordIdentityBroken || recordScopeIncomplete || packetBroken) tour = { status: 'stale', id: null, markdownPath: null };
      else {
        const checked = reviewTourStatus({ workspace, home: recordHome, packet, currentScope, plan, copilotHome });
        tour = { status: checked.status, id: checked.id || null, markdownPath: checked.markdownPath || null };
      }
    } catch {}
    return { ready: false, binding: { plan: plan.path }, failures: [...new Set([...failures, error.message])], tour };
  }
}

function firstChangedLines(diff, files) {
  const locations = [];
  let file, line;
  for (const row of diff.split('\n')) {
    if (row.startsWith('diff --git ')) { file = null; line = null; }
    else if (!file && row.startsWith('+++ b/') && files.has(row.slice(6))) file = row.slice(6);
    else if (file && row.startsWith('@@ ')) line = Number(row.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)?.[1]);
    else if (line && row.startsWith(' ')) line++;
    else if (line && row.startsWith('+')) {
      locations.push(`${file}:${line}`);
      if (locations.length === 6) break;
      line = null;
    }
  }
  return locations;
}

function compactImpactAndProbes(packet, impact, relatedTests, recommendedTestCmd, guided) {
  const changedList = Array.isArray(packet.scope?.changedFiles) ? packet.scope.changedFiles : [];
  const changed = new Set(changedList);
  const impactFiles = impact.slice(0, 8);
  const diff = String(packet.preparation?.diff || '');
  const addedLines = diff
    .split(/\r?\n/)
    .filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => line.slice(1))
    .join('\n');
  const hints = [];
  const uneditedRelated = relatedTests.filter(f => !changed.has(f));
  const checkTargets = [...new Set([...impactFiles, ...uneditedRelated])].slice(0, 4);
  if (!guided && recommendedTestCmd) {
    const callers = impactFiles.length ? `Check callers for contract drift in ${impactFiles.slice(0, 3).join(', ')}. ` : '';
    hints.push(`${callers}Run the FULL related test file(s) with ${recommendedTestCmd}`.slice(0, 200));
  } else if (!guided && checkTargets.length) {
    hints.push(`Run related/dependent test(s) and check callers for contract drift: ${checkTargets.join(', ')}.`.slice(0, 160));
  }
  const symptomGuardAdded = /(?:\breturn\s+None\b|\bexcept\b[\s\S]{0,60}?\b(?:pass|return\s+None)\b|\.has\(|\bisinstance\(|sum\(\s*1\s+for\b|workaround|recognizes)/i.test(addedLines);
  const symptomContext = addedLines.trim().length > 0 && /\bdef\s+(?:__len__|pretty_symbol)\b/.test(diff);
  if (symptomGuardAdded || symptomContext) {
    hints.push('Root-cause challenge: verify you fixed the origin helper/invariant/exception-raising function rather than patching a caller, getter, or symptom; test direct invocation of the underlying primitive and every example from the request.');
  }
  if (/(?:os\.environ|getenv|process\.env|_DISABLED|_ENABLED|truthy|bool)/i.test(diff)) {
    hints.push('Flag-parsing check: verify case-insensitive truthy/falsy variants (1/true/yes/t/y vs 0/false/no/empty) and exact return/logging contract.');
  }
  if (/(?:\bretry\b|\battempts?\b|\bmax_|\bdead_letter\b|\bexhaust|\bcredit\b|\brefund\b|\bnegative\b|>=|<=)/i.test(diff)) {
    hints.push('Boundary check: explicitly test exact threshold/off-by-one (== max), zero, and negative/credit/exhaustion transitions.');
  }
  if (hints.length < 4 && /\b(?:offset|window|center|slice|step|position|index)\b|\/\/\s*2/.test(diff)) {
    hints.push('Check even/odd sizes and off-by-one boundaries for non-default offsets.');
  }
  if (hints.length < 4 && /(?:^|\n)\s*(?:class\s+\w+|def\s+[a-zA-Z]\w*|export\s+(?:function|class|const)\s+\w+|__all__\s*=)/.test(addedLines)) {
    hints.push('API contract check: verify every public class, function, field, and error code matches README/spec and callers.');
  }
  if (hints.length < 4 && changedList.some(f => /\.docx$/i.test(f) || /^output\//i.test(f))) {
    hints.push('Document check: verify every file in documents/ was inspected (including .docx XML <w:ins>/<w:del>) and every claim is grounded in source text.');
  }
  if (hints.length < 4 && /\b(auth|token|secret|password|exec|spawn|eval|unlink|rmSync|rmtree|sql|SELECT|DELETE|DROP|path\.join)\b/i.test(diff)) {
    hints.push('Check injection, path-traversal, and cleanup/permission boundaries.');
  }
  if (hints.length < 4 && /\b(catch|throw|raise|except|finally|ValueError|KeyError|TypeError|IndexError|AttributeError)\b/.test(diff)) {
    hints.push('Exercise error/exception paths and verify exact message and exception type.');
  }
  if (hints.length < 4 && /\b(null|undefined|None|strip|trim|len\(|length|slice|split)\b/.test(diff)) {
    hints.push('Check empty, null/None, zero, and whitespace boundary inputs.');
  }
  if (hints.length < 4 && /\b(async|await|Promise|lock|mutex|thread|retry|timeout)\b/.test(diff)) {
    hints.push('Check rejection/cancellation, retry idempotency, and ordering.');
  }
  return { impactFiles, probeHints: hints.slice(0, guided ? 2 : 4), addedLines,
    changedLines: guided ? firstChangedLines(diff, changed) : undefined };
}

export async function reviewResultOf(argv, { delivery = false } = {}) {
  const flags = parseFlags(argv);
  const positionals = positionalsOf(argv);
  const verb = positionals[0] || 'prepare';
  const guided = delivery || !positionals.length;
  if (!REVIEW_VERBS.includes(verb)) throw usage('review requires prepare, assemble or tour');
  const boundary = argv.indexOf('--');
  const unexpected = positionals[1] ?? (boundary === -1 ? undefined : argv[boundary + 1]);
  if (unexpected !== undefined) throw usage(`review: unexpected argument ${unexpected}; use --file for input paths`);
  if (verb !== 'prepare' && flags.files?.length > 1) throw usage(`review ${verb}: --file accepts one JSON document`);
  if (verb === 'tour' && !flags.files?.length) throw usage('review tour requires --file');
  const workspace = path.resolve(flags.workspace);
  if (guided) {
    if (verb === 'prepare' && (flags.verify || flags.complete || flags.packet || flags.files)) throw usage('Use ae finish --file - to submit review results');
    if (flags.plan === null) flags.plan = readSession(workspace, { home: flags.harnessHome })?.activePlan;
    if (!flags.plan) {
      const standalone = verb === 'prepare' ? ' For standalone review, run ae review prepare.' : '';
      throw usage('No active delivery plan. Specify --plan <path>.' + standalone);
    }
    flags.base ??= 'HEAD';
    flags.compact = true;
  }
  const plan = flags.plan ? loadPlan(workspace, flags.plan, { home: flags.harnessHome }) : null;
  const pendingTasks = guided && plan ? pendingPlanTasks(plan) : undefined;
  const progressAction = 'Before finishing, record only completed IDs via ae_plan_update or ae plan-update --file -. Use version 1, a new id, action "progress", pendingTasks.expect as expect and progress.tasks as a list of IDs.';
  if (flags.plan && !plan) throw usage('Review plan is missing or invalid');
  const copilotHome = resolveCopilotHome(flags.copilotHome);
  if (verb === 'prepare') {
    const packet = prepareReview({ workspace, plan, home: flags.harnessHome, base: flags.base, copilotHome, kind: flags.domain || 'code', reviewers: flags.reviewers || [], files: flags.files, maxBytes: argv.some(a => a.startsWith('--max-bytes')) ? flags.maxBytes : 16384, dryRun: flags.dryRun });
    const packetPath = `reviews/packets/${packet.id}.json`;
    if (flags.compact) {
      const compactLedger = guided && !packet.adaptive?.independentReview;
      const { needsFlowLedger, template } = buildAssembleTemplate(packet, compactLedger);
      if (compactLedger) {
        const prefix = packet.id.slice(0, 16);
        const match = resolvePacketId({ recordRoot: planRecordRoot(workspace, plan), recordHome: planHome(workspace, plan, flags.harnessHome), plan, rawPacketId: prefix });
        if (match === packet.id) template.packet = prefix;
        template.learning_decision = { operation: `lesson-${prefix}`, decision: '<publish|no-learning>', rationale: '' };
      }
      const changedFiles = packet.scope?.changedFiles || [];
      const impact = relatedImpactFiles(packet.preparation?.impact, changedFiles);
      const candidates = discoverRelatedTestFiles(workspace, changedFiles, impact, Infinity);
      const relatedTests = candidates.slice(0, 8);
      const required = plan?.fm.verification?.required;
      const home = planHome(workspace, plan, flags.harnessHome);
      let missingTestTargets = [];
      if (guided && Array.isArray(required) && isProjectTrusted({ workspace, home, copilotHome })) {
        const named = loadNamedChecks(workspace, { home });
        if (!named.error) missingTestTargets = relatedTestRequirements(named.checks, required)
          .filter(({ mode }) => !selectRelatedTestArgs(candidates, mode, changedFiles).length);
      }
      const recommendedTestCmd = buildRecommendedTestCmd(workspace, relatedTests);
      const discoveredTests = guided && relatedTests.length ? [] : discoverExistingTestFiles(workspace);
      const existingTestFiles = [...new Set([...relatedTests, ...discoveredTests])].slice(0, 10);
      const { impactFiles, probeHints, addedLines, changedLines } = compactImpactAndProbes(packet, impact, relatedTests, recommendedTestCmd, guided);
      const challenge = decisionChallenge(plan?.sections.acceptanceText, plan?.title, changedFiles.join('\n'), addedLines);
      const guidance = guided && evidenceGuidance([plan?.title, plan?.sections.acceptanceText, addedLines].join('\n'), {
        challenge, callers: impactFiles.filter(file => !TEST_FILE.test(file)), changedFiles,
        proseOnly: changedFiles.length > 0 && !touchesSource(changedFiles),
      });
      const canConsult = challenge && packet.adaptive && readSession(workspace, { home: flags.harnessHome })?.sessionId
        && discoveryPolicy({ workspace, home: flags.harnessHome, copilotHome }).policy?.grants?.decision;
      const scope = guided ? validatePlanScope({ workspace, plan, base: flags.base }) : null;
      const testPrefix = existingTestFiles.length === 0
        ? 'NO test files exist in this workspace (existingTestFiles: []): use verdict:"gap", test:null. '
        : `Existing test files: ${existingTestFiles.join(', ')}. `;
      return {
        id: packet.id,
        plan: packet.plan,
        kind: packet.kind,
        required: packet.required,
        changedFiles,
        impactFiles,
        ...(guided ? { guidance, changedLines } : {}),
        challenge,
        ...(canConsult ? { decisionAgent: 'For a disputed finding, prepare its exact packet using native-decisions.md. Invoke decision-agent through the host and record the observed verdict.' } : {}),
        relatedTests,
        ...(missingTestTargets.length ? { missingTestTargets, testPaths: scopedTestPaths(scope.allowed) } : {}),
        ...(recommendedTestCmd ? { recommendedTestCmd } : {}),
        probeHints,
        existingTestFiles: guided && relatedTests.length ? undefined : existingTestFiles,
        failures: packet.preparation?.failures || [],
        flowLedgerRequired: needsFlowLedger,
        pendingTasks,
        ...(needsFlowLedger && compactLedger ? {
          flowClasses: FLOW_CLASSES,
          flowLedgerRules: [
            'Cover all 8 classes for the same entry. Name entry once in the positive row. Vary input on each additional trace. List only untraced class names in not_applicable. Multiple entries require all rows for each.',
            'Use single file:line hops (no ranges). For a gap use test:null. For a defect name the finding.',
            existingTestFiles.length ? `A pass needs an existing test file and case, e.g. "${existingTestFiles[0]}: case".` : 'No test file found. Use a gap for untested flows.',
          ].join(' '),
        } : needsFlowLedger ? {
          flowLedgerRules: `${testPrefix}verdict must be pass|defect|gap|not-applicable (same entry across all 8 flow_classes; path hops are single <file>:<line>, no ranges; "pass" requires test:"<existing-test-file>: <case>", "gap" uses test:null, "not-applicable" uses path:[] & test:null, finding:null unless "defect").`,
        } : {}),
        assembleInstructions: 'Replace placeholders with observed flows and set each reviewer status to completed only after review.',
        assembleTemplate: template,
        ...(scope && scope.status !== 'passed' ? {
          scopeViolations: scope.violations, scopeMessage: scope.message,
          nextAction: 'Resolve scope issues or submit an authorized amendment. Refresh the gate before editing, then run ae review.',
        } : missingTestTargets.length ? {
          nextAction: 'A required check has no matching target. Add a focused regression test within scope or amend scope and refresh the gate first. Re-run review after edits.',
        } : pendingTasks ? {
          nextAction: progressAction,
        } : compactLedger ? {
          nextAction: 'Resolve gaps. Choose no-learning with rationale, or publish a reusable private lesson with title and body. Submit the filled template as decision to ae_finish or use ae finish --file -.',
        } : guided ? { nextAction: 'Resolve gaps. Submit the template plus learning_decision to ae_finish or use ae finish --file -.' } : {}),
      };
    }
    return { ...packet, packetPath, persisted: !flags.dryRun };
  }
  const text = flags.files?.length && flags.files[0] !== '-' ? readFileNoFollow(path.resolve(workspace, flags.files[0]), { maxBytes: 1024 * 1024 }) : readBoundedInput();
  if (!text || Buffer.byteLength(text) > 1024 * 1024) throw usage('Review input is absent, unreadable, or too large');
  let input;
  try { input = JSON.parse(text); } catch { throw usage('Review input must be JSON'); }
  if (verb === 'tour') return authorReviewTour({ workspace, plan, home: flags.harnessHome, packetId: flags.packet, input, copilotHome, dryRun: flags.dryRun });
  if (flags.complete && !flags.verify) {
    throw usage('--complete on review assemble requires --verify');
  }
  const inlineLearningDecision = input && typeof input === 'object' && !Array.isArray(input)
    ? (input.learning_decision ?? input.learningDecision ?? null)
    : null;
  if (flags.complete && (!inlineLearningDecision || typeof inlineLearningDecision !== 'object' || Array.isArray(inlineLearningDecision))) {
    throw usage('--complete on review assemble requires a "learning_decision" object in the JSON input — example: {"operation":"op-compound-1","decision":"no-learning","rationale":"..."}');
  }
  let reviewPayload = input;
  if (input && typeof input === 'object' && !Array.isArray(input) && (Object.hasOwn(input, 'learning_decision') || Object.hasOwn(input, 'learningDecision'))) {
    const { learning_decision: _ld1, learningDecision: _ld2, ...rest } = input;
    reviewPayload = rest;
  }
  const recordRoot = planRecordRoot(workspace, plan);
  const recordHome = plan ? planHome(workspace, plan, flags.harnessHome) : flags.harnessHome;
  const flagPacketId = flags.packet ? resolvePacketId({ recordRoot, recordHome, plan, rawPacketId: flags.packet }) : null;
  const inputPacketId = reviewPayload && typeof reviewPayload === 'object' && typeof reviewPayload.packet === 'string'
    ? resolvePacketId({ recordRoot, recordHome, plan, rawPacketId: reviewPayload.packet })
    : null;
  if (delivery && (!/^[a-f0-9]{16,64}$/.test(reviewPayload?.packet || '') || !ID.test(inputPacketId || ''))) {
    throw usage('Use the unique packet ID returned by ae review');
  }
  if (flagPacketId && inputPacketId && inputPacketId !== flagPacketId) {
    throw usage('--packet must match input.packet');
  }
  const effectivePacketId = flagPacketId || inputPacketId || null;
  const normalizedInput = reviewPayload && typeof reviewPayload === 'object' && !Array.isArray(reviewPayload) && effectivePacketId
    ? { ...reviewPayload, packet: effectivePacketId }
    : reviewPayload;
  if (delivery && Array.isArray(normalizedInput?.results)) normalizedInput.results = normalizedInput.results.map(expandFlowDecisions);
  // Loaded on demand: decision-agent already imports this module, and only assembly with verifications reads it.
  let verificationFor;
  if (normalizedInput?.verifications !== undefined) {
    const { findingVerification } = await import('./decision-agent.mjs');
    verificationFor = requestId => findingVerification({ workspace, home: flags.harnessHome, requestId });
  }
  const replay = flags.complete && plan?.status === 'done' && !flags.dryRun;
  const result = assembleReview({ workspace, plan, home: flags.harnessHome, packetId: effectivePacketId, input: normalizedInput, copilotHome, dryRun: flags.dryRun || replay, verificationFor });
  let verifySummary = null;
  if (replay) {
    const latest = readReviewRecord(recordRoot, `reviews/latest/${reviewKey(plan)}.json`, { home: recordHome });
    const evidence = readEvidence(recordRoot, plan.path, { home: recordHome });
    if (result.status !== 'ok' || latest?.id !== result.id || evidence?.binding?.base !== (flags.base || 'HEAD')
      || evidence.outcome !== 'passed' || !readReviewRecord(recordRoot, result.observationPath, { home: recordHome })) {
      throw usage('A completed plan requires the original review and current verification evidence');
    }
    verifySummary = { outcome: evidence.outcome, evidencePath: evidence.evidencePath,
      checksPassed: evidence.checks.filter(c => c.status === 'passed').length, failedChecks: [], scopeViolations: [], nextAction: null, replayed: true };
  } else if (flags.verify && result.status === 'ok' && !flags.dryRun) {
    // verify.mjs imports validateReview and adaptiveHandoffRequired from this module.
    const { runVerify } = await import('./verify.mjs');
    const verifyRes = await runVerify({
      workspace,
      flags: { ...flags, plan: plan?.path || flags.plan, base: flags.base || 'HEAD' },
    });
    const diffFingerprint = verifyRes.diffFingerprint;
    const sessionHome = flags.harnessHome || flags.home;
    const previous = readSession(workspace, { home: sessionHome }) || {};
    writeSession(
      workspace,
      {
        ...previous,
        activePlan: verifyRes.plan || previous.activePlan || null,
        lastVerifyAt: new Date().toISOString(),
        lastVerifyOutcome: verifyRes.outcome,
        lastEvidencePath: verifyRes.evidencePath,
        ...(typeof diffFingerprint === 'string' ? { diffFingerprint } : {}),
      },
      false,
      { home: sessionHome },
    );
    const checkById = new Map((verifyRes.checks || []).map(c => [c.id, c]));
    const enrichedFailedChecks = (verifyRes.failedChecks || []).map(fc => {
      const full = checkById.get(fc.id);
      const combined = `${full?.stdout || ''}\n${full?.stderr || ''}`.trim();
      if (!combined) return fc;
      return { ...fc, outputTail: combined.slice(-1000) };
    });
    verifySummary = {
      outcome: verifyRes.outcome,
      evidencePath: verifyRes.evidencePath || null,
      checksPassed: (verifyRes.checks || []).filter(c => c.status === 'passed').length,
      failedChecks: enrichedFailedChecks,
      ...(verifyRes.blockedChecks ? { blockedChecks: verifyRes.blockedChecks } : {}),
      nextAction: verifyRes.nextAction ?? null,
      scopeViolations: verifyRes.scopeViolations || [],
    };
  }
  let compoundSummary = null;
  let completedSummary = null;
  if (flags.complete && result.status === 'ok' && verifySummary?.outcome === 'passed' && !flags.dryRun) {
    const targetPlanPath = plan?.path || flags.plan || readSession(workspace, { home: flags.harnessHome || flags.home })?.activePlan || null;
    const compoundRes = await runCompound({
      workspace,
      copilotHome,
      flags: {
        ...flags,
        plan: targetPlanPath,
        learningDecision: '-',
        learningDecisionData: inlineLearningDecision,
      },
      log: () => {},
    });
    compoundSummary = {
      pass: Boolean(compoundRes.pass),
      exitCode: compoundRes.exitCode,
      decision: compoundRes.decision || compoundRes.kind || null,
      blockedReason: compoundRes.blockedReason || null,
    };
    completedSummary = compoundRes.completed;
  }
  const recordPath = `reviews/records/${result.id}.json`;
  if (flags.compact) {
    const missingReviewers = result.coverage?.missing || [];
    const reviewerErrors = result.results
      .filter(entry => Array.isArray(entry.errors) && entry.errors.length)
      .map(entry => ({ reviewer: entry.reviewer, errors: entry.errors }));
    const missingRequirements = [
      ...missingReviewers.map(reviewer => ({ reviewer, reason: 'missing' })),
      ...reviewerErrors,
    ];
    let nextAction = flags.complete ? null : verifySummary?.nextAction ?? null;
    if (result.status === 'blocked') {
      const flowErr = reviewerErrors.some(e => e.reviewer === FLOW_REVIEWER && e.errors.some(m => /flow_ledger/i.test(m)));
      const names = [...new Set([...missingReviewers, ...reviewerErrors.map(e => e.reviewer).filter(Boolean)])];
      nextAction = guided
        ? `Correct the reported errors for ${names.join(', ') || 'the missing reviews'} and resubmit via ae finish --file -.`
        : `Fix and resubmit ae review assemble --packet ${result.packet} --compact for: ${names.join(', ') || 'failed entries'}${flowErr ? ' (ensure spec-flow-analyzer flow_ledger covers all 8 flow_classes with valid file:line hops and test paths)' : ''}.`;
    } else if (verifySummary && verifySummary.outcome !== 'passed') {
      const failedNames = (verifySummary.failedChecks || []).map(c => c.id).join(', ') || 'verify';
      const planArg = plan?.path || flags.plan || '<path>';
      const recovery = verifySummary.nextAction || `Fix failing checks (${failedNames}).`;
      const guidedRecovery = verifySummary.failedChecks?.length
        ? `Inspect ${failedNames}. Check the unchanged base before attributing a failure to the edit.`
        : recovery.replace(/,? (?:and |then )?rerun ae verify\.$/, '.');
      nextAction = guided
        ? `${guidedRecovery} After edits run ae review, then resubmit with ae finish --file -.`
        : `${recovery} After edits, re-run ae review prepare --plan ${planArg} --base HEAD --compact --json and ae review assemble --plan ${planArg} --packet latest --base HEAD --verify --complete --compact --file - --json.`;
    } else if (compoundSummary && !compoundSummary.pass) {
      nextAction = compoundSummary.blockedReason || 'Resolve the learning decision.';
    } else if (completedSummary && !completedSummary.ok) {
      nextAction = completedSummary.error;
    }
    if (pendingTasks && verifySummary?.failedChecks?.length === 1 && verifySummary.failedChecks[0].id === 'phase-tasks') nextAction = progressAction;
    if (guided && verifySummary && verifySummary.outcome !== 'passed') verifySummary.nextAction = nextAction;
    const findings = result.findings || [];
    return {
      status: result.status,
      id: result.id,
      packet: result.packet,
      recordPath,
      persisted: !flags.dryRun,
      coverage: result.coverage,
      missingRequirements,
      pendingTasks,
      nextAction,
      findingsCount: findings.length,
      criticalCount: findings.filter(f => f.severity === 'P1').length,
      findings,
      ...(verifySummary ? { verify: verifySummary } : {}),
      ...(compoundSummary ? { compound: compoundSummary } : {}),
      ...(completedSummary ? { completed: completedSummary, terminal: completedSummary.ok } : {}),
    };
  }
  const rendered = renderReview({ ...result, recordPath });
  return {
    ...result,
    results: result.results.map(({ raw, ...entry }) => entry),
    recordPath,
    report: rendered.text,
    reportOmittedRows: rendered.omittedRows,
    persisted: !flags.dryRun,
    ...(verifySummary ? { verify: verifySummary } : {}),
    ...(compoundSummary ? { compound: compoundSummary } : {}),
    ...(completedSummary ? { completed: completedSummary, terminal: completedSummary.ok } : {}),
  };
}

export async function cmdReview(argv, options) {
  const result = await reviewResultOf(argv, options);
  console.log(redactedJson(result));
  return (
    result.status === 'blocked'
    || (result.verify && result.verify.outcome !== 'passed')
    || (result.compound && !result.compound.pass)
    || (result.completed && !result.completed.ok)
  ) ? 1 : 0;
}
