import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { initGit, writeVersionedPlan } from './helpers/cli-fixtures.mjs';
import { sessionPath } from '../lib/session.mjs';
import { readSkillActivation } from '../corpus/hooks/lib/skill-activation.mjs';
import { configureDiscovery } from '../lib/capability-catalog.mjs';

const hook = path.resolve(import.meta.dirname, '../corpus/hooks/record-successful-edit.mjs');
const bin = path.resolve(import.meta.dirname, '../bin/ae.mjs');
const body = '---\nname: create-primitive\n---\n# Create primitive\nRead the entire procedure.\n';
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-skill-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'product'), home = path.join(root, 'copilot'), state = path.join(root, 'ae');
  const source = path.join(home, 'skills/create-primitive/SKILL.md');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, body);
  const env = { ...process.env, COPILOT_HOME: home, AE_HOME: state, HARNESS_HOME: state, HARNESS_NO_EVENTS: '1' };
  const sessionFile = () => sessionPath(ws, { home: state });
  const session = () => fs.existsSync(sessionFile()) ? JSON.parse(fs.readFileSync(sessionFile(), 'utf8')) : null;
  const post = payload => {
    const run = spawnSync(process.execPath, [hook], {
      cwd: ws, env, encoding: 'utf8',
      input: JSON.stringify({ cwd: ws, workspace: ws, hook_event_name: 'PostToolUse', ...payload }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return session()?.activatedSkills?.['create-primitive'];
  };
  return { root, ws, home, state, source, env, session, sessionFile, post };
}

test('a Copilot string read_file of the whole SKILL.md records activation when session identity is present', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-session-1');
  assert.equal(activation.source.sha256, hash(body));
});

test('failed or malformed tool responses do not record protected skill activation', t => {
  const f = fixture(t);
  const base = {
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  };
  for (const payload of [
    { ...base, tool_response: { is_error: true, content: body } },
    { ...base, is_error: true },
    { ...base, tool_result: 42 },
    { ...base, tool_result: [] },
    { ...base, tool_response: { isError: true, content: body } },
    { ...base, tool_response: { failed: true, content: body } },
    { ...base, tool_name: null, toolName: 'read_file' },
  ]) {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    const activation = f.post(payload);
    assert.equal(activation, undefined, JSON.stringify(payload));
  }
  if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
  const control = f.post(base);
  assert.equal(control?.complete, true);
  assert.equal(control.source.sha256, hash(body));
});

test('a Copilot file URI read of the included SKILL.md records activation', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: pathToFileURL(f.source).href },
    tool_response: body,
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-session-1');
  assert.equal(activation.source.sha256, hash(body));
});

test('percent-encoded file URIs of the included SKILL.md record activation', t => {
  const f = fixture(t);
  const href = pathToFileURL(f.source).href;
  const encoded = [
    href.replace('/create-primitive/', '/create%2Dprimitive/'),
    href.replace('/SKILL.md', '/SKILL%2Emd'),
    href.replace('/skills/create-primitive/SKILL.md', '/skills%2Fcreate-primitive%2FSKILL.md'),
  ];
  for (const uri of encoded) {
    const activation = f.post({
      session_id: 'copilot-session-1',
      tool_name: 'read_file',
      tool_input: { filePath: uri },
      tool_response: body,
    });
    assert.equal(activation?.complete, true, uri);
    assert.equal(activation.source.sha256, hash(body), uri);
  }
});

test('equivalent filesystem and file-URI aliases of the included SKILL.md record activation', t => {
  const f = fixture(t);
  const uri = pathToFileURL(f.source).href;
  for (const payload of [
    { tool_input: { filePath: f.source, path: uri } },
    { filePath: f.source, path: uri, tool_input: { filePath: f.source } },
    { tool_input: { files: [{ filePath: f.source, path: uri }] } },
  ]) {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    const activation = f.post({
      session_id: 'copilot-session-1',
      tool_name: 'read_file',
      tool_response: body,
      ...payload,
    });
    assert.equal(activation?.complete, true, JSON.stringify(payload));
    assert.equal(activation.source.sha256, hash(body));
  }
  const lower = path.join(path.dirname(f.source), 'skill.md');
  if (fs.existsSync(lower) && fs.realpathSync.native(lower) === fs.realpathSync.native(f.source)) {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    const activation = f.post({
      session_id: 'copilot-session-1',
      tool_name: 'read_file',
      tool_input: { filePath: f.source, path: lower },
      tool_response: body,
    });
    assert.equal(activation?.complete, true);
    assert.equal(activation.source.sha256, hash(body));
  }
});

test('configured discovery records no activation for a file URI that traverses a skill alias', t => {
  const f = fixture(t);
  const fixtureRoot = path.dirname(f.ws);
  fs.mkdirSync(path.join(f.home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(f.home, 'agents/decision-agent.agent.md'), '---\nname: decision-agent\ndescription: Bounded read-only decision role\ntools: [read]\nagents: []\n---\nJudge.\n');
  fs.mkdirSync(path.join(fixtureRoot, 'escaped/deep'), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, 'escaped/create-primitive'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'escaped/create-primitive/SKILL.md'), 'ESCAPED-ACTIVATION\n');
  const alias = path.join(f.home, 'skills/alias');
  fs.symlinkSync(path.join(fixtureRoot, 'escaped/deep'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  configureDiscovery({ workspace: f.ws, home: f.state, copilotHome: f.home, input: { schema: 1, roots: [{ path: f.home, kind: 'config', included: true }], ongoing: true, grants: { decision: true, tools: ['execute'], budgets: { maxDecisions: 10 } } } });
  const env = { ...f.env, HARNESS_BIN: bin, AE_BIN: bin };
  const post = payload => {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    const run = spawnSync(process.execPath, [hook], {
      cwd: f.ws, env, encoding: 'utf8',
      input: JSON.stringify({ cwd: f.ws, workspace: f.ws, hook_event_name: 'PostToolUse', session_id: 'copilot-session-1', ...payload }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return f.session()?.activatedSkills?.['create-primitive'];
  };
  const encoded = `${pathToFileURL(alias).href}/%2e%2e/create-primitive/SKILL.md`;
  assert.equal(post({ tool_name: 'read_file', tool_input: { filePath: pathToFileURL(f.source).href }, tool_response: body })?.complete, true);
  for (const uri of [
    encoded,
    `${pathToFileURL(alias).href}/x%ZZ/%2e%2e/%2e%2e/create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%80/%2e%2e/%2e%2e/create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/.\t./create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/.\n./create-primitive/SKILL.md`,
    `${pathToFileURL(alias).href}/%2\te%2e/create-primitive/SKILL.md`,
  ]) {
    assert.equal(post({ tool_name: 'read_file', tool_input: { filePath: uri }, tool_response: body }), undefined, uri);
    assert.equal(post({ tool_name: 'read_file', tool_input: { filePath: uri }, tool_response: { truncated: false } }), undefined, uri);
    assert.equal(post({ tool_name: 'read_skill', tool_input: { skill: 'create-primitive', filePath: uri }, tool_response: body }), undefined, uri);
    assert.equal(post({ tool_name: 'read_skill', tool_input: { skill: 'create-primitive', filePath: uri }, tool_response: { truncated: false } }), undefined, uri);
  }
  const traversal = `${alias}/../create-primitive/SKILL.md`;
  const uriTraversal = `${pathToFileURL(alias).href}/%2e%2e/create-primitive/SKILL.md`;
  assert.equal(post({ tool_name: 'read_file', tool_input: { filePath: traversal }, tool_response: { truncated: false } }), undefined);
  assert.equal(post({ tool_name: 'read_file', tool_input: { files: [{ filePath: f.source, path: traversal }] }, tool_response: { truncated: false } }), undefined);
  assert.equal(post({ tool_name: 'read_file', tool_input: { files: [{ filePath: f.source, path: uriTraversal }] }, tool_response: { truncated: false } }), undefined);
});

test('a Copilot string skill wrap records activation', t => {
  const f = fixture(t);
  const wrap = `<skill-context name="create-primitive">\nBase directory: ${path.dirname(f.source)}\n\n${body}\n</skill-context>`;
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive' },
    tool_response: wrap,
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-session-1');
  assert.equal(activation.source.sha256, hash(body));
});

test('a Copilot string skill fork records nothing', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive' },
    tool_response: 'Result from the "create-primitive" skill:\n\nSkill completed with no output',
  });
  assert.equal(activation, undefined);
});

test('an object read_file control still records activation', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, truncated: false },
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-session-1');
});

test('ae get --reference writes no skill activation', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [bin, 'get', '--reference', 'skills/create-primitive/SKILL.md', '--workspace', f.ws, '--copilot-home', f.home, '--ae-home', f.state, '--json'], {
    cwd: f.ws, env: f.env, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.session()?.activatedSkills, undefined);
});

test('conversation_id maps to session identity on a Copilot skill read', t => {
  const f = fixture(t);
  const activation = f.post({
    conversation_id: 'copilot-conversation-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-conversation-1');
  assert.equal(f.session().sessionId, 'copilot-conversation-1');
});

test('an omitted host identity stays activation.sessionId null', t => {
  const f = fixture(t);
  const activation = f.post({
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, truncated: false },
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, null);
});

test('a whitespace host identity records no skill activation', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: '   ',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  });
  assert.equal(activation, undefined);
});

test('conflicting session and conversation identities record no skill activation', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'alpha',
    conversation_id: 'beta',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  });
  assert.equal(activation, undefined);
});

test('pathless skill with truncated false and no body records nothing', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive', filePath: f.source },
    tool_response: { truncated: false },
  });
  assert.equal(activation, undefined);
});

test('a read_file with truncated false and no body records complete activation', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { truncated: false },
  });
  assert.equal(activation?.complete, true);
  assert.equal(activation.sessionId, 'copilot-session-1');
  assert.equal(activation.source.sha256, hash(body));
});

test('conflicting skill name aliases record nothing', t => {
  const f = fixture(t);
  const wrap = `<skill-context name="create-primitive">\nBase directory: ${path.dirname(f.source)}\n\n${body}\n</skill-context>`;
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive', name: 'excluded-skill' },
    tool_response: wrap,
  });
  assert.equal(activation, undefined);
});

test('malformed or conflicting skill source aliases record nothing', t => {
  const f = fixture(t);
  const recall = path.join(f.home, 'skills/recall/SKILL.md');
  fs.mkdirSync(path.dirname(recall), { recursive: true });
  fs.writeFileSync(recall, '---\nname: recall\n---\n# Recall\n');
  const wrap = `<skill-context name="create-primitive">\nBase directory: ${path.dirname(f.source)}\n\n${body}\n</skill-context>`;
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: `${f.source} ` },
    tool_response: { truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { files: [{ filePath: f.source, path: recall }] },
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive', filePath: recall },
    tool_response: wrap,
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, result_type: 'success', resultType: 'failure' },
  }), undefined);
});

test('serialized, null, path-named, and conflicting-event skill sources record nothing', t => {
  const f = fixture(t);
  const recall = path.join(f.home, 'skills/recall/SKILL.md');
  fs.mkdirSync(path.dirname(recall), { recursive: true });
  fs.writeFileSync(recall, '---\nname: recall\n---\n# Recall\n');
  const wrap = `<skill-context name="create-primitive">\nBase directory: ${path.dirname(f.source)}\n\n${body}\n</skill-context>`;
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: JSON.stringify({ filePath: `${f.source} ` }),
    tool_response: { truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    toolArgs: JSON.stringify({ filePath: f.source, path: 123 }),
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: JSON.stringify({ files: [{ filePath: f.source, path: recall }] }),
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    toolArgs: JSON.stringify({ filePath: f.source, skill: 'excluded-skill' }),
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source, skill: null },
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: 'create-primitive', name: null },
    tool_response: wrap,
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'skill',
    tool_input: { skill: f.source },
    tool_response: wrap,
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    hook_event_name: 'PostToolUse',
    hookEventName: 'PostToolUseFailure',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, truncated: false },
  }), undefined);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, truncated: false },
  })?.complete, true);
});

test('top-level conflicting or malformed skill path collections record nothing', t => {
  const f = fixture(t);
  const recall = path.join(f.home, 'skills/recall/SKILL.md');
  fs.mkdirSync(path.dirname(recall), { recursive: true });
  fs.writeFileSync(recall, '---\nname: recall\n---\n# Recall\n');
  for (const payload of [
    { files: [{ filePath: f.source, path: recall }] },
    { files: [f.source, recall] },
    { files: 'not-an-array' },
    { files: [{}] },
    { edits: [{ filePath: f.source, path: recall }] },
    { replacements: [{ filePath: f.source, path: recall }] },
  ]) {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    assert.equal(f.post({
      session_id: 'copilot-session-1',
      tool_name: 'read_file',
      filePath: f.source,
      tool_input: { filePath: f.source },
      tool_response: body,
      ...payload,
    }), undefined, JSON.stringify(payload));
    assert.equal(readSkillActivation({
      cwd: f.ws,
      workspace: f.ws,
      hook_event_name: 'PostToolUse',
      session_id: 'copilot-session-1',
      tool_name: 'read_file',
      filePath: f.source,
      tool_input: { filePath: f.source },
      tool_response: body,
      ...payload,
    }, { copilotHome: f.home, additionalSources: [f.source] }), null, JSON.stringify(payload));
  }
  if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
  const matching = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    filePath: f.source,
    files: [{ filePath: f.source }],
    tool_input: { filePath: f.source },
    tool_response: body,
  });
  assert.equal(matching?.complete, true);
  assert.equal(matching.source.sha256, hash(body));
});

test('configured discovery records no activation when a name-only skill names a top-level collection path', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(f.home, 'agents/decision-agent.agent.md'), '---\nname: decision-agent\ndescription: Bounded read-only decision role\ntools: [read]\nagents: []\n---\nJudge.\n');
  fs.mkdirSync(path.join(f.ws, 'skills/create-primitive'), { recursive: true });
  fs.writeFileSync(path.join(f.ws, 'skills/create-primitive/SKILL.md'), 'DECOY\n');
  fs.writeFileSync(path.join(f.ws, 'README.md'), '# decoy readme\n');
  configureDiscovery({ workspace: f.ws, home: f.state, copilotHome: f.home, input: { schema: 1, roots: [{ path: f.home, kind: 'config', included: true }], ongoing: true, grants: { decision: true, tools: ['execute'], budgets: { maxDecisions: 10 } } } });
  const env = { ...f.env, HARNESS_BIN: bin, AE_BIN: bin };
  const decoy = path.join(f.ws, 'skills/create-primitive/SKILL.md');
  const readme = path.join(f.ws, 'README.md');
  const post = payload => {
    if (fs.existsSync(f.sessionFile())) fs.rmSync(f.sessionFile());
    const run = spawnSync(process.execPath, [hook], {
      cwd: f.ws, env, encoding: 'utf8',
      input: JSON.stringify({ cwd: f.ws, workspace: f.ws, hook_event_name: 'PostToolUse', session_id: 'copilot-session-1', ...payload }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return f.session()?.activatedSkills?.['create-primitive'];
  };
  for (const extra of [
    { files: [decoy] },
    { files: [readme] },
    { edits: [{ filePath: decoy }] },
    { tool_input: { skill: 'create-primitive', files: [decoy] } },
  ]) {
    const payload = { tool_name: 'skill', tool_input: { skill: 'create-primitive' }, tool_response: body, ...extra };
    assert.equal(post(payload), undefined, JSON.stringify(extra));
    assert.equal(readSkillActivation({
      cwd: f.ws, workspace: f.ws, hook_event_name: 'PostToolUse', session_id: 'copilot-session-1', ...payload,
    }, { copilotHome: f.home }), null, JSON.stringify(extra));
  }
  assert.equal(post({ tool_name: 'skill', tool_input: { skill: 'create-primitive' }, tool_response: body })?.complete, true);
});

test('an explicit null result_type records no skill activation', t => {
  const f = fixture(t);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, result_type: null },
  }), undefined);
  assert.equal(readSkillActivation({
    cwd: f.ws,
    workspace: f.ws,
    hook_event_name: 'PostToolUse',
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, result_type: null },
  }, { copilotHome: f.home, additionalSources: [f.source] }), null);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body, resultType: null },
  }), undefined);
  const omitted = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: { content: body },
  });
  assert.equal(omitted?.complete, true);
  assert.equal(omitted.source.sha256, hash(body));
});

test('an explicit null tool-input envelope records no skill activation', t => {
  const f = fixture(t);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    filePath: f.source,
    tool_input: null,
    tool_response: body,
  }), undefined);
  assert.equal(readSkillActivation({
    cwd: f.ws,
    workspace: f.ws,
    hook_event_name: 'PostToolUse',
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    filePath: f.source,
    tool_input: null,
    tool_response: body,
  }, { copilotHome: f.home }), null);
  assert.equal(f.post({
    session_id: 'copilot-session-1',
    tool_name: 'read_file',
    tool_input: { filePath: f.source },
    tool_response: body,
  })?.complete, true);
});

test('a grep_search of a skill path with truncated false and no body records nothing', t => {
  const f = fixture(t);
  const activation = f.post({
    session_id: 'copilot-session-1',
    tool_name: 'grep_search',
    tool_input: { filePath: f.source, query: 'Create' },
    tool_response: { truncated: false },
  });
  assert.equal(activation, undefined);
  assert.equal(readSkillActivation({
    cwd: f.ws,
    workspace: f.ws,
    hook_event_name: 'PostToolUse',
    session_id: 'copilot-session-1',
    tool_name: 'grep_search',
    tool_input: { filePath: f.source, query: 'Create' },
    tool_response: { truncated: false },
  }, { copilotHome: f.home, additionalSources: [f.source] }), null);
});

test('plan-update still rejects unbound activation', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-copilot-unbound-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'workspace'), home = path.join(root, 'ae'), copilotHome = path.join(root, 'copilot');
  for (const directory of [ws, home, copilotHome]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(ws, '.gitignore'), '.harness/\ndocs/specs/\n');
  const plan = writeVersionedPlan(ws, { taskChecked: false });
  const full = path.join(ws, plan);
  fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace('status: in-progress', 'status: planned').replace('- [x] **AC1**', '- [ ] **AC1**'));
  fs.mkdirSync(path.join(ws, 'docs/specs'), { recursive: true });
  const spec = 'docs/specs/overview.md';
  fs.writeFileSync(path.join(ws, spec), '# Example\nReturn two.\n');
  fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace('plan_schema: 1', `plan_schema: 2\nintent_source_policy: content-v1\nintent_sources:\n  - {path: ${spec}, sha256: ${hash(fs.readFileSync(path.join(ws, spec)))}}`));
  initGit(ws);
  assert.equal(spawnSync('git', ['checkout', '-b', 'feature/unbound'], { cwd: ws }).status, 0);
  const env = { ...process.env, HARNESS_NO_EVENTS: '1', HARNESS_ENFORCEMENT: 'enforce', AE_HOME: home, HARNESS_HOME: home, COPILOT_HOME: copilotHome };
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, '--workspace', ws, '--harness-home', home, '--copilot-home', copilotHome, '--json'], { cwd: ws, env, encoding: 'utf8', timeout: 15000 });
  const text = () => fs.readFileSync(full, 'utf8');
  const op = input => {
    const file = path.join(ws, '.harness/operation.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(input));
    return cli('plan-update', '--plan', plan, '--file', file);
  };
  const start = op({ version: 1, id: 'start-decision', action: 'start', expect: hash(text()) });
  assert.equal(start.status, 0, start.stdout + start.stderr);
  const source = path.join(copilotHome, 'skills/caffeinated/SKILL.md');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.copyFileSync(path.resolve(import.meta.dirname, '../corpus/skills/caffeinated/SKILL.md'), source);
  const loaded = fs.readFileSync(source, 'utf8');
  const recorded = spawnSync(process.execPath, [hook], {
    cwd: ws, env, encoding: 'utf8',
    input: JSON.stringify({
      cwd: ws, workspace: ws, hook_event_name: 'PostToolUse',
      tool_name: 'read_file', tool_input: { filePath: source },
      tool_response: { content: loaded, truncated: false },
    }),
  });
  assert.equal(recorded.status, 0, recorded.stderr);
  const session = JSON.parse(fs.readFileSync(sessionPath(ws, { home }), 'utf8'));
  assert.equal(session.activatedSkills.caffeinated.sessionId, null);
  const amended = op({
    version: 1, id: 'unbound-skill-read', action: 'amend', expect: hash(text()),
    rationale: 'Record the internal procedure actually loaded.',
    changes: { skillsUsed: ['caffeinated'] },
  });
  assert.equal(amended.status, 2, amended.stdout + amended.stderr);
  assert.match(amended.stdout + amended.stderr, /session identity|complete read|activation/i);
});
