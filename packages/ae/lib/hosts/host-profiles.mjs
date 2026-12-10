import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';

export const HOST_COMPILER_VERSION = 1;
export const RUNTIME_HOSTS = Object.freeze(['claude-code', 'codex', 'cursor', 'terminal']);
export const ALL_COMPILER_HOSTS = Object.freeze(['claude-code', 'codex', 'cursor', 'terminal', 'copilot']);

export const CLAUDE_TOOL_MAP = Object.freeze({
  read: ['Read'],
  search: ['Glob', 'Grep'],
  'search/codebase': ['Glob', 'Grep'],
  'search/usages': ['Grep'],
  'search/changes': ['Read'],
  'read/problems': ['Read'],
  'read/terminalLastCommand': [],
  'execute/getTerminalOutput': [],
  edit: ['Edit', 'Write'],
  'edit/editFiles': ['Edit', 'Write'],
  execute: ['Bash'],
  'web/fetch': ['WebFetch'],
  githubRepo: [],
});

const CANONICAL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const markdown = (metadata, body) => `---\n${YAML.stringify(metadata, { lineWidth: 0 })}---\n\n${body.trimEnd()}\n`;

const BASE_LIMITATIONS = Object.freeze([
  'Generated assets establish configuration, not live host activation or enforcement.',
  'Model selection remains host-owned; required missing tools or independent review must be reported.',
]);

export const HOST_PROFILES = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    format: 'markdown-frontmatter',
    agentExt: '.md',
    instructionDir: 'rules',
    instructionExt: '.md',
    hookFile: 'settings.json',
    cliCommand: 'claude',
    capabilities: Object.freeze({
      nativeSkills: true,
      nativeAgents: true,
      nativeHooks: true,
      roleToolIsolation: true,
      stopBlocking: true,
      personalSkillCreation: true,
      personalRoleCreation: true,
      personalInstructionCreation: true,
      nativeScopedInstructions: true,
    }),
    limitations: Object.freeze([
      ...BASE_LIMITATIONS,
      'Claude subagent mode does not preserve the main-thread Agent role allowlist; run Engineer as the main agent when that bound delegation authority is required.',
    ]),
  }),
  codex: Object.freeze({
    id: 'codex',
    format: 'toml',
    agentExt: '.toml',
    instructionDir: 'instructions',
    instructionExt: '.md',
    hookFile: 'hooks.json',
    cliCommand: 'codex',
    capabilities: Object.freeze({
      nativeSkills: true,
      nativeAgents: true,
      nativeHooks: true,
      roleToolIsolation: false,
      stopBlocking: true,
      personalSkillCreation: true,
      personalRoleCreation: true,
      personalInstructionCreation: true,
      nativeScopedInstructions: false,
    }),
    limitations: Object.freeze([
      ...BASE_LIMITATIONS,
      'Codex agents inherit parent permissions; read-only role prose does not establish role-specific tool isolation.',
    ]),
  }),
  cursor: Object.freeze({
    id: 'cursor',
    format: 'markdown-frontmatter',
    agentExt: '.md',
    instructionDir: 'rules',
    instructionExt: '.mdc',
    hookFile: 'hooks.json',
    cliCommand: 'cursor',
    capabilities: Object.freeze({
      nativeSkills: true,
      nativeAgents: true,
      nativeHooks: true,
      roleToolIsolation: false,
      stopBlocking: false,
      personalSkillCreation: true,
      personalRoleCreation: true,
      personalInstructionCreation: true,
      nativeScopedInstructions: true,
    }),
    limitations: Object.freeze([
      ...BASE_LIMITATIONS,
      'Cursor stop follow-up has a loop limit and does not establish hard completion blocking.',
    ]),
  }),
  terminal: Object.freeze({
    id: 'terminal',
    format: 'markdown-frontmatter',
    agentExt: '.md',
    instructionDir: 'instructions',
    instructionExt: '.md',
    hookFile: null,
    cliCommand: null,
    capabilities: Object.freeze({
      nativeSkills: false,
      nativeAgents: false,
      nativeHooks: false,
      roleToolIsolation: false,
      stopBlocking: false,
      personalSkillCreation: true,
      personalRoleCreation: true,
      personalInstructionCreation: true,
      nativeScopedInstructions: false,
    }),
    limitations: Object.freeze([
      ...BASE_LIMITATIONS,
      'Terminal integration is manual; role files and explicit CLI gate/verify do not install native hooks or isolated agents.',
    ]),
  }),
  copilot: Object.freeze({
    id: 'copilot',
    format: 'markdown-frontmatter',
    agentExt: '.agent.md',
    instructionDir: 'instructions',
    instructionExt: '.instructions.md',
    hookFile: 'hooks.json',
    cliCommand: 'copilot',
    capabilities: Object.freeze({
      nativeSkills: true,
      nativeAgents: true,
      nativeHooks: true,
      roleToolIsolation: true,
      stopBlocking: false,
      personalSkillCreation: true,
      personalRoleCreation: true,
      personalInstructionCreation: true,
      nativeScopedInstructions: true,
    }),
    limitations: Object.freeze([...BASE_LIMITATIONS]),
  }),
});

export function getHostProfile(host) {
  if (!host || !Object.hasOwn(HOST_PROFILES, host)) {
    throw new Error(`Unsupported host profile: ${host}`);
  }
  return HOST_PROFILES[host];
}

/** Read-only host environment probe; never creates directories or mutates host state. */
export function detectHostEnvironment({ host, configHome = null, skillsHome = null, probe = false } = {}) {
  const profile = getHostProfile(host);
  let cliDetected = false;
  let cliVersion = null;
  if (probe && profile.cliCommand) {
    try {
      const res = spawnSync(profile.cliCommand, ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        shell: false,
      });
      if (!res.error && res.status === 0) {
        cliDetected = true;
        cliVersion = String(res.stdout || '').trim().split(/\r?\n/)[0] || null;
      }
    } catch {
      cliDetected = false;
      cliVersion = null;
    }
  }
  return {
    host: profile.id,
    compilerVersion: HOST_COMPILER_VERSION,
    configExists: Boolean(configHome && fs.existsSync(configHome)),
    skillsExists: Boolean(skillsHome && fs.existsSync(skillsHome)),
    cliDetected,
    cliVersion,
    probeStatus: probe ? 'probed' : 'skipped',
  };
}

/** Dynamically compile a canonical agent spec into the target host's native format. */
export function compileNativeAgent({ host, name, metadata = {}, body = '', extraDelegates = [] }) {
  const profile = getHostProfile(host);
  if (!CANONICAL_NAME.test(name || '')) {
    throw new Error('Noncanonical native agent name');
  }
  const declared = Array.isArray(metadata?.tools) ? metadata.tools : [];
  const actor = declared.includes('edit') || declared.includes('edit/editFiles');
  const agents = [...new Set([...(Array.isArray(metadata?.agents) ? metadata.agents : []), ...extraDelegates])];
  if (agents.some((id) => !CANONICAL_NAME.test(id))) {
    throw new Error('Invalid native delegation target');
  }
  if (profile.id === 'claude-code') {
    const tools = [...new Set(declared.flatMap((tool) => CLAUDE_TOOL_MAP[tool] || []))];
    if (declared.includes('agent') && agents.length) tools.unshift(`Agent(${agents.join(', ')})`);
    return {
      root: 'config',
      path: `agents/${name}${profile.agentExt}`,
      content: markdown({ name, description: metadata?.description, tools }, body),
      mode: 'native',
    };
  }
  if (profile.id === 'codex') {
    return {
      root: 'config',
      path: `agents/${name}${profile.agentExt}`,
      content: `name = ${JSON.stringify(name)}\ndescription = ${JSON.stringify(metadata?.description)}\ndeveloper_instructions = ${JSON.stringify(body)}\n`,
      mode: 'native',
    };
  }
  if (profile.id === 'copilot') {
    const fm = {
      name,
      description: metadata?.description,
      ...(declared.length ? { tools: declared } : {}),
      ...(agents.length ? { agents } : {}),
      ...(metadata?.['user-invocable'] !== undefined ? { 'user-invocable': metadata['user-invocable'] } : {}),
    };
    return {
      root: 'config',
      path: `agents/${name}${profile.agentExt}`,
      content: markdown(fm, body),
      mode: 'native',
    };
  }
  return {
    root: 'config',
    path: `agents/${name}${profile.agentExt}`,
    content: markdown(
      { name, description: metadata?.description, ...(profile.id === 'cursor' ? { readonly: !actor } : {}) },
      body
    ),
    mode: profile.id === 'terminal' ? 'manual' : 'native',
  };
}

/** Dynamically compile a canonical instruction spec into the target host's native format. */
export function compileNativeInstruction({ host, name, metadata = {}, body = '' }) {
  const profile = getHostProfile(host);
  if (!CANONICAL_NAME.test(name || '')) {
    throw new Error('Noncanonical native instruction name');
  }
  const pattern = metadata?.applyTo || '**';
  if (profile.id === 'claude-code') {
    return {
      root: 'config',
      path: `${profile.instructionDir}/${name}${profile.instructionExt}`,
      content: markdown(pattern === '**' ? {} : { paths: [pattern] }, body),
      mode: 'native',
    };
  }
  if (profile.id === 'cursor') {
    return {
      root: 'config',
      path: `${profile.instructionDir}/${name}${profile.instructionExt}`,
      content: markdown({ description: metadata?.description || name, globs: pattern, alwaysApply: pattern === '**' }, body),
      mode: 'native',
    };
  }
  if (profile.id === 'copilot') {
    return {
      root: 'config',
      path: `${profile.instructionDir}/${name}${profile.instructionExt}`,
      content: markdown({ applyTo: pattern, ...(metadata?.description ? { description: metadata.description } : {}) }, body),
      mode: 'native',
    };
  }
  return {
    root: 'config',
    path: `${profile.instructionDir}/${name}${profile.instructionExt}`,
    content: markdown({ description: metadata?.description || name, appliesTo: pattern }, body),
    mode: 'context-routed',
  };
}

export function computeCorpusDigest(entries = [], { host = '' } = {}) {
  const normalized = entries
    .map((item) => ({
      key: `${item.root ? `${item.root}/` : ''}${String(item.path || item.rel || '').replaceAll('\\', '/')}`,
      content: String(item.content ?? ''),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return createHash('sha256')
    .update(JSON.stringify({ compilerVersion: HOST_COMPILER_VERSION, host, entries: normalized }), 'utf8')
    .digest('hex');
}
