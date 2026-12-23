import { createHash } from 'node:crypto';

// Only task identity, prior exposure and the sampling stratum influence the order.
export function orderCandidates(tasks, excluded, seed) {
  const rank = name => createHash('sha256').update(JSON.stringify([seed, name])).digest('hex');
  const seen = new Set();
  const heldBack = new Set(excluded);
  const groups = new Map();
  for (const task of tasks) {
    if (!task.id || seen.has(task.id)) throw new Error('Missing or duplicate task ID');
    seen.add(task.id);
    if (heldBack.has(task.id)) continue;
    if (!groups.has(task.stratum)) groups.set(task.stratum, []);
    groups.get(task.stratum).push(task);
  }
  const strata = [...groups].sort(([a], [b]) => rank(a).localeCompare(rank(b)));
  const result = [];
  for (const [, group] of strata) {
    group.sort((a, b) => rank(a.id).localeCompare(rank(b.id)));
    group.forEach((task, i) => (result[i] ??= []).push(task));
  }
  return result.flat();
}

export function qualifiedSubset(ordered, oracle, count) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive task count');
  const selected = [];
  for (const task of ordered) {
    const status = oracle.get(task.id);
    if (!['setup-error', 'oracle-ok', 'oracle-fail'].includes(status)) throw new Error('Missing oracle status for ' + task.id);
    if (status === 'oracle-ok') selected.push(task);
    if (selected.length === count) return selected;
  }
  throw new Error('Insufficient qualified tasks');
}
