import fs from 'node:fs';
import { planRecordRoot, planHome } from './plan-authority.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseFlags } from './flags.mjs';
import { positionalsOf } from './positionals.mjs';
import { loadPlan } from './plan-parse.mjs';
import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import { gitMetadataEnvironment } from '../corpus/hooks/lib/product-diff.mjs';
import { createEvidenceBinding, proofPolicyDigest, readEvidence, validateEvidence } from './evidence.mjs';
import { loadPolicy } from './policy.mjs';
import { collectChangedFiles } from './plan-scope.mjs';
import { readFileNoFollow, writeFileContained, readBoundedInput } from './fs-safe.mjs';
import { readSession } from './session.mjs';
import { checkoutRuntimeDir, ensureCheckoutRuntimeDir, stripRuntimePrefix } from './project-layout.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { redactedJson } from './redact.mjs';
import { reviewPreparation, preparationIsCurrent, preparationMatchesPacket, preparationRefsCurrent, preparationChecksCurrent, packetCoversMandatoryReviewers, packetHasOpenCheckDiagnostics, liveReviewCheckFailures, selectedDocumentSources, refreshDocumentSources, reviewHash, stableJson, compareText, DOCUMENT_REVIEW_DEFINITIONS, FLOW_REVIEWER, unavailableReviewDefinition } from './review-preparation.mjs';
import { synthesizeReview, renderReview, normalizeFinding, validateFlowLedger, workspaceLines } from './review-synthesis.mjs';
import { discoverCapabilities } from './capability-catalog.mjs';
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
    return existing;
  }
  if (JSON.stringify(scope) !== JSON.stringify(packetScopeNow(workspace, plan, packet, copilotHome, recordHome)) || !preparationIsCurrent(workspace, prepared.preparation, { plan, home: recordHome, copilotHome })) throw usage('Review scope changed during preparation');
  if (Buffer.byteLength(JSON.stringify(packet)) > 1024 * 1024) throw usage('Review packet exceeds storage limit; narrow the explicit review files');
  if (!dryRun) publishReviewRecord(recordRoot, rel, packet, { home: recordHome });
  return packet;
}

// The ledger is waived only when every changed file is prose or media; any other file may carry behavior.
const PROSE_OR_MEDIA = /\.(?:md|markdown|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i;
const touchesSource = files => (Array.isArray(files) ? files : []).some(file => !PROSE_OR_MEDIA.test(String(file)));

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
  if (input?.packet !== packetId || !Array.isArray(input.results)) throw usage('Results must reference the packet and contain a results array');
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

export async function reviewResultOf(argv) {
  const flags = parseFlags(argv);
  const positionals = positionalsOf(argv);
  const verb = positionals[0];
  if (!REVIEW_VERBS.includes(verb)) throw usage('review requires prepare, assemble or tour');
  const boundary = argv.indexOf('--');
  const unexpected = positionals[1] ?? (boundary === -1 ? undefined : argv[boundary + 1]);
  if (unexpected !== undefined) throw usage(`review: unexpected argument ${unexpected}; use --file for input paths`);
  if (verb !== 'prepare' && flags.files?.length > 1) throw usage(`review ${verb}: --file accepts one JSON document`);
  if (verb === 'tour' && !flags.files?.length) throw usage('review tour requires --file');
  const workspace = path.resolve(flags.workspace);
  const plan = flags.plan ? loadPlan(workspace, flags.plan, { home: flags.harnessHome }) : null;
  if (flags.plan && !plan) throw usage('Review plan is missing or invalid');
  const copilotHome = resolveCopilotHome(flags.copilotHome);
  if (verb === 'prepare') {
    const packet = prepareReview({ workspace, plan, home: flags.harnessHome, base: flags.base, copilotHome, kind: flags.domain || 'code', reviewers: flags.reviewers || [], files: flags.files, maxBytes: argv.some(a => a.startsWith('--max-bytes')) ? flags.maxBytes : 16384, dryRun: flags.dryRun });
    return { ...packet, packetPath: `reviews/packets/${packet.id}.json`, persisted: !flags.dryRun };
  }
  const text = flags.files?.length && flags.files[0] !== '-' ? readFileNoFollow(path.resolve(workspace, flags.files[0]), { maxBytes: 1024 * 1024 }) : readBoundedInput();
  if (!text || Buffer.byteLength(text) > 1024 * 1024) throw usage('Review input is absent, unreadable, or too large');
  let input;
  try { input = JSON.parse(text); } catch { throw usage('Review input must be JSON'); }
  if (verb === 'tour') return authorReviewTour({ workspace, plan, home: flags.harnessHome, packetId: flags.packet, input, copilotHome, dryRun: flags.dryRun });
  // Loaded on demand: decision-agent already imports this module, and only assembly with verifications reads it.
  let verificationFor;
  if (input?.verifications !== undefined) {
    const { findingVerification } = await import('./decision-agent.mjs');
    verificationFor = requestId => findingVerification({ workspace, home: flags.harnessHome, requestId });
  }
  const result = assembleReview({ workspace, plan, home: flags.harnessHome, packetId: flags.packet, input, copilotHome, dryRun: flags.dryRun, verificationFor });
  const recordPath = `reviews/records/${result.id}.json`;
  const rendered = renderReview({ ...result, recordPath });
  return { ...result, results: result.results.map(({ raw, ...entry }) => entry), recordPath, report: rendered.text, reportOmittedRows: rendered.omittedRows, persisted: !flags.dryRun };
}

export async function cmdReview(argv) {
  const result = await reviewResultOf(argv);
  console.log(redactedJson(result));
  return result.status === 'blocked' ? 1 : 0;
}
