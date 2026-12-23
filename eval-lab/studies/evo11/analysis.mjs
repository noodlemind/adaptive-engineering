const sum = (rows, term) => rows.reduce((value, row) => value + term(row), 0);
const median = values => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
};
const ratio = (a, b) => Number.isFinite(a) && b > 0 ? a / b : null;

function lowerTail(k, n, probability) {
  let total = 0, choose = 1;
  for (let i = 0; i <= k; i++) {
    total += choose * probability ** i * (1 - probability) ** (n - i);
    choose *= (n - i) / (i + 1);
  }
  return Math.min(total, 1);
}

// Invert binomial tails. Use 97.5% for each of the two discordant estimates
// so that their simultaneous coverage is at least 95% by a union bound.
export function exactInterval(k, n) {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n || n < 1) throw new Error('Invalid binomial count');
  function upper(count) {
    if (count === n) return 1;
    let lo = 0, hi = 1;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (lowerTail(count, n, mid) > 0.0125) lo = mid;
      else hi = mid;
    }
    return hi;
  }
  return [1 - upper(n - k), upper(k)];
}

export function describe(rows) {
  if (!rows.length) throw new Error('Empty study arm');
  const count = test => rows.filter(test).length;
  const tokens = sum(rows, r => r.tokens.total);
  const solved = count(r => r.solved);
  const cacheRead = sum(rows, r => r.tokens.cacheRead);
  return {
    n: rows.length, solved, raw: count(r => r.raw), changed: count(r => r.changed),
    usageComplete: count(r => r.usageComplete), providerErrors: count(r => r.status === 'provider-error'),
    budgetStops: count(r => r.status === 'budget'), interrupted: count(r => r.status === 'interrupted'),
    tokens, cacheRead, nonRead: tokens - cacheRead, output: sum(rows, r => r.tokens.output),
    medianTokens: median(rows.map(r => r.tokens.total)), tokensPerSolve: ratio(tokens, solved),
    turns: sum(rows, r => r.turns), medianMs: median(rows.map(r => r.solverMs)),
    elapsedMs: sum(rows, r => r.solverMs), calls: sum(rows, r => r.calls ?? 0),
    failedCalls: sum(rows, r => r.failedCalls ?? 0),
    governance: count(r => r.governance), terminal: count(r => r.terminal),
    validated: count(r => r.validated), wrongReceipt: count(r => r.validated && !r.raw),
    validWorkflow: count(r => r.validated && r.governance),
    joint: count(r => r.solved && r.validated && r.governance),
    correctUnfinished: count(r => r.solved && !(r.validated && r.governance)),
    reviewObserved: count(r => r.beforeReview), reviewChanged: count(r => r.beforeReview?.changed),
    reviewRepairs: count(r => r.beforeReview?.changed && r.beforeReview.raw === false && r.raw),
    reviewLosses: count(r => r.beforeReview?.changed && r.beforeReview.raw === true && !r.raw),
  };
}

export function compare(a, b) {
  const key = r => r.suite + '/' + r.id;
  const right = new Map(b.map(row => [key(row), row]));
  if (right.size !== b.length || new Set(a.map(key)).size !== a.length) throw new Error('Duplicate request');
  if (!a.length || a.length !== b.length) throw new Error('Incomplete pairs');
  const table = { both: 0, onlyA: 0, onlyB: 0, neither: 0 };
  let regressions = 0, turnContribution = 0;
  for (const x of a) {
    const y = right.get(key(x));
    if (!y || x.promptSha256 !== y.promptSha256 || x.tree !== y.tree || x.dependencies !== y.dependencies) {
      throw new Error('Mismatched pair');
    }
    if (x.preservation?.length !== y.preservation?.length) throw new Error('Mismatched preservation tests');
    regressions += (y.preservation || []).filter((status, i) => status === 'pass' && x.preservation[i] !== 'pass').length;
    if (!x.turns || !y.turns || !x.usageComplete || !y.usageComplete) turnContribution = null;
    if (turnContribution !== null) {
      turnContribution += (x.turns - y.turns) * (x.tokens.total / x.turns + y.tokens.total / y.turns) / 2;
    }
    table[x.solved ? (y.solved ? 'both' : 'onlyA') : (y.solved ? 'onlyB' : 'neither')]++;
  }
  const { onlyA, onlyB } = table;
  const p = Math.min(1, 2 * lowerTail(Math.min(onlyA, onlyB), onlyA + onlyB, 0.5));
  const [al, ah] = exactInterval(onlyA, a.length), [bl, bh] = exactInterval(onlyB, b.length);
  const left = describe(a), control = describe(b);
  return {
    n: a.length, table, delta: (onlyA - onlyB) / a.length, p, interval: [al - bh, ah - bl], regressions,
    turnContribution, sizeContribution: turnContribution === null ? null : left.tokens - control.tokens - turnContribution,
    tokens: ratio(left.tokens, control.tokens), nonRead: ratio(left.nonRead, control.nonRead),
    time: ratio(left.medianMs, control.medianMs), perSolve: ratio(left.tokensPerSolve, control.tokensPerSolve),
  };
}

export function promotion(candidate, bare, gates) {
  const result = compare(candidate, bare);
  const ae = describe(candidate);
  const within = (value, ceiling) => value !== null && value <= ceiling;
  const checks = {
    complete: [...candidate, ...bare].every(r => r.usageComplete === true && ['ok', 'budget'].includes(r.status)),
    improvement: result.delta >= gates.minimumGain,
    interval: result.interval[0] > gates.minimumPairedLowerBoundExclusive,
    significance: result.p <= gates.maxExactTwoSidedP,
    preservation: result.regressions <= gates.maxNewRegressions,
    workflow: ae.validWorkflow / ae.n >= gates.minValidatedWorkflow,
    cost: within(result.tokens, gates.maxAggregateTokenRatio),
    latency: within(result.time, gates.maxMedianDurationRatio),
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

export function summarize(rows, protocol) {
  const { blocks } = protocol.inputs;
  const key = (suite, id, arm) => JSON.stringify([suite, id, arm]);
  const expected = new Set(blocks.flatMap(b => b.order.map(arm => key(b.suite, b.id, arm))));
  for (const row of rows) {
    if (!expected.delete(key(row.suite, row.id, row.arm))) throw new Error('Unexpected or duplicate scheduled attempt');
  }
  if (expected.size) throw new Error('Missing scheduled attempts');
  const select = (arm, suite) => rows.filter(row => row.arm === arm && (!suite || row.suite === suite));
  function group(suite) {
    const [bare, check, previous, candidate] = ['bare', 'check', 'previous', 'candidate'].map(arm => select(arm, suite));
    return {
      bare: describe(bare), check: describe(check), previous: describe(previous), candidate: describe(candidate),
      vsBare: compare(candidate, bare), vsCheck: compare(candidate, check), vsPrevious: compare(candidate, previous),
      checkVsBare: compare(check, bare), previousVsBare: compare(previous, bare),
    };
  }
  const repeat = select('repeat');
  const repeated = select('bare').filter(b => repeat.some(r => r.id === b.id && r.suite === b.suite));
  const suites = [...new Set(blocks.map(b => b.suite))];
  return {
    all: group(), suites: Object.fromEntries(suites.map(s => [s, group(s)])),
    calibration: compare(repeat, repeated), decision: promotion(select('candidate'), select('bare'), protocol.promotion),
  };
}
