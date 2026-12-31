import { activatePersonalResource } from './hosts/personal-resource.mjs';
import { inspectNativeProbe } from './decision-agent.mjs';
import { nativeReviewPacketBinding } from './review.mjs';
import { recordNativeEvent, verifyInvocation } from './native-observation.mjs';

export { verifyRetainedReviewUse } from './native-observation.mjs';
export { validateReviewObservation } from './review.mjs';

function withProbe(options) {
  return { ...options, inspectProbe: options.inspectProbe || inspectNativeProbe };
}

export function verifyNativeInvocationObservation(options) {
  return verifyInvocation(withProbe(options));
}

export function observeNativeSpecialist(options) {
  return recordNativeEvent({ ...withProbe(options), activate: options.activate || activatePersonalResource }, nativeReviewPacketBinding);
}
