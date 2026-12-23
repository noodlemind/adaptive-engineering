import fs from 'node:fs';
import path from 'node:path';
import { buildSwePrompt } from '../../benchmarks/swebench/run.mjs';
import { qualifiedSubset } from '../../benchmarks/cohort.mjs';
import { candidates, digest, readJSON, wbRoot } from './tasks.mjs';

export function armOrder(arms, index) {
  const start = index % arms.length;
  const order = arms.slice(start).concat(arms.slice(0, start));
  return Math.floor(index / arms.length) % 2 ? order.reverse() : order;
}

export function trialPrompt(task) {
  const prompt = task.suite === 'swebench' ? buildSwePrompt(task.instance)
    : fs.readFileSync(path.join(wbRoot, task.id, 'instruction.md'), 'utf8');
  if (digest(prompt) !== task.promptSha256) throw new Error('Changed product prompt');
  return prompt;
}

export function gradeOutcome({ status, usageComplete, tokens, maxTokens, changed, raw, terminal, governance }) {
  const solved = ['ok', 'budget'].includes(status) && usageComplete === true && tokens > 0 && tokens <= maxTokens
    && changed === true && raw === true;
  return { solved, joint: solved && terminal === true && governance === true };
}

export function selection(root, count) {
  const dir = path.join(root, 'qualification');
  const records = fs.readdirSync(dir).map(id => readJSON(path.join(dir, id, 'result.json')));
  const oracle = new Map(records.map(row => [row.id, row.status]));
  const { swebench, workbuddy } = candidates();
  const swe = qualifiedSubset(swebench, oracle, count);
  const wb = qualifiedSubset(workbuddy, oracle, count);
  return swe.flatMap((task, i) => [task, wb[i]]).map(task => {
    const qualified = records.find(row => row.id === task.id);
    if (!qualified.ok || qualified.promptSha256 !== task.promptSha256) throw new Error('Mismatched qualification');
    return { ...task, qualified };
  });
}
