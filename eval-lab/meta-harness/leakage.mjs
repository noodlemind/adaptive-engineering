/**
 * Audits candidate diffs and proposer transcripts for held-out split leakage
 * or task-specific hardcoding.
 */
export function auditLeakage({
  diffText = '',
  proposerTranscript = '',
  heldoutCaseIds = [],
  devCaseIds = [],
  heldoutSignatures = [],
} = {}) {
  const findings = [];
  const diff = String(diffText || '');
  const transcript = String(proposerTranscript || '');

  // Check if proposer accessed held-out source files or held-out directory paths.
  const heldoutAccessPatterns = [
    /heldout-cases\.mjs/i,
    /\/held-?out\//i,
    /heldout-\d{2}-/i,
  ];
  for (const pat of heldoutAccessPatterns) {
    if (pat.test(transcript)) {
      findings.push({
        severity: 'critical',
        kind: 'heldout-transcript-access',
        detail: `Proposer transcript referenced held-out pattern: ${pat}`,
      });
    }
    if (pat.test(diff)) {
      findings.push({
        severity: 'critical',
        kind: 'heldout-diff-reference',
        detail: `Candidate diff referenced held-out pattern: ${pat}`,
      });
    }
  }

  // Reject hardcoded benchmark task IDs in production AE candidate code.
  for (const id of [...heldoutCaseIds, ...devCaseIds]) {
    if (!id) continue;
    if (diff.includes(id)) {
      findings.push({
        severity: 'critical',
        kind: 'hardcoded-task-id',
        detail: `Candidate diff hardcoded task ID: ${id}`,
      });
    }
  }

  // Reject leaked held-out expected signatures/strings in candidate code.
  for (const sig of heldoutSignatures) {
    if (sig && sig.length >= 8 && diff.includes(sig)) {
      findings.push({
        severity: 'critical',
        kind: 'heldout-signature-leak',
        detail: `Candidate diff contains held-out signature: ${sig.slice(0, 40)}`,
      });
    }
  }

  return {
    passed: findings.length === 0,
    findings,
  };
}
