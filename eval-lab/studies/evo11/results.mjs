import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from './analysis.mjs';
import { auditRow, qualificationLedger } from './audit.mjs';
import { authenticate, inputs, verifyInputs } from './protocol.mjs';
import { selection } from './study.mjs';
import { digest, readJSON } from './tasks.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const [root, output] = process.argv.slice(2);
const bytes = fs.readFileSync(path.join(here, 'protocol.json'));
const protocol = JSON.parse(bytes);

function reconcile() {
  authenticate(fs.readFileSync(path.join(root, 'protocol.json')), digest(bytes));
  const tasks = selection(root, protocol.perSuite);
  const bundles = Object.fromEntries(['candidate', 'previous'].map(arm => [arm, fs.readFileSync(path.join(root, arm + '.tgz'))]));
  verifyInputs(protocol, inputs(tasks, bundles));
  const attempts = path.join(root, 'attempts');
  assert.deepEqual(fs.readdirSync(attempts).sort(), tasks.map(t => t.id).sort());
  return tasks.flatMap((task, index) => {
    const block = protocol.inputs.blocks[index];
    const parent = path.join(attempts, task.id);
    const binding = readJSON(path.join(parent, 'binding.json'));
    const started = fs.readdirSync(parent).filter(entry => fs.existsSync(path.join(parent, entry, 'host.json')));
    assert.deepEqual(started.sort(), block.order.toSorted(), 'Unexpected or missing host for ' + task.id);
    const observations = block.order.map(arm => auditRow({ dir: path.join(parent, arm), task, arm, protocol, binding }));
    const repeat = observations.find(r => r.arm === 'repeat');
    if (repeat) {
      const bare = observations.find(r => r.arm === 'bare');
      for (const key of ['system', 'tools', 'context']) assert.equal(repeat[key], bare[key], 'A/A binding ' + key);
    }
    return observations;
  });
}

function report(rows, ledger) {
  assert.deepEqual(qualificationLedger(ledger, protocol), ledger);
  for (const { id, promptSha256 } of protocol.inputs.blocks) {
    const matches = rows.filter(row => row.id === id);
    for (const row of matches) {
      assert.equal(row.promptSha256, promptSha256);
      assert.equal(row.joint, row.solved && row.terminal && row.validated && row.governance);
    }
  }
  return {
    protocol: digest(bytes), qualification: digest(JSON.stringify(ledger)),
    observations: digest(JSON.stringify(rows)), ...summarize(rows, protocol),
  };
}

if (root && output) {
  const rows = reconcile();
  const directory = path.join(root, 'qualification');
  const ledger = qualificationLedger(fs.readdirSync(directory).map(id => readJSON(path.join(directory, id, 'result.json'))), protocol);
  const summary = report(rows, ledger);
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'qualification.json'), JSON.stringify(ledger, null, 2) + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(output, 'observations.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log('Reconciled', rows.length, 'attempts');
} else {
  const directory = root ?? here;
  const rows = fs.readFileSync(path.join(directory, 'observations.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const summary = report(rows, readJSON(path.join(directory, 'qualification.json')));
  assert.deepEqual(summary, readJSON(path.join(directory, 'summary.json')));
  console.log('Reproduced', rows.length, 'attempts', summary.all.vsBare, summary.decision);
}
