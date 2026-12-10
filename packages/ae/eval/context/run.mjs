#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { contextAgentArgs, resolveStudyOutput, runStudy } from './study.mjs';

const args = process.argv.slice(2);
const options = {};
const allowed = ['out', 'provider', 'model', 'split', 'repeats', 'policies', 'retention-policy'];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--live') { options.live = true; continue; }
  if (args[i] === '--allow-auto') { options.allowAuto = true; continue; }
  const name = args[i].slice(2);
  if (!args[i].startsWith('--') || !allowed.includes(name) || options[name] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`invalid argument: ${args[i]}`);
  options[name] = args[++i];
}
if (!options.out) throw new Error('--out <new-external-directory> is required');
const checkout = path.resolve(import.meta.dirname, '../../../..');
const out = resolveStudyOutput({ checkout, output: options.out });
if (options.live) throw new Error('live agent-provider runs were removed in v1.0.0');
const split = options.split || 'all';
if (!['all', 'development', 'held-out'].includes(split)) throw new Error('split must be all, development or held-out');
const catalog = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'cases.json'), 'utf8'));
const cases = catalog.cases.filter(task => split === 'all' || task.split === split);
if (options.live && cases.some(task => !task.publicChecks?.length)) throw new Error('live cases require public task verifiers');
const bin = path.resolve(import.meta.dirname, '../../bin/ae.mjs');

function execute(fixture) {
  const { workspace, copilotHome, harnessHome, protocol } = fixture;
  const env = fixture.env;
  const common = ['--workspace', workspace, '--copilot-home', copilotHome, '--harness-home', harnessHome, '--no-events', '--json'];
  const setup = spawnSync(process.execPath, [bin, 'config', 'set', 'agent.enabled', 'true', '--scope', 'user', ...common], { env, encoding: 'utf8', timeout: 15_000 });
  if (setup.error || setup.status !== 0) throw new Error(`fixture configuration failed: ${setup.error?.code || setup.stderr?.slice(0, 1000)}`);
  const result = spawnSync(process.execPath, [bin, 'agent', ...contextAgentArgs({ ...fixture, provider: options.provider })], { cwd: workspace, env, encoding: 'utf8', timeout: (protocol.maxSeconds + 30) * 1000, maxBuffer: 20 * 1024 * 1024 });
  if (result.error) throw new Error(`agent process failed: ${result.error.code}`);
  let parsed;
  try { parsed = JSON.parse(result.stdout); }
  catch { throw new Error(`agent returned no result (exit ${result.status}): ${result.stderr?.slice(0, 1000)}`); }
  return parsed;
}

const result = await runStudy({ root: out, cases, dryRun: !options.live, execute, model: options.model || null,
  host: options.live ? `cli:${options.provider}` : 'dry-run',
  ...(options.repeats ? { repeats: Number(options.repeats) } : {}),
  ...(options.policies ? { policies: options.policies.split(',') } : {}),
  ...(options['retention-policy'] ? { retentionPolicy: options['retention-policy'] } : {}),
});
console.log(JSON.stringify({ output: out, ...result.summary }, null, 2));
