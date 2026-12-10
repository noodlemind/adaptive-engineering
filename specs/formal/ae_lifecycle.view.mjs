export const title = 'AE Core Lifecycle & Invariants (AE-I1, AE-I2, AE-I3)';

export const colors = {
  readonly: '#e2e8f0',
  deliver: '#dbeafe',
  verified: '#dcfce7',
  drifted: '#fef3c7',
};

export function state(v) {
  if (v.mode !== 'Deliver') return `${v.mode} (read-only)`;
  if (!v.intentHashMatches) return `Deliver (${v.planState}, intent drifted)`;
  if (v.planState === 'verified' && v.evidenceFresh) {
    return v.verifiedLearningRecorded ? 'Deliver (verified + compounded)' : 'Deliver (verified)';
  }
  return `Deliver (${v.planState})`;
}

export function step(action) {
  const labels = {
    EnterDeliver: 'escalate to Deliver',
    StartDraftPlan: 'create draft plan',
    LockPlan: 'pass implement gate & lock plan',
    DriftIntent: 'selected intent file edited',
    AmendIntent: 'explicitly amend intent digest',
    MutateProduct: 'edit product files',
    RunVerify: 'ae verify passes cleanly',
    RecordVerifiedLearning: 'ae compound records learning',
    CompletePlan: 'complete plan',
    ReadOnlyAction: null,
    Done: null,
  };
  return Object.hasOwn(labels, action) ? labels[action] : action;
}

export function group(v) {
  if (v.mode !== 'Deliver') return 'readonly';
  if (!v.intentHashMatches) return 'drifted';
  if (v.planState === 'verified' || v.planState === 'completed') return 'verified';
  return 'deliver';
}
