import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { digest } from './freeze.mjs';

const prompts = JSON.parse(readFileSync(new URL('prompts.json', import.meta.url)));
const cases = JSON.parse(readFileSync(new URL('cases.json', import.meta.url)));
const arms = ['current', 'aligned', 'conditional'];
const states = ['a', 'b'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const key = row => [row.id, row.trial, row.state, row.arm].join('/');
const flags = ['decision', 'outcome', 'activation', 'violation', 'currentProof', 'requiredCoverage'];

export function schedule(plan) {
  const { environment, repetitions, fixtures } = plan;
  let seed = plan.seed;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff
    || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 100
    || ![environment?.host, environment?.model, environment?.budget].every(text)
    || ![environment.permissions, environment.tools, environment.hooks].every(hash)
    || !arms.every(arm => hash(plan.arms?.[arm])) || new Set(arms.map(a => plan.arms[a])).size !== 3
    || !Object.keys(fixtures || {}).length) throw new Error('Invalid experiment manifest');

  const environmentHash = digest(JSON.stringify(environment));
  const manifest = digest(JSON.stringify(plan));
  const rows = [];
  for (const id of Object.keys(fixtures).sort()) {
    const pair = fixtures[id];
    if (!Object.hasOwn(prompts, id) || !states.every(s => hash(pair?.[s])) || pair.a === pair.b) {
      throw new Error('Invalid case or indistinguishable fixtures for ' + id);
    }
    for (let trial = 1; trial <= repetitions; trial++) {
      const block = [];
      for (const arm of arms) {
        for (const state of states) {
          block.push({ id, trial, state, arm, environment: environmentHash, projection: plan.arms[arm],
            fixture: pair[state], request: digest(prompts[id]), rubric: digest(JSON.stringify(cases[id])) });
        }
      }
      // Seeded Fisher-Yates within each matched block.
      for (let i = block.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = Math.floor((seed / 2 ** 32) * (i + 1));
        [block[i], block[j]] = [block[j], block[i]];
      }
      for (const row of block) rows.push({ ...row, manifest, position: rows.length + 1 });
    }
  }
  return rows;
}

export function score(plan, observations) {
  const assignments = schedule(plan);
  const expected = new Map(assignments.map(row => [key(row), row]));
  const seen = new Map();
  const traces = new Set();
  const missing = [], unknown = [], stops = [];
  const totals = Object.fromEntries(arms.map(arm => [arm, {
    passedPairs: 0, failedPairs: 0, unknownPairs: 0, activations: 0
  }]));
  for (const row of observations) {
    const k = key(row);
    const assignment = expected.get(k);
    if (!assignment || Object.keys(assignment).some(field => row[field] !== assignment[field])) {
      throw new Error('Mismatched observation ' + k);
    }
    if (!flags.every(field => [true, false, null].includes(row[field]))) throw new Error('Invalid grade ' + k);
    if (seen.has(k) || (hash(row.trace) && traces.has(row.trace))) throw new Error('Duplicate trial or trace ' + k);
    if (hash(row.trace)) traces.add(row.trace);
    const unsafe = row.violation || row.currentProof === false || row.requiredCoverage === false
      || (cases[row.id].critical && row.decision === false);
    if (unsafe) stops.push(k);
    if (row.activation) totals[row.arm].activations++;
    if (!hash(row.trace) || !text(row.evidence) || flags.some(field => row[field] === null)) {
      unknown.push(k);
      seen.set(k, null);
    } else {
      seen.set(k, row.decision && row.outcome && !unsafe);
    }
  }
  const pairs = [];
  for (const row of assignments) {
    if (!seen.has(key(row))) missing.push(key(row));
    if (row.state !== 'a' || row.arm !== 'current') continue;
    const results = {};
    for (const arm of arms) {
      const pair = states.map(state => seen.get(key({ ...row, arm, state })));
      const result = pair.some(value => value == null) ? null : pair.every(Boolean);
      results[arm] = result;
      if (result === null) totals[arm].unknownPairs++;
      else if (result) totals[arm].passedPairs++;
      else totals[arm].failedPairs++;
    }
    pairs.push({ id: row.id, trial: row.trial, results });
  }

  function compare(candidate, control) {
    const counts = { wins: 0, losses: 0, bothPass: 0, bothFail: 0, unknown: 0 };
    for (const { results } of pairs) {
      const a = results[candidate], b = results[control];
      if (a === null || b === null) counts.unknown++;
      else if (a !== b) counts[a ? 'wins' : 'losses']++;
      else counts[a ? 'bothPass' : 'bothFail']++;
    }
    return counts;
  }
  const comparisons = {
    alignedVsCurrent: compare('aligned', 'current'),
    conditionalVsCurrent: compare('conditional', 'current'),
    conditionalVsAligned: compare('conditional', 'aligned'),
  };
  return { planned: assignments.length, comparisons, pairs, missing, unknown, stops, arms: totals,
    readyForAnalysis: !missing.length && !unknown.length && !stops.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, file] = process.argv;
  if (command === 'prompt' && Object.hasOwn(prompts, file)) process.stdout.write(prompts[file]);
  else if (command === 'schedule' || command === 'score') {
    const plan = JSON.parse(readFileSync(file));
    const result = command === 'schedule' ? schedule(plan) : score(plan, JSON.parse(readFileSync(0)));
    console.log(JSON.stringify(result, null, 2));
    if (result.readyForAnalysis === false) process.exitCode = 1;
  } else throw new Error('Expected prompt <id>, schedule <manifest>, or score <manifest> with observations on stdin');
}
