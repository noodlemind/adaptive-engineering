import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { approveProject } from '../lib/trust.mjs';
import { packageRoot, tempDir } from './helpers/index.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(tempDir('ae-copilot-terminal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product');
  const home = path.join(root, 'state');
  const copilotHome = path.join(root, 'copilot');
  const policy = path.join(workspace, '.github', 'harness');
  const env = { ...process.env, AE_HOME: home, HARNESS_HOME: home, COPILOT_HOME: copilotHome };
  let timestamp = Date.now();
  fs.mkdirSync(policy, { recursive: true });
  fs.writeFileSync(path.join(policy, 'policy.yaml'), 'version: 1\nenforcement: enforce\n');
  fs.writeFileSync(path.join(policy, 'checks.yaml'), 'version: 1\nchecks:\n  behavior:\n    command: ["node", "--version"]\n');
  fs.writeFileSync(path.join(workspace, 'example.txt'), 'before\n');
  assert.equal(approveProject({ workspace, home, copilotHome }).trusted, true);

  function run(relative, args, input) {
    const result = spawnSync(process.execPath, [path.join(packageRoot, relative), ...args], {
      cwd: workspace, env, input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  }

  function hook(name, event, fields = {}) {
    return run(`corpus/hooks/${name}.mjs`, [], {
      cwd: workspace, hook_event_name: event, session_id: 'terminal-delivery', timestamp: new Date(++timestamp).toISOString(), ...fields,
    });
  }

  function pre(command, callId) {
    return hook('require-plan-gate', 'PreToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: callId });
  }

  hook('observe-user-intent', 'UserPromptSubmit', { prompt: 'Update the product example.' });
  assert.equal(pre('ae orient --read --context-version 2 --deliver --query example --json', 'orient').continue, true);
  const stop = () => hook('require-verification', 'Stop');
  assert.match(stop().reason, /persist the plan/i);

  return {
    stop,
    create(separator) {
      const decision = { version: 1, format: 'full', status: 'open', goal: 'Update the product example', acceptance: ['Update the example'], scope: ['example.txt'], check: 'behavior' };
      const command = `printf '%s' '${JSON.stringify(decision)}' ${separator} ae plan-new --file - --json --no-events`;
      assert.equal(pre(command, 'create-plan').continue, true);
      const result = run('bin/ae.mjs', ['plan-new', '--file', '-', '--json', '--no-events'], decision);
      assert.equal(result.created, true);
      hook('record-successful-edit', 'PostToolUse', {
        tool_name: 'Bash', tool_input: { command }, tool_use_id: 'create-plan', tool_result: { result_type: 'success', text_result_for_llm: JSON.stringify(result) },
      });
    },
  };
}

test('literal JSON piped to the canonical plan writer advances Deliver to start', t => {
  const trial = fixture(t);
  trial.create('|');
  const stop = trial.stop();
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /start decision/i);
});

test('sequential commands cannot stand in for a literal plan-decision pipe', t => {
  const trial = fixture(t);
  trial.create(';');
  assert.equal(trial.stop().decision, undefined);
});
