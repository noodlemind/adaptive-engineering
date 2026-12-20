import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import YAML from 'yaml';
import { estimateTokens } from '../lib/token-meter.mjs';
import { normalizeToolPayload } from '../corpus/hooks/lib/tool-payload.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FOURTEEN = ['agent', 'ae/*', 'search/codebase', 'search', 'read', 'edit', 'search/changes', 'execute', 'read/terminalLastCommand', 'execute/getTerminalOutput', 'read/problems', 'search/usages', 'web/fetch', 'githubRepo'];

test('Engineer keeps the fourteen Local-style ids and the performance load within 900 tokens', () => {
  const engineer = fs.readFileSync(path.join(root, 'corpus/agents/engineer.agent.md'), 'utf8');
  const contract = fs.readFileSync(path.join(root, 'corpus/skills/engineer/references/contract.md'), 'utf8');
  const tools = YAML.parse(engineer.match(/^---\n([\s\S]*?)\n---/)[1]).tools;
  for (const id of FOURTEEN) assert.equal(tools.includes(id), true, id);
  assert.equal(tools.includes('vscode/runCommand'), false);
  assert.equal(tools.includes('vscode/installExtension'), false);
  assert.equal(tools.includes('vscode/extensions'), false);
  assert.equal(tools.includes('vscode/VSCodeAPI'), false);
  assert.deepEqual(tools, FOURTEEN);
  assert.match(engineer, /performance-engineering\.md/);
  assert.match(contract, /performance-engineering\.md/);
  assert.match(engineer, /host read tool/);
  assert.match(engineer, /skip references & `create-primitive` for Answer/);
  assert.match(engineer, /shared state and interleavings/);
  assert.match(engineer, /Own the final decision\./);
  assert.match(engineer, /smallest change that meets the spec/);
  assert.ok(estimateTokens(engineer) <= 900, `engineer is ${estimateTokens(engineer)} tokens`);
  assert.ok(Math.ceil(Buffer.byteLength(engineer) / 4) <= 900);
  assert.equal(normalizeToolPayload({ tool_name: 'vscode/runCommand', tool_input: { filePath: 'src/a.json' } }).mutation, true);
});
