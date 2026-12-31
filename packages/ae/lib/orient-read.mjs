import { collectOrientationFacts } from './orientation-facts.mjs';
import { buildContextRecord } from './context-record.mjs';
import { writeSession } from './session.mjs';
import { deriveGitContext } from './git-context.mjs';
import { inertLine } from './knowledge/store.mjs';
import { recordExposure } from './learning-feedback.mjs';
import { planRecordRoot } from './plan-authority.mjs';
import { redactSecrets } from './secret-scan.mjs';

function compactLearning(learning) {
  const { id, authority, layer, status, applicability } = learning;
  const sourceState = applicability?.state || 'unknown';
  const sources = (applicability?.bindings || []).slice(0, 3).map(binding => inertLine(redactSecrets(binding.path)).slice(0, 200));
  const taught = authority === 'instruction' || authority === 'correction';
  const result = { id, status, authority, layer, sourceState, sources, advisory: !taught || sourceState === 'needs-review' };
  if (sourceState === 'needs-review' || (!taught && sourceState !== 'current')) return result;
  const text = value => value ? inertLine(redactSecrets(String(value))).slice(0, 240) : undefined;
  return {
    ...result,
    ...(authority === 'correction' && learning.shows && learning.shows.length <= 240 ? { shows: text(learning.shows) } : {}),
    title: text(learning.claimLine || learning.title || learning.claim),
    trigger: text(learning.trigger), applies: text(learning.applies), does_not_apply: text(learning.does_not_apply),
  };
}

export function compactLearnings(rows) {
  return rows.slice(0, 3).map(compactLearning);
}

function recordReadLearnings(workspace, flags, slice, output) {
  // The agent renderer can replace the entire list with a count or truncate it.
  if (output === 'agent') return;
  const planPath = slice?.activePlan?.path;
  const rows = slice?.learnings;
  if (!planPath || !rows?.length) return;
  let delivered = rows;
  if (flags.compact && output !== 'json') {
    const shown = compactLearnings(rows);
    delivered = rows.filter((row, i) => shown[i]?.title && shown[i].shows === row.shows);
  }
  if (!delivered.length) return;
  const home = flags.harnessHome || flags.home;
  const branchKey = delivered.some(row => row.layer === 'branch') ? deriveGitContext({ workspace, home })?.branchKey : null;
  recordExposure({ recordRoot: planRecordRoot(workspace), workspace, home, planPath, delivered, branchKey });
}

export function readOrientSlice({ workspace, copilotHome, flags = {}, query = '', files, graphPreparation, output } = {}) {
  const facts = collectOrientationFacts({ workspace, copilotHome, flags, query, files, graphPreparation });
  const q = facts.query;
  const record = flags.contextVersion === 2 ? buildContextRecord({ workspace, flags, query: q, facts }) : null;
  if (String(q).trim() && !flags.dryRun) {
    try {
      writeSession(workspace, {
        ...facts.session, lastQuery: q, lastOrientReadAt: new Date().toISOString(), files: facts.namedFiles, lastContextFiles: facts.namedFiles,
        ...(facts.active ? { activePlan: facts.active.path } : {}),
        contextSnapshot: record ? { version: 2, state: record.coverage.sourceState, sourceState: record.sourceState, plan: record.task.plan, contractDigest: record.task.contractDigest, policyDigest: record.policyDigest, evidence: record.evidence, evidenceOmitted: record.coverage.evidenceOmitted } : null,
      }, false, { home: flags.harnessHome || flags.home });
      recordReadLearnings(workspace, flags, record ? record.slice : facts.slice, output);
    } catch {
      process.stderr.write('repeat check was not armed\n');
    }
  }
  return record || facts.slice;
}
