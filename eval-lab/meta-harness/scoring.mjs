export const DEFAULT_WEIGHTS = Object.freeze({
  allPassBonus: 0.5,
  tokenPenaltyPerMillion: 0.005,
});

/**
 * Computes the blended Meta-Harness optimization score from raw metrics.
 * Always call this on raw stored metrics for BOTH incumbent and challenger
 * so manual weight changes never produce stale-λ comparison bugs.
 */
export function computeBlendedScore(rawMetrics, weights = DEFAULT_WEIGHTS) {
  const dense = Number(rawMetrics?.denseCriterionRate ?? 0);
  const allPass = Number(rawMetrics?.gatedAllPassRate ?? 0);
  const totalTokens = Number(rawMetrics?.meanTotalTokens ?? 0);
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const tokenPenalty = w.tokenPenaltyPerMillion * (totalTokens / 1_000_000);
  return Number((dense + w.allPassBonus * allPass - tokenPenalty).toFixed(6));
}

/**
 * Evaluates whether a challenger harness replaces the incumbent on the frontier.
 * Recomputes both scores from raw metrics under the current objective weights.
 */
export function evaluatePromotion({
  incumbentRawMetrics,
  challengerRawMetrics,
  weights = DEFAULT_WEIGHTS,
  minDelta = 0.01,
}) {
  const incumbentScore = computeBlendedScore(incumbentRawMetrics, weights);
  const challengerScore = computeBlendedScore(challengerRawMetrics, weights);
  const delta = Number((challengerScore - incumbentScore).toFixed(6));

  const groundingRegressed =
    Number(challengerRawMetrics?.groundingPassRate ?? 1) <
    Number(incumbentRawMetrics?.groundingPassRate ?? 1) - 1e-9;

  const promoted = !groundingRegressed && delta >= minDelta;
  let reason = promoted
    ? `Challenger cleared minDelta (${delta.toFixed(4)} >= ${minDelta})`
    : groundingRegressed
      ? `Rejected: groundingPassRate regressed (${challengerRawMetrics?.groundingPassRate} < ${incumbentRawMetrics?.groundingPassRate})`
      : `Rejected: delta ${delta.toFixed(4)} < minDelta ${minDelta}`;

  return {
    promoted,
    incumbentScore,
    challengerScore,
    delta,
    minDelta,
    groundingRegressed,
    weights: { ...DEFAULT_WEIGHTS, ...weights },
    reason,
  };
}
