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

  const regressions = ['groundingPassRate', 'governancePassRate', 'rawAllPassRate', 'gatedAllPassRate', 'passToPassRate']
    .filter(key => Number.isFinite(incumbentRawMetrics?.[key]) &&
      (!Number.isFinite(challengerRawMetrics?.[key]) || challengerRawMetrics[key] < incumbentRawMetrics[key] - 1e-9));
  const groundingRegressed = regressions.includes('groundingPassRate');
  const promoted = !regressions.length && delta >= minDelta;
  const reason = regressions.length
    ? `Rejected: missing or regressed ${regressions.join(', ')}`
    : promoted
      ? `Challenger cleared minDelta (${delta.toFixed(4)} >= ${minDelta})`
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

function objectiveVector(rawMetrics) {
  return [
    Number(rawMetrics?.gatedAllPassRate ?? 0),
    Number(rawMetrics?.denseCriterionRate ?? 0),
    -Number(rawMetrics?.meanTotalTokens ?? 0),
  ];
}

export function dominates(aRawMetrics, bRawMetrics) {
  const a = objectiveVector(aRawMetrics);
  const b = objectiveVector(bRawMetrics);
  const geAll = a.every((v, i) => v >= b[i] - 1e-12);
  const gtAny = a.some((v, i) => v > b[i] + 1e-12);
  return geAll && gtAny;
}

/**
 * Returns true if candidateRawMetrics is not strictly dominated by any entry in othersRawMetrics
 * over (gatedAllPassRate ↑, denseCriterionRate ↑, meanTotalTokens ↓).
 */
export function isParetoOptimal(candidateRawMetrics, othersRawMetrics = []) {
  return !othersRawMetrics.some(other => dominates(other, candidateRawMetrics));
}

/** Returns IDs of history items sitting on the non-dominated Pareto frontier. */
export function computeParetoFrontier(history = []) {
  return history
    .filter((item, idx) => {
      const others = history.filter((_, j) => j !== idx).map(x => x.rawMetrics || {});
      return isParetoOptimal(item.rawMetrics || {}, others);
    })
    .map(item => item.id);
}
