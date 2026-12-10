---------------------------- MODULE ae_lifecycle ----------------------------
(* Bounded TLA+ model of Adaptive Engineering's three core workflow invariants:
 *   AE-I1: Accepted intent precedes product mutation (gates/intent-sources)
 *   AE-I2: Current verification precedes verified delivery learning
 *   AE-I3: Non-Deliver modes preserve product mutation authority
 *
 * Covered implementation authority:
 *   - packages/ae/lib/gate.mjs
 *   - packages/ae/lib/intent-sources.mjs
 *   - packages/ae/lib/evidence.mjs
 *   - packages/ae/lib/completion.mjs
 *   - packages/ae/corpus/hooks/require-plan-gate.mjs
 *   - packages/ae/corpus/hooks/require-verification.mjs
 *)

EXTENDS Sequences

VARIABLES
  mode,
  planState,
  intentHashMatches,
  productMutated,
  evidenceFresh,
  verifiedLearningRecorded

vars == <<mode, planState, intentHashMatches, productMutated, evidenceFresh, verifiedLearningRecorded>>

Modes == {"Answer", "Investigate", "Review", "Deliver"}
PlanStates == {"none", "draft", "locked", "verified", "completed"}

Init ==
  /\ mode \in Modes
  /\ planState = "none"
  /\ intentHashMatches = TRUE
  /\ productMutated = FALSE
  /\ evidenceFresh = FALSE
  /\ verifiedLearningRecorded = FALSE

EnterDeliver ==
  /\ mode # "Deliver"
  /\ mode' = "Deliver"
  /\ UNCHANGED <<planState, intentHashMatches, productMutated, evidenceFresh, verifiedLearningRecorded>>

StartDraftPlan ==
  /\ mode = "Deliver"
  /\ planState = "none"
  /\ planState' = "draft"
  /\ UNCHANGED <<mode, intentHashMatches, productMutated, evidenceFresh, verifiedLearningRecorded>>

LockPlan ==
  /\ mode = "Deliver"
  /\ planState = "draft"
  /\ intentHashMatches = TRUE
  /\ planState' = "locked"
  /\ UNCHANGED <<mode, intentHashMatches, productMutated, evidenceFresh, verifiedLearningRecorded>>

DriftIntent ==
  /\ intentHashMatches = TRUE
  /\ intentHashMatches' = FALSE
  /\ evidenceFresh' = FALSE
  /\ verifiedLearningRecorded' = FALSE
  /\ UNCHANGED <<mode, planState, productMutated>>

AmendIntent ==
  /\ mode = "Deliver"
  /\ intentHashMatches = FALSE
  /\ intentHashMatches' = TRUE
  /\ evidenceFresh' = FALSE
  /\ UNCHANGED <<mode, planState, productMutated, verifiedLearningRecorded>>

MutateProduct ==
  /\ mode = "Deliver"
  /\ planState \in {"locked", "verified"}
  /\ intentHashMatches = TRUE
  /\ productMutated' = TRUE
  /\ evidenceFresh' = FALSE
  /\ verifiedLearningRecorded' = FALSE
  /\ planState' = "locked"
  /\ UNCHANGED <<mode, intentHashMatches>>

RunVerify ==
  /\ mode = "Deliver"
  /\ planState \in {"locked", "verified"}
  /\ intentHashMatches = TRUE
  /\ evidenceFresh' = TRUE
  /\ planState' = "verified"
  /\ UNCHANGED <<mode, intentHashMatches, productMutated, verifiedLearningRecorded>>

RecordVerifiedLearning ==
  /\ mode = "Deliver"
  /\ planState = "verified"
  /\ evidenceFresh = TRUE
  /\ intentHashMatches = TRUE
  /\ verifiedLearningRecorded' = TRUE
  /\ UNCHANGED <<mode, planState, intentHashMatches, productMutated, evidenceFresh>>

CompletePlan ==
  /\ mode = "Deliver"
  /\ planState = "verified"
  /\ evidenceFresh = TRUE
  /\ intentHashMatches = TRUE
  /\ verifiedLearningRecorded = TRUE
  /\ planState' = "completed"
  /\ UNCHANGED <<mode, intentHashMatches, productMutated, evidenceFresh, verifiedLearningRecorded>>

ReadOnlyAction ==
  /\ mode # "Deliver"
  /\ UNCHANGED vars

Done ==
  /\ planState = "completed"
  /\ UNCHANGED vars

Next ==
  \/ EnterDeliver
  \/ StartDraftPlan
  \/ LockPlan
  \/ DriftIntent
  \/ AmendIntent
  \/ MutateProduct
  \/ RunVerify
  \/ RecordVerifiedLearning
  \/ CompletePlan
  \/ ReadOnlyAction
  \/ Done

TypeOK ==
  /\ mode \in Modes
  /\ planState \in PlanStates
  /\ intentHashMatches \in BOOLEAN
  /\ productMutated \in BOOLEAN
  /\ evidenceFresh \in BOOLEAN
  /\ verifiedLearningRecorded \in BOOLEAN

(* AE-I1: Any product mutation implies Deliver mode and a locked+ plan with matching intent hash,
 * or an explicit post-mutation intent drift before further edits. *)
AE_I1_IntentBeforeMutation ==
  productMutated => (mode = "Deliver" /\ planState \in {"locked", "verified", "completed"})

(* AE-I2: Verified delivery learning implies the plan is currently verified/completed with fresh evidence and matching intent. *)
AE_I2_CurrentProofBeforeLearning ==
  verifiedLearningRecorded => (planState \in {"verified", "completed"} /\ evidenceFresh = TRUE /\ intentHashMatches = TRUE)

(* AE-I3: Non-Deliver modes never mutate product files. *)
AE_I3_ReadOnlyNoMutation ==
  (mode # "Deliver") => ~productMutated

=============================================================================
