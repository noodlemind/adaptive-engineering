import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectEditorInventory } from '../lib/inventory-editors.mjs';
import { makeScopes, initGit, runHarness } from './helpers/index.mjs';

function jsonOfSize(bytes, fields) {
  const body = { ...fields, pad: '' };
  const empty = JSON.stringify(body);
  const pad = bytes - empty.length;
  assert.ok(pad >= 0, `manifest fields already exceed ${bytes} bytes`);
  body.pad = 'x'.repeat(pad);
  const text = JSON.stringify(body);
  assert.equal(Buffer.byteLength(text), bytes);
  return text;
}

function editorFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-orient-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, body) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    return full;
  };
  return { root, write, base: { userHome: root, platform: 'darwin', env: { PATH: '' } } };
}

function orientFixture(t) {
  const f = makeScopes();
  f.workspace = fs.realpathSync.native(f.workspace);
  f.copilotHome = fs.realpathSync.native(f.copilotHome);
  f.aeHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-ae-home-')));
  t.after(() => fs.rmSync(f.workspace, { recursive: true, force: true }));
  t.after(() => fs.rmSync(f.copilotHome, { recursive: true, force: true }));
  t.after(() => fs.rmSync(f.aeHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(f.workspace, 'a.mjs'), 'export const alpha = 1;\n');
  initGit(f.workspace);
  const invoke = (...args) => {
    const result = runHarness(['orient', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--ae-home', f.aeHome, '--json', ...args], { trust: false, env: { CI: '1' } });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const inventory = (...args) => {
    const result = runHarness(['inventory', ...args, '--ae-home', f.aeHome, '--json'], { trust: false, env: { CI: '1' } });
    return { status: result.status, body: JSON.parse(result.stdout || '{}'), stderr: result.stderr };
  };
  return { ...f, invoke, inventory, cache: path.join(f.aeHome, 'inventory/editors.json') };
}

function recordBytes(result) {
  return Buffer.byteLength(JSON.stringify(result));
}

function seedNamedFiles(f, count = 8) {
  const files = [];
  fs.mkdirSync(path.join(f.workspace, 'src'), { recursive: true });
  for (let i = 0; i < count; i++) {
    const rel = `src/file-${String(i).padStart(2, '0')}.mjs`;
    fs.writeFileSync(path.join(f.workspace, rel), `export const value${i} = ${i};\n`);
    files.push(rel);
  }
  return files;
}

function orientNamed(f, files) {
  return f.invoke('--read', '--context-version', '2', ...files.flatMap(rel => ['--file', rel]));
}

function growNamedFiles(f, files, reached, maxFiles = 90) {
  let result = orientNamed(f, files);
  while (!reached(result) && files.length < maxFiles) {
    const rel = `src/extra-${String(files.length).padStart(2, '0')}.mjs`;
    fs.writeFileSync(path.join(f.workspace, rel), 'export const extra = 1;\n');
    files.push(rel);
    result = orientNamed(f, files);
  }
  return result;
}

function searchPadLength(f, files, reached) {
  let chosen = null;
  let lo = 1;
  let hi = 250;
  while (lo <= hi) {
    const padLen = Math.floor((lo + hi) / 2);
    const pad = `${'b'.repeat(padLen)}.mjs`;
    fs.writeFileSync(path.join(f.workspace, pad), 'export const beta = 1;\n');
    const result = orientNamed(f, [...files, pad]);
    if (reached(result)) {
      chosen = { result, padLen, pad };
      hi = padLen - 1;
    } else {
      lo = padLen + 1;
    }
  }
  return chosen;
}

function approachBudget(f, files, reached, minBytes = 31800) {
  const grown = growNamedFiles(f, files, result => reached(result) || recordBytes(result) >= minBytes);
  if (reached(grown) || recordBytes(grown) >= minBytes) return { result: grown, files: [...files], pad: null };
  const padded = searchPadLength(f, files, result => reached(result) || recordBytes(result) >= minBytes);
  assert.ok(padded, 'fixture never approached the 32 KiB orientation budget');
  return { result: padded.result, files: [...files, padded.pad], pad: padded.pad };
}

test('a 119011-byte VS Code manifest stays in the collected extension set', t => {
  const f = editorFixture(t);
  const manifest = jsonOfSize(119011, { publisher: 'ms', name: 'windows-ai-studio', version: '1.2.3', displayName: 'Windows AI Studio' });
  f.write('extensions/ms.windows-ai-studio-1.2.3/package.json', manifest);
  const state = f.write('Code/User/globalStorage/state.vscdb', 'private history');
  const before = fs.readFileSync(state);
  const result = collectEditorInventory({ ...f.base, editor: 'vscode', userData: path.join(f.root, 'Code'), pluginsRoot: path.join(f.root, 'extensions') });
  assert.deepEqual(result.extensions.map(value => [value.id, value.version, value.enabled]), [['ms.windows-ai-studio', '1.2.3', null]]);
  assert.equal(result.extensions[0].source.endsWith('package.json'), true);
  assert.deepEqual(fs.readFileSync(state), before);
});

test('a 65537-byte VS Code package.json is collected and a file larger than 262144 is dropped', t => {
  const f = editorFixture(t);
  f.write('extensions/ms.kept-1/package.json', jsonOfSize(65_537, { publisher: 'ms', name: 'kept', version: '1.0.0' }));
  f.write('extensions/ms.dropped-1/package.json', jsonOfSize(262_145, { publisher: 'ms', name: 'dropped', version: '1.0.0' }));
  const result = collectEditorInventory({ ...f.base, editor: 'vscode', pluginsRoot: path.join(f.root, 'extensions') });
  assert.deepEqual(result.extensions.map(value => value.id), ['ms.kept']);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(value => /bounded regular/i.test(value) && value.includes('ms.dropped-1')));
});

test('VS Code extension listing keeps 257 directories instead of stopping at 256', t => {
  const f = editorFixture(t);
  for (let i = 0; i < 257; i++) {
    const name = `ext${String(i).padStart(3, '0')}`;
    f.write(`extensions/ms.${name}-1/package.json`, JSON.stringify({ publisher: 'ms', name, version: '1.0.0' }));
  }
  const result = collectEditorInventory({ ...f.base, editor: 'vscode', pluginsRoot: path.join(f.root, 'extensions') });
  assert.equal(result.extensions.length, 257);
  assert.equal(result.warnings.some(value => /Directory entry bound reached/i.test(value)), false);
});

test('orient --read --context-version 2 serves a missing inventory cache as collected false and writes nothing', t => {
  const f = orientFixture(t);
  const result = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.equal(result.schema, 'harness.context.v2');
  assert.equal(result.coverage.renderBarrier, false);
  assert.deepEqual(result.slice.inventory, { collected: false, editors: {} });
  assert.equal(fs.existsSync(f.cache), false);
  assert.equal(fs.existsSync(path.join(f.aeHome, 'inventory')), false);
});

test('orient --read --context-version 2 records a corrupt inventory cache as a coverage failure', t => {
  const f = orientFixture(t);
  fs.mkdirSync(path.dirname(f.cache), { recursive: true });
  fs.writeFileSync(f.cache, '{corrupt');
  const result = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.equal(result.schema, 'harness.context.v2');
  assert.equal(result.coverage.renderBarrier, false);
  assert.ok(result.coverage.failures.includes('inventory'), JSON.stringify(result.coverage));
  assert.equal('inventory' in result.slice, false);
});

test('orient --read --context-version 2 serves a compact cache-only inventory slice', t => {
  const f = orientFixture(t);
  const pluginsRoot = path.join(f.aeHome, 'fixture-extensions');
  const userData = path.join(f.aeHome, 'fixture-code');
  fs.mkdirSync(path.join(pluginsRoot, 'ms.example-1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot, 'ms.example-1.0.0', 'package.json'), jsonOfSize(119011, { publisher: 'ms', name: 'example', version: '1.0.0', displayName: 'Example' }));
  fs.mkdirSync(path.join(userData, 'User/globalStorage'), { recursive: true });
  const state = path.join(userData, 'User/globalStorage/state.vscdb');
  fs.writeFileSync(state, 'private history');
  const before = fs.readFileSync(state);
  const refreshed = f.inventory('refresh', '--editor', 'vscode', '--plugins-root', pluginsRoot, '--user-data', userData);
  assert.equal(refreshed.status, 0, refreshed.stderr + JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.inventory.editors.vscode.extensions[0].id, 'ms.example');
  assert.equal(refreshed.body.inventory.editors.vscode.extensions[0].enabled, null);
  const cached = fs.readFileSync(f.cache);
  const result = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.equal(result.coverage.renderBarrier, false);
  assert.equal(result.slice.inventory.collected, true);
  assert.equal(result.slice.inventory.editors.vscode.status, refreshed.body.inventory.editors.vscode.status);
  assert.equal(result.slice.inventory.editors.vscode.extensionCount, 1);
  assert.deepEqual(result.slice.inventory.editors.vscode.extensions, [{ id: 'ms.example', version: '1.0.0' }]);
  const dumped = JSON.stringify(result.slice.inventory);
  assert.equal(dumped.includes('package.json'), false);
  assert.equal(dumped.includes('warnings'), false);
  assert.equal(dumped.includes('settings'), false);
  assert.equal(dumped.includes(pluginsRoot), false);
  assert.deepEqual(fs.readFileSync(f.cache), cached);
  assert.deepEqual(fs.readFileSync(state), before);
  fs.writeFileSync(path.join(pluginsRoot, 'ms.example-1.0.0', 'package.json'), JSON.stringify({ publisher: 'ms', name: 'example', version: '9.9.9' }));
  const again = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.deepEqual(again.slice.inventory.editors.vscode.extensions, [{ id: 'ms.example', version: '1.0.0' }]);
});

test('orient --read --context-version 2 keeps a long inventory slice under the orientation budget', t => {
  const f = orientFixture(t);
  const vscodeRoot = path.join(f.aeHome, 'vscode-extensions');
  const cursorRoot = path.join(f.aeHome, 'cursor-extensions');
  const publisher = `p${'a'.repeat(127)}`;
  for (const root of [vscodeRoot, cursorRoot]) {
    for (let i = 0; i < 32; i++) {
      const name = `n${String(i).padStart(3, '0')}${'b'.repeat(123)}`;
      const dir = path.join(root, `ext${String(i).padStart(2, '0')}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ publisher, name, version: `1.0.${i}` }));
    }
  }
  assert.equal(f.inventory('refresh', '--editor', 'vscode', '--plugins-root', vscodeRoot).status, 0);
  assert.equal(f.inventory('refresh', '--editor', 'cursor', '--plugins-root', cursorRoot).status, 0);
  const result = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.equal(result.coverage.renderBarrier, false);
  assert.ok(result.slice);
  assert.equal(result.slice.inventory.collected, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.slice.inventory)) <= 6144);
  const vscode = result.slice.inventory.editors.vscode;
  assert.equal(vscode.extensionCount, 32);
  assert.ok(vscode.extensions.length <= 32);
  if (vscode.extensions.length < vscode.extensionCount) assert.equal(vscode.omitted, vscode.extensionCount - vscode.extensions.length);
});

test('orient compact inventory reports omitted extensions and JetBrains disabled plugins', t => {
  const f = orientFixture(t);
  const pluginsRoot = path.join(f.aeHome, 'many-extensions');
  for (let i = 0; i < 33; i++) {
    const name = `ext${String(i).padStart(2, '0')}`;
    fs.mkdirSync(path.join(pluginsRoot, `ms.${name}-1`), { recursive: true });
    fs.writeFileSync(path.join(pluginsRoot, `ms.${name}-1`, 'package.json'), JSON.stringify({ publisher: 'ms', name, version: '1.0.0' }));
  }
  assert.equal(f.inventory('refresh', '--editor', 'vscode', '--plugins-root', pluginsRoot).status, 0);
  const jetbrains = path.join(f.aeHome, 'jetbrains');
  fs.mkdirSync(path.join(jetbrains, 'IntelliJIdea2026.1/plugins/downloaded/META-INF'), { recursive: true });
  fs.writeFileSync(path.join(jetbrains, 'IntelliJIdea2026.1/disabled_plugins.txt'), 'downloaded.plugin\n');
  fs.writeFileSync(path.join(jetbrains, 'IntelliJIdea2026.1/plugins/downloaded/META-INF/plugin.xml'), '<idea-plugin><id>downloaded.plugin</id><name>Downloaded</name><version>2</version></idea-plugin>');
  assert.equal(f.inventory('refresh', '--editor', 'jetbrains', '--config-root', jetbrains).status, 0);
  const result = f.invoke('--read', '--context-version', '2', '--file', 'a.mjs');
  assert.equal(result.slice.inventory.editors.vscode.extensionCount, 33);
  assert.equal(result.slice.inventory.editors.vscode.extensions.length, 32);
  assert.equal(result.slice.inventory.editors.vscode.omitted, 1);
  assert.equal(result.slice.inventory.editors.jetbrains.extensions.some(value => value.enabled === false), true);
});

test('a 70000-byte VS Code app package.json still yields product name and version', t => {
  const f = editorFixture(t);
  f.write('Code/Resources/app/package.json', jsonOfSize(70_000, { name: 'Code', version: '1.96.0' }));
  const result = collectEditorInventory({ ...f.base, editor: 'vscode', installation: path.join(f.root, 'Code'), userData: path.join(f.root, 'Code'), pluginsRoot: path.join(f.root, 'extensions') });
  assert.equal(result.product.name, 'Code');
  assert.equal(result.product.version, '1.96.0');
});

test('orient --read --context-version 2 omits collected inventory rather than crossing the 32 KiB barrier', t => {
  const f = orientFixture(t);
  const files = [];
  for (let i = 0; i < 39; i++) {
    const rel = `src/file-${String(i).padStart(2, '0')}.mjs`;
    fs.mkdirSync(path.join(f.workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(f.workspace, rel), `export const value${i} = ${i};\n`);
    files.push(rel);
  }
  const vscodeRoot = path.join(f.aeHome, 'vscode-extensions');
  fs.mkdirSync(vscodeRoot, { recursive: true });
  assert.equal(f.inventory('refresh', '--editor', 'vscode', '--plugins-root', vscodeRoot).status, 0);
  let result = f.invoke('--read', '--context-version', '2', ...files.flatMap(rel => ['--file', rel]));
  while (result.slice.inventory?.collected === true && result.slice.inventory.omitted !== true && Buffer.byteLength(JSON.stringify(result)) < 31800 && files.length < 60) {
    const rel = `src/extra-${files.length}.mjs`;
    fs.writeFileSync(path.join(f.workspace, rel), 'export const extra = 1;\n');
    files.push(rel);
    result = f.invoke('--read', '--context-version', '2', ...files.flatMap(rel => ['--file', rel]));
  }
  let compacted = null;
  let lo = 1;
  let hi = 250;
  while (lo <= hi) {
    const padLen = Math.floor((lo + hi) / 2);
    const pad = `${'b'.repeat(padLen)}.mjs`;
    fs.writeFileSync(path.join(f.workspace, pad), 'export const beta = 1;\n');
    result = f.invoke('--read', '--context-version', '2', ...[...files, pad].flatMap(rel => ['--file', rel]));
    if (result.coverage.renderBarrier || result.slice.inventory?.omitted === true || result.slice.inventory == null) {
      compacted = result;
      hi = padLen - 1;
    } else {
      lo = padLen + 1;
    }
  }
  assert.ok(compacted, 'fixture never compacted collected inventory');
  assert.equal(compacted.coverage.renderBarrier, false);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) <= 32768);
  if (compacted.slice.inventory) {
    assert.equal(compacted.slice.inventory.collected, true);
    assert.equal(compacted.slice.inventory.omitted, true);
  }
});

test('orient --read --context-version 2 omits missing-cache inventory rather than crossing the 32 KiB barrier', t => {
  const f = orientFixture(t);
  const files = seedNamedFiles(f);
  const omitted = result => result.coverage.renderBarrier || result.slice?.inventory == null;
  const approached = approachBudget(f, files, omitted);
  let compacted = approached.result;
  if (!omitted(compacted)) {
    const padded = searchPadLength(f, approached.files, omitted);
    assert.ok(padded, 'fixture never compacted missing-cache inventory');
    compacted = padded.result;
  }
  assert.equal(compacted.coverage.renderBarrier, false, JSON.stringify(compacted.coverage));
  assert.equal(compacted.slice?.inventory, undefined);
  assert.ok(recordBytes(compacted) <= 32768);
});

test('orient --read --context-version 2 keeps a corrupt inventory diagnostic rather than crossing the 32 KiB barrier', t => {
  const f = orientFixture(t);
  fs.mkdirSync(path.dirname(f.cache), { recursive: true });
  fs.writeFileSync(f.cache, '{corrupt');
  const files = seedNamedFiles(f);
  const approached = approachBudget(f, files, result => result.coverage.renderBarrier, 32001);
  let closest = approached.result.coverage.renderBarrier ? null : approached.result;
  let barrier = approached.result.coverage.renderBarrier ? approached.result : null;
  if (!barrier) {
    const padded = searchPadLength(f, approached.files, result => result.coverage.renderBarrier);
    assert.ok(padded, 'corrupt inventory fixture never hit the 32 KiB barrier');
    barrier = padded.result;
    if (padded.padLen > 1) {
      const under = orientNamed(f, [...approached.files, `${'b'.repeat(padded.padLen - 1)}.mjs`]);
      if (!under.coverage.renderBarrier) closest = under;
    }
  }
  assert.ok(closest, 'fixture never produced an orientation record');
  assert.ok(closest.coverage.failures.includes('inventory'), JSON.stringify(closest.coverage));
  assert.equal('inventory' in closest.slice, false);
  assert.ok(recordBytes(closest) > 32000, 'fixture never approached the 32 KiB orientation budget');
  assert.ok(recordBytes(closest) <= 32768);
  assert.equal(barrier.coverage.failures?.includes('inventory'), true, JSON.stringify(barrier.coverage));
});

test('orient --read --context-version 2 keeps a corrupt inventory diagnostic on a near-budget record', t => {
  const f = orientFixture(t);
  const files = seedNamedFiles(f);
  const approached = approachBudget(f, files, result => result.coverage.renderBarrier, 32001);
  assert.equal(approached.result.coverage.renderBarrier, false, JSON.stringify(approached.result.coverage));
  assert.ok(recordBytes(approached.result) > 32000, 'fixture never approached the 32 KiB orientation budget');
  fs.mkdirSync(path.dirname(f.cache), { recursive: true });
  fs.writeFileSync(f.cache, '{corrupt');
  const after = orientNamed(f, approached.files);
  assert.equal(after.coverage.renderBarrier, false, JSON.stringify(after.coverage));
  assert.equal('inventory' in after.slice, false);
  assert.equal(after.coverage.failures?.includes('inventory'), true, JSON.stringify(after.coverage));
  assert.ok(recordBytes(after) <= 32768);
});

test('orient --read --context-version 2 still barriers an over-limit record when the inventory cache is corrupt', t => {
  const f = orientFixture(t);
  const files = seedNamedFiles(f);
  const approached = approachBudget(f, files, result => result.coverage.renderBarrier);
  let barrierFiles = approached.files;
  if (!approached.result.coverage.renderBarrier) {
    const padded = searchPadLength(f, approached.files, result => result.coverage.renderBarrier);
    assert.ok(padded, 'missing-cache fixture never hit the 32 KiB barrier');
    barrierFiles = [...approached.files, padded.pad];
  }
  fs.mkdirSync(path.dirname(f.cache), { recursive: true });
  fs.writeFileSync(f.cache, '{corrupt');
  const after = orientNamed(f, barrierFiles);
  assert.equal(after.coverage.renderBarrier, true, JSON.stringify({ bytes: recordBytes(after), coverage: after.coverage, slice: after.slice && Object.keys(after.slice) }));
  assert.equal(after.slice, null);
  assert.equal(after.coverage.failures?.includes('inventory'), true, JSON.stringify(after.coverage));
});

test('orient --read --context-version 2 keeps a near-budget record under the barrier when inventory is collected', t => {
  const f = orientFixture(t);
  const files = [];
  for (let i = 0; i < 32; i++) {
    const rel = `src/file-${String(i).padStart(2, '0')}.mjs`;
    fs.mkdirSync(path.join(f.workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(f.workspace, rel), `export const value${i} = ${i};\n`);
    files.push(rel);
  }
  const vscodeRoot = path.join(f.aeHome, 'vscode-extensions');
  const publisher = `p${'a'.repeat(127)}`;
  for (let i = 0; i < 32; i++) {
    const name = `n${String(i).padStart(3, '0')}${'b'.repeat(123)}`;
    const dir = path.join(vscodeRoot, `ext${String(i).padStart(2, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ publisher, name, version: `1.0.${i}` }));
  }
  const fileArgs = files.flatMap(rel => ['--file', rel]);
  const withoutInventory = f.invoke('--read', '--context-version', '2', ...fileArgs);
  assert.equal(withoutInventory.coverage.renderBarrier, false);
  assert.ok(withoutInventory.slice);
  assert.equal(f.inventory('refresh', '--editor', 'vscode', '--plugins-root', vscodeRoot).status, 0);
  const result = f.invoke('--read', '--context-version', '2', ...fileArgs);
  assert.equal(result.coverage.renderBarrier, false);
  assert.ok(result.slice);
  assert.equal(result.slice.inventory.collected, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 32768);
});

test('orient --read --context-version 2 without --ae-home serves the default-home inventory cache', t => {
  const f = orientFixture(t);
  const pluginsRoot = path.join(f.aeHome, 'fixture-extensions');
  const userData = path.join(f.aeHome, 'fixture-code');
  fs.mkdirSync(path.join(pluginsRoot, 'ms.example-1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot, 'ms.example-1.0.0', 'package.json'), jsonOfSize(119011, { publisher: 'ms', name: 'example', version: '1.0.0', displayName: 'Example' }));
  fs.mkdirSync(path.join(userData, 'User/globalStorage'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User/globalStorage/state.vscdb'), 'private history');
  const env = { CI: '1', AE_HOME: f.aeHome, HARNESS_HOME: f.aeHome };
  const refreshed = runHarness(['inventory', 'refresh', '--editor', 'vscode', '--plugins-root', pluginsRoot, '--user-data', userData, '--json'], { trust: false, env });
  assert.equal(refreshed.status, 0, refreshed.stderr + refreshed.stdout);
  const refreshedBody = JSON.parse(refreshed.stdout);
  assert.equal(refreshedBody.inventory.editors.vscode.extensions[0].id, 'ms.example');
  const result = runHarness(['orient', '--workspace', f.workspace, '--copilot-home', f.copilotHome, '--json', '--read', '--context-version', '2', '--file', 'a.mjs'], { trust: false, env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const body = JSON.parse(result.stdout);
  assert.equal(body.slice.inventory.collected, true);
  assert.equal(body.slice.inventory.editors.vscode.status, refreshedBody.inventory.editors.vscode.status);
  assert.equal(body.slice.inventory.editors.vscode.extensionCount, 1);
  assert.deepEqual(body.slice.inventory.editors.vscode.extensions, [{ id: 'ms.example', version: '1.0.0' }]);
});
