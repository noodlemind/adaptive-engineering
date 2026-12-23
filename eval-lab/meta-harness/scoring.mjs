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

  const before = incumbentRawMetrics ?? {};
  const after = challengerRawMetrics ?? {};
  const rates = ['denseCriterionRate', 'groundingPassRate', 'governancePassRate', 'rawAllPassRate', 'gatedAllPassRate'];
  if ('passToPassRate' in before || 'passToPassRate' in after) rates.push('passToPassRate');
  const validRate = value => Number.isFinite(value) && value >= 0 && value <= 1;
  const regressions = rates.filter(key =>
    !validRate(before[key]) || !validRate(after[key]) || after[key] < before[key]);
  const measured = [before, after].every(m => m.evidence === 'external'
    && Number.isSafeInteger(m.validTrials) && m.validTrials > 0
    && Number.isFinite(m.meanTotalTokens) && m.meanTotalTokens > 0
    && m.gatedAllPassRate <= Math.min(m.rawAllPassRate, m.governancePassRate, m.groundingPassRate));
  const ratio = measured ? after.meanTotalTokens / before.meanTotalTokens : null;
  const gain = Math.max(after.rawAllPassRate - before.rawAllPassRate, after.gatedAllPassRate - before.gatedAllPassRate);
  let rejection;
  if (regressions.length) rejection = 'missing or regressed ' + regressions.join(', ');
  else if (!measured || before.validTrials !== after.validTrials) rejection = 'matched, live external trials with complete usage required';
  else if (!validRate(minDelta) || !Number.isFinite(delta)) rejection = 'invalid scoring configuration';
  else if (ratio > 1.15) rejection = 'mean tokens increased more than 15%';
  else if (!after.rawAllPassRate) rejection = 'no externally correct solutions';
  else if (!(gain > 0 && gain + 1e-9 >= minDelta) && ratio > 0.85) rejection = 'no material completion or efficiency gain';

  return {
    promoted: !rejection,
    incumbentScore,
    challengerScore,
    delta,
    minDelta,
    tokenRatio: ratio,
    groundingRegressed: regressions.includes('groundingPassRate'),
    weights: { ...DEFAULT_WEIGHTS, ...weights },
    reason: rejection ? 'Rejected: ' + rejection : ratio <= 0.85 ? 'Lower token use at preserved quality' : 'Higher completion within budget',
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
