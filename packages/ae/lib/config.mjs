import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { EXIT } from './style.mjs';
import { writeFileContained, readFileNoFollow, assertNoSymlinkAncestors, canonicalPath } from './fs-safe.mjs';
import {
  canonicalizeStateHome,
  clearConfiguredGlobalHome,
  globalHomeConfigPath,
  readConfiguredGlobalHome,
  writeConfiguredGlobalHome,
} from './paths.mjs';

import { projectAuthorityFile } from './project-authority.mjs';
import { validateBlinkNotebookName } from './knowledge/blink-store.mjs';

export const CONFIG_SCHEMA_VERSION = 1;

export { validateBlinkNotebookName };

function usageError(message, hint) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

export const CONFIG_SCHEMA = Object.freeze({
  'exec.timeout_seconds': {
    type: 'number',
    default: 600,
        merge: 'restrictive',
    restrict: (a, b) => Math.min(a, b),
    description: 'default seconds before an executed process tree is terminated',
    validate: (value) => {
      if (!Number.isInteger(value) || value < 1 || value > 3600) {
        throw usageError('exec.timeout_seconds must be an integer from 1 to 3600');
      }
      return value;
    },
  },
  'exec.allow_env': {
    type: 'list',
    default: [],
        merge: 'union',
    description: 'environment variable names passed through to executed processes',
    validate: (value) => {
      for (const name of value) {
        if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          throw usageError(`exec.allow_env entries must be environment variable names (got ${JSON.stringify(name)})`);
        }
      }
      return value;
    },
  },
  'exec.network': {
    type: 'enum',
    values: ['allow', 'deny'],
    default: 'allow',
        merge: 'restrictive',
    restrict: (a, b) => (a === 'deny' || b === 'deny' ? 'deny' : 'allow'),
    description: 'whether executed processes may reach the network (deny is enforced only where the platform has a primitive)',
  },
  'checks.env_allowlist': {
    type: 'boolean',
        default: false,
        merge: 'restrictive',
    restrict: (a, b) => a || b,
    description: 'apply the exec environment allowlist to named checks too',
  },
  'runs.retention_days': {
    type: 'number',
    default: 30,
        merge: 'override',
    description: 'days of run and event history to keep before pruning',
    validate: (value) => {
      if (!Number.isInteger(value) || value < 1 || value > 3650) {
        throw usageError('runs.retention_days must be an integer from 1 to 3650');
      }
      return value;
    },
  },
  'exec.bash_enabled': {
    type: 'boolean',
    default: true,
        merge: 'restrictive',
    restrict: (a, b) => a && b,
    description: 'whether `ae bash` may run a shell at all',
  },
  'ae.home': {
    type: 'string',
    default: '',
    merge: 'user',
    description: 'global default AE state directory used when --ae-home and AE_HOME are not set',
    validate: (value) => {
      if (!value) return '';
      if (value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
        throw usageError('ae.home must be a valid directory path without control characters');
      }
      const expanded = value.replace(/^~(?=[/\\]|$)/, os.homedir());
      const canonical = canonicalizeStateHome(expanded);
      const root = path.parse(canonical).root;
      if (canonical === root) {
        throw usageError('ae.home cannot be a filesystem root');
      }
      const leafStat = fs.lstatSync(canonical, { throwIfNoEntry: false });
      if (leafStat && (leafStat.isSymbolicLink() || !leafStat.isDirectory())) {
        throw usageError('ae.home must be a real directory, not a symlink or regular file');
      }
      if (!assertNoSymlinkAncestors(root, path.relative(root, canonical))) {
        throw usageError('ae.home has a broken or unsafe redirected path');
      }
      return canonical;
    },
  },
  'blink.home': {
    type: 'string',
    default: '',
    merge: 'user',
    description: 'centralized Blink workspace directory (e.g. ~/blink or a cloud-synced folder)',
    validate: (value) => {
      if (value && /[\x00-\x1f\x7f]/.test(value)) {
        throw usageError('blink.home must not contain control characters');
      }
      return value;
    },
  },
  'blink.mode': {
    type: 'enum',
    values: ['fs', 'dual', 'blink'],
    default: 'fs',
    merge: 'user',
    description: 'knowledge and workspace storage mode: fs, dual, or blink',
  },
  'blink.notebook': {
    type: 'string',
    default: '',
    merge: 'override',
    description: 'optional Blink notebook name (1-4 /-separated segments, e.g. project/api or team/platform)',
    validate: (value) => (value ? validateBlinkNotebookName(value) : ''),
  },
});

export const CONFIG_KEYS = Object.freeze(Object.keys(CONFIG_SCHEMA));

export const SCOPES = Object.freeze(['user', 'project']);

/** Where each scope's file lives. Project sits beside policy.yaml and
 * checks.yaml, because a reader looking for harness configuration should find
 * all of it in one directory. */
export function configPathFor(scope, { copilotHome, workspace, home }) {
  if (scope === 'user') return path.join(copilotHome, 'harness', 'config.yaml');
  if (scope === 'project') return projectAuthorityFile(workspace, 'config.yaml', { home }).path;
  throw usageError(`unknown scope: ${scope}`, `scope must be one of: ${SCOPES.join(', ')}`);
}

export function coerceValue(key, raw) {
    const spec = Object.hasOwn(CONFIG_SCHEMA, key) ? CONFIG_SCHEMA[key] : null;
  if (!spec) {
    throw usageError(`unknown config key: ${key}`, `known keys: ${CONFIG_KEYS.join(', ')}`);
  }
  let value = raw;
  if (spec.type === 'number') {
    if (typeof raw === 'string') {
      if (!/^-?\d+$/.test(raw.trim())) throw usageError(`${key} must be an integer (got ${JSON.stringify(raw)})`);
      value = Number(raw.trim());
    }
    if (typeof value !== 'number') throw usageError(`${key} must be a number (got ${JSON.stringify(raw)})`);
  } else if (spec.type === 'boolean') {
    if (typeof raw === 'string') {
      const t = raw.trim().toLowerCase();
      if (!['true', 'false'].includes(t)) throw usageError(`${key} must be true or false (got ${JSON.stringify(raw)})`);
      value = t === 'true';
    }
    if (typeof value !== 'boolean') throw usageError(`${key} must be a boolean (got ${JSON.stringify(raw)})`);
  } else if (spec.type === 'list') {
    if (typeof raw === 'string') {
      value = raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (!Array.isArray(value)) throw usageError(`${key} must be a list (got ${JSON.stringify(raw)})`);
  } else if (spec.type === 'string') {
    if (typeof value !== 'string') throw usageError(`${key} must be a string (got ${JSON.stringify(raw)})`);
    value = value.trim();
  } else if (spec.type === 'enum') {
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      throw usageError(`${key} must be one of ${spec.values.join(', ')} (got ${JSON.stringify(raw)})`);
    }
  }
  return spec.validate ? spec.validate(value) : value;
}

export function loadConfigFile(file, { root = path.dirname(file) } = {}) {
  let doc;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { exists: false, values: {}, errors: [] };
    if (!assertNoSymlinkAncestors(canonicalPath(root), path.relative(path.resolve(root), path.resolve(file)))) throw new Error('configuration source is unsafe or symlinked');
    const text = readFileNoFollow(file, { root, maxBytes: 1024 * 1024 });
    if (text === null) throw new Error('configuration source is unreadable, nonregular or larger than 1 MiB');
    doc = YAML.parse(text, { maxAliasCount: 50 });
  } catch (error) {
    return { exists: true, values: {}, errors: [`${file}: ${error.message}`] };
  }
  if (doc === null || doc === undefined) return { exists: true, values: {}, errors: [] };
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    return { exists: true, values: {}, errors: [`${file}: expected a YAML mapping`] };
  }

  const errors = [];
  const values = {};
  const settings = doc.config && typeof doc.config === 'object' && !Array.isArray(doc.config) ? doc.config : doc;
  for (const [key, raw] of Object.entries(settings)) {
    if (key === 'version') continue;
    if (!Object.hasOwn(CONFIG_SCHEMA, key)) {
      errors.push(`${file}: unknown key ${key}`);
      continue;
    }
    try {
      values[key] = coerceValue(key, raw);
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  return { exists: true, values, errors };
}

export function resolveConfig({ copilotHome, workspace, projectTrusted = true, home } = {}) {
  const userFile = configPathFor('user', { copilotHome, workspace });
  let projectFile;
  const user = loadConfigFile(userFile, { root: copilotHome });
  let project;
  if (!workspace) {
    projectFile = null;
    project = { exists: false, values: {}, errors: [] };
  } else {
    try {
      const authority = projectAuthorityFile(workspace, 'config.yaml', { home });
      projectFile = authority.path;
      project = loadConfigFile(projectFile, { root: authority.root });
    } catch (error) {
      project = { exists: true, values: {}, errors: [error.message] };
    }
  }

  const values = {};
  const provenance = {};
  const extraErrors = [];
  for (const key of CONFIG_KEYS) {
    const spec = CONFIG_SCHEMA[key];
    let value = spec.default;
    let source = 'default';
    let file = null;
    let note;

    if (key in user.values) {
      value = user.values[key];
      source = 'user';
      file = userFile;
    } else if (key === 'ae.home') {
      try {
        const configured = readConfiguredGlobalHome();
        if (configured) {
          value = configured;
          source = 'user';
          file = globalHomeConfigPath();
        }
      } catch (error) {
        extraErrors.push(error.message);
      }
    }

    const projectSets = key in project.values;
    if (projectSets && !projectTrusted) {
      // Parsed and shown, never applied — see the module note on trust.
      note = 'ignored: project is not trusted';
    } else if (projectSets) {
      const projectValue = project.values[key];
      if (spec.merge === 'user') {
        note = 'ignored: this key is user-scoped';
      } else if (spec.merge === 'restrictive') {
        const restricted = spec.restrict(value, projectValue);
        if (restricted !== value) {
          value = restricted;
          source = 'project';
          file = projectFile;
        } else if (restricted !== projectValue) {
          note = source === 'default'
            ? 'project asked for a less restrictive value than the default; the default wins'
            : 'project asked for a less restrictive value; the user scope wins';
        }
      } else if (spec.merge === 'union') {
        const merged = [...new Set([...(Array.isArray(value) ? value : []), ...projectValue])].sort();
        value = merged;
        source = source === 'default' ? 'project' : 'user+project';
        file = projectFile;
      } else {
        value = projectValue;
        source = 'project';
        file = projectFile;
      }
    }

    values[key] = spec.type === 'list' && Array.isArray(value)
      ? (spec.ordered ? [...new Set(value)] : [...new Set(value)].sort())
      : value;
    provenance[key] = { source, file, ...(note ? { note } : {}) };
  }

  return {
    values,
    provenance,
    errors: [...user.errors, ...project.errors, ...extraErrors],
    files: {
      user: { path: userFile, exists: user.exists },
      project: { path: projectFile, exists: project.exists, trusted: projectTrusted },
    },
  };
}

export function setConfigValue({ scope, key, value, copilotHome, workspace, home }) {
  if (!SCOPES.includes(scope)) {
    throw usageError(`unknown scope: ${scope}`, `scope must be one of: ${SCOPES.join(', ')}`);
  }
  if (CONFIG_SCHEMA[key]?.merge === 'user' && scope === 'project') {
    throw usageError(`${key} is user-scoped`, 'use --scope user');
  }
  const coerced = coerceValue(key, value);
  const file = configPathFor(scope, { copilotHome, workspace, home });
  const existing = loadConfigFile(file, { root: scope === 'user' ? copilotHome : projectAuthorityFile(workspace, 'config.yaml', { home }).root });
  if (existing.errors.length && existing.exists) {
    throw Object.assign(new Error(`refusing to write over a config with errors: ${existing.errors[0]}`), {
      code: 'E_TARGET',
      exit: 1,
      hint: 'fix the file by hand, or run `ae config validate` to see every error',
    });
  }

  const merged = { version: CONFIG_SCHEMA_VERSION, ...existing.values, [key]: coerced };
  const root = scope === 'user' ? copilotHome : projectAuthorityFile(workspace, 'config.yaml', { home }).root;
  const rel = path.relative(root, file);
  const written = writeFileContained(root, rel, YAML.stringify(merged));
  if (!written) {
    throw Object.assign(new Error(`could not write ${file}`), {
      code: 'E_TARGET',
      exit: 1,
      hint: 'the path is not writable, or an ancestor is a symlink out of the scope root',
    });
  }
  if (scope === 'user' && key === 'ae.home') {
    if (coerced) writeConfiguredGlobalHome(coerced);
    else clearConfiguredGlobalHome();
  }
  return { file: written, key, value: coerced, scope };
}

export function unsetConfigValue({ scope, keys, copilotHome, workspace, home }) {
  if (!SCOPES.includes(scope)) {
    throw usageError(`unknown scope: ${scope}`, `scope must be one of: ${SCOPES.join(', ')}`);
  }
  const named = Array.isArray(keys) ? keys : [keys];
  for (const key of named) {
    if (!Object.hasOwn(CONFIG_SCHEMA, key)) {
      throw usageError(`unknown config key: ${key}`, `known keys: ${CONFIG_KEYS.join(', ')}`);
    }
    if (CONFIG_SCHEMA[key]?.merge === 'user' && scope === 'project') {
      throw usageError(`${key} is user-scoped`, 'use --scope user');
    }
  }
  let clearedPointer = false;
  if (scope === 'user' && named.includes('ae.home')) {
    clearedPointer = clearConfiguredGlobalHome().removed;
  }
  const file = configPathFor(scope, { copilotHome, workspace, home });
  const existing = loadConfigFile(file, { root: scope === 'user' ? copilotHome : projectAuthorityFile(workspace, 'config.yaml', { home }).root });
  if (!existing.exists) return { file, keys: named, scope, removed: clearedPointer ? ['ae.home'] : [] };
  if (existing.errors.length) {
    throw Object.assign(new Error(`refusing to write over a config with errors: ${existing.errors[0]}`), {
      code: 'E_TARGET',
      exit: 1,
      hint: 'fix the file by hand, or run `ae config validate` to see every error',
    });
  }
  const removed = named.filter((key) => key in existing.values);
  if (!removed.length) return { file, keys: named, scope, removed: clearedPointer ? ['ae.home'] : [] };
  const remaining = { ...existing.values };
  for (const key of removed) delete remaining[key];
  const root = scope === 'user' ? copilotHome : projectAuthorityFile(workspace, 'config.yaml', { home }).root;
  const written = writeFileContained(root, path.relative(root, file), YAML.stringify({ version: CONFIG_SCHEMA_VERSION, ...remaining }));
  if (!written) {
    throw Object.assign(new Error(`could not write ${file}`), {
      code: 'E_TARGET',
      exit: 1,
      hint: 'the path is not writable, or an ancestor is a symlink out of the scope root',
    });
  }
  if (clearedPointer && !removed.includes('ae.home')) removed.push('ae.home');
  return { file: written, keys: named, scope, removed };
}
