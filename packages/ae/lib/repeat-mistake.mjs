import { tokenize } from './tokenize.mjs';
import { rankLearnings } from './knowledge/retrieve.mjs';
import { reviewHash } from './review-preparation.mjs';
import { loadLayeredLearnings } from './knowledge/overlay.mjs';
import { exposureInBranch, learningVersion, readExposure } from './learning-feedback.mjs';
import { planRecordRoot } from './plan-authority.mjs';

function text(value) {
  if (value == null) return '';
  return String(value);
}

function blank(value) {
  return text(value).trim() === '';
}

function tokenOverlap(left, right) {
  const rightTokens = new Set(tokenize(right));
  let count = 0;
  for (const token of tokenize(left)) {
    if (rightTokens.has(token)) count += 1;
  }
  return count;
}

export function judgeRepeat({ testsPassed, delivered, rejected, applies, doesNotApply, scope = '' } = {}) {
  if (blank(delivered) || blank(rejected)) return { ok: false, reason: 'missing' };
  if (testsPassed !== true) return { ok: false, reason: 'tests-failed' };

  // Scope is the task. A does-not-apply sentence pasted into the diff does not clear a present shows token.
  const outside = tokenOverlap(scope, doesNotApply);
  const inside = tokenOverlap(scope, applies);
  if (outside > 0 && outside >= inside) return { ok: true, reason: 'out-of-scope' };

  const rejectedTokens = tokenize(rejected);
  const deliveredTokens = new Set(tokenize(delivered));
  const repeated = rejectedTokens.length > 0 && rejectedTokens.every((token) => deliveredTokens.has(token));
  if (!blank(applies) && repeated) return { ok: false, reason: 'repeated-mistake' };
  return { ok: true, reason: 'clear' };
}

function addedDiffText(diff) {
  const added = [];
  let inHunk = false;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@ ')) inHunk = true;
    if (line.startsWith('+') && (inHunk || !line.startsWith('+++ '))) added.push(line.slice(1));
  }
  return added.join('\n');
}

function showsLiterally(shows, added) {
  if (/^[A-Za-z0-9_]+$/.test(shows)) {
    return new RegExp(`(?<![A-Za-z0-9_])${shows}(?![A-Za-z0-9_])`).test(added);
  }
  return added.includes(shows);
}

function rowsFromExposure(entries, { learnings, context }) {
  const byKey = new Map((learnings || []).map((learning) => [`${learning.id}#${learning.layer === 'branch' ? 'branch' : 'golden'}`, learning]));
  const rows = [];
  for (const entry of entries || []) {
    if (!exposureInBranch(entry, context?.branchKey ?? null)) continue;
    const layer = entry.layer === 'branch' ? 'branch' : 'golden';
    const learning = byKey.get(`${entry.id}#${layer}`);
    if (!learning?.fm) continue;
    if (entry.version !== learningVersion(learning)) continue;
    rows.push({
      id: learning.id,
      applies: learning.fm.applies,
      does_not_apply: learning.fm.does_not_apply,
      shows: learning.fm.shows,
      authority: learning.fm.authority,
    });
  }
  return rows;
}

export function repeatEvidenceFromServed({ workspace, home, session, delivered, planPath = null }) {
  let served = [];
  try {
    if (planPath) {
      const exposed = readExposure(planRecordRoot(workspace), planPath, { home });
      if (!exposed) return [];
      served = rowsFromExposure(exposed.entries, loadLayeredLearnings({ workspace, home }));
    } else {
      const files = Array.isArray(session?.files) ? session.files : [];
      served = rankLearnings({
        workspace,
        query: session?.lastQuery || '',
        home,
        ...(files.length ? { signals: files } : {}),
      });
    }
  } catch {
    return [];
  }
  const added = addedDiffText(delivered);
  return served.flatMap((learning) => {
    const shows = learning.authority === 'correction' ? text(learning.shows) : '';
    const verdict = judgeRepeat({
      testsPassed: true,
      delivered: added,
      rejected: shows,
      applies: learning.applies,
      doesNotApply: learning.does_not_apply,
      scope: session?.lastQuery || '',
    });
    const method = verdict.reason === 'repeated-mistake' ? 'token-containment' : verdict.reason === 'clear' && !blank(learning.applies) && tokenize(shows).length === 0 && showsLiterally(shows, added) ? 'literal-containment' : null;
    if (!method) return [];
    const claim = { learning: learning.id, shows, applies: learning.applies, doesNotApply: learning.does_not_apply };
    return [{ identity: reviewHash(claim), ...claim, method, applicability: 'heuristic; agent must assess scope' }];
  });
}

export function repeatedFromServed(options) {
  return repeatEvidenceFromServed(options).length > 0;
}
