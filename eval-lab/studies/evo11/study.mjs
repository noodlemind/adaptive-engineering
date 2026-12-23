import fs from 'node:fs';
import path from 'node:path';
import { buildSwePrompt } from '../../benchmarks/swebench/run.mjs';
import { qualifiedSubset } from '../../benchmarks/cohort.mjs';
import { candidates, digest, readJSON, wbRoot } from './tasks.mjs';

export function armOrder(arms, index) {
  const start = index % arms.length;
  // Balanced Latin square for the four study policies. Each arm occurs once
  // immediately before each other arm over a full cycle.
  if (arms.length === 4) return [0, 1, 3, 2].map(i => arms[(start + i) % 4]);
  const order = arms.slice(start).concat(arms.slice(0, start));
  return Math.floor(index / arms.length) % 2 ? order.reverse() : order;
}

export function trialPrompt(task) {
  const prompt = task.suite === 'swebench' ? buildSwePrompt(task.instance)
    : fs.readFileSync(path.join(wbRoot, task.id, 'instruction.md'), 'utf8');
  if (digest(prompt) !== task.promptSha256) throw new Error('Changed product prompt');
  return prompt;
}

export async function checkReceipt(calls, events, validate) {
  const successful = step => calls.findLast(c => !c.isError && c.exitCode === 0 && c.deliveryStep === step);
  const finish = successful('finish');
  if (!finish) return { terminal: false, validated: false };
  const result = call => {
    if (!call) return;
    const event = events.findLast(e => e.type === 'tool_execution_end' && e.toolCallId === call.id);
    try { return JSON.parse(event.result.content[0].text); } catch { return undefined; }
  };
  const plan = finish.args?.plan || result(successful('implement'))?.path;
  const record = result(finish)?.completed?.completion;
  if (typeof plan !== 'string' || !plan.startsWith('/ae-state/projects/') || !/^[a-f0-9]{64}$/.test(record)) {
    return { terminal: true, validated: false };
  }
  const current = await validate(plan);
  return { terminal: true, validated: current.pass === true && current.record === record, record };
}

export function gradeOutcome({ status, reason, usageComplete, tokens, maxTokens, changed, raw, terminal, validated, governance }) {
  const solved = ['ok', 'budget'].includes(status) && reason !== 'time' && usageComplete === true && tokens > 0 && tokens <= maxTokens
    && changed === true && raw === true;
  return { solved, joint: solved && terminal === true && validated === true && governance === true };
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
