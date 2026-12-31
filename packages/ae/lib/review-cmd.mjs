import fs from 'node:fs';
import { runCompound } from './compound.mjs';
import { planRecordRoot, planHome } from './plan-authority.mjs';
import { pendingPlanTasks } from './plan-decisions.mjs';
import path from 'node:path';
import { parseFlags } from './flags.mjs';
import { positionalsOf } from './positionals.mjs';
import { loadPlan } from './plan-parse.mjs';
import { readEvidence } from './evidence.mjs';
import { validatePlanScope } from './plan-scope.mjs';
import { readFileNoFollow, readBoundedInput } from './fs-safe.mjs';
import { readSession, writeSession } from './session.mjs';
import { checkoutRuntimeDir } from './project-layout.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { redactedJson } from './redact.mjs';
import { compareText, FLOW_REVIEWER } from './review-preparation.mjs';
import { renderReview, FLOW_CLASSES, TEST_FILE } from './review-synthesis.mjs';
import {
  relatedImpactFiles, discoverRelatedTestFiles, buildRecommendedTestCmd, selectRelatedTestArgs,
  scopedTestPaths,
} from './related-tests.mjs';
import { loadNamedChecks } from './checks.mjs';
import { relatedTestRequirements } from './check-readiness.mjs';
import { isProjectTrusted } from './trust.mjs';
import { discoveryPolicy } from './capability-catalog.mjs';
import { decisionChallenge, evidenceGuidance } from './decision-challenge.mjs';
import { findingVerification } from './decision-agent.mjs';
import { runVerify } from './verify.mjs';
import {
  REVIEW_ID as ID, reviewKey, reviewUsage as usage, readReviewRecord, prepareReview, PROSE_OR_MEDIA,
  touchesSource, assembleReview, authorReviewTour,
} from './review.mjs';

export const REVIEW_VERBS = Object.freeze(['prepare', 'assemble', 'tour']);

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
  let verificationFor;
  if (normalizedInput?.verifications !== undefined) {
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
