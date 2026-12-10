import { inspectCheckReadiness } from './check-readiness.mjs';
import { armHostDelivery, correlateHostDeliveryCall, hostDeliveryReceipt } from './host-intent.mjs';
import { loadPlan } from './plan-parse.mjs';
import { planRevision } from './plan-decisions.mjs';
import { trustStatus } from './trust.mjs';

export function observeDeliveryAction({ operation, phase, workspace, sessionId, session, home, value, toolCallId, callSignature, eventTimestamp, explicitPlan }) {
  const binding = { workspace, home, sessionId, lastEditAt: session?.lastEditAt, eventTimestamp };
  if (phase === 'pre' && operation === 'orient' && !armHostDelivery(binding)) return;
  if (operation === 'orient' && !explicitPlan) return;
  const call = correlateHostDeliveryCall({ ...binding, operation, phase, toolCallId, callSignature });
  if (!call || phase !== 'post') return;
  let selected;
  if (operation === 'orient') selected = value?.workflow?.plan;
  if (operation === 'plan-new' && value?.created === true) selected = value;
  if (operation === 'plan-update' && value?.status === 'ok' && value.action === 'start' && !value.dryRun && !value.replayed) selected = value.workflow?.plan;
  if (!selected?.path || !selected.revision) return;
  const delivery = hostDeliveryReceipt({ ...binding, observationId: call.observationId });
  if (!delivery) return;
  const plan = loadPlan(workspace, selected.path, { home });
  if (!plan || planRevision(plan.text) !== selected.revision) return;
  if (operation === 'orient' && loadPlan(workspace, explicitPlan, { home })?.path !== plan.path) return;
  delivery.bindPlan(plan.path, call.timestamp);
}

export function preEditDeliveryContinuation({ workspace, sessionId, session, home, copilotHome }) {
  const delivery = hostDeliveryReceipt({ workspace, home, sessionId, lastEditAt: session.lastEditAt });
  if (!delivery) return null;
  const result = (stage, reason) => ({ reason: delivery.claim(stage) ? reason : null });
  const plan = delivery.planPath && loadPlan(workspace, delivery.planPath, { home });
  if (['needs-info', 'blocked-capability', 'done'].includes(plan?.status)) return { reason: null };
  const binding = { workspace, home, copilotHome };
  if (!inspectCheckReadiness(binding).ready) {
    return result('checks', 'Continue this Deliver request. Inspect checkReadiness, prepare the named behavioral checks needed by the task, and proceed with the AE plan or report a specific blocker.');
  }
  const trust = trustStatus({ ...binding, readOnly: true });
  if (trust.recovery?.owner === 'person') return { reason: null };
  if (!plan) {
    return result('plan', 'Continue this Deliver request. Read the current AE workflow and persist the plan via its create action if no matching plan exists. Then start delivery when its prerequisites are ready.');
  }
  if (!plan.plan_lock || !['in-progress', 'review'].includes(plan.status)
    || session.gateStatus !== 'pass' || session.gatedPlan !== plan.path) {
    return result('start', 'Continue this Deliver request from its persisted AE plan. Resolve the start prerequisites and use the workflow start decision or refresh the implement gate for the accepted plan.');
  }
  return result('work', 'Continue this Deliver request from the next unfinished AE plan task. Record progress in AE and proceed through review, verification, and completion or report a specific blocker.');
}
