import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFlags } from './flags.mjs';
import { isValueFlag } from './positionals.mjs';
import { resolveCopilotHome, harnessGlobalHome, isImplicitNonWorkspaceCwd } from './paths.mjs';
import { isProjectTrusted } from './trust.mjs';
import { readFileNoFollow } from './fs-safe.mjs';
import { readLock } from './lock.mjs';
import { getCorpusRoot } from './assets.mjs';
import { refreshCopilotHookBinding } from './sync.mjs';
import { installGlobalHarnessShim } from './global-bin.mjs';
import { configuredVSCodeSettingsPaths, preserveVSCodeHomes, configureVSCodeSettings } from './vscode-settings.mjs';
import { upgradeHostResultOf } from './hosts/command.mjs';
import { createStyle, keyWidthFor, EXIT } from './style.mjs';
import { redactedJson } from './redact.mjs';
import {
  CONFIG_KEYS,
  CONFIG_SCHEMA,
  SCOPES,
  configPathFor,
  resolveConfig,
  setConfigValue,
  unsetConfigValue,
} from './config.mjs';

const ui = createStyle({ argv: process.argv.slice(2) });

export const CONFIG_VERBS = Object.freeze(['show', 'get', 'set', 'unset', 'validate']);

function usageError(message, hint) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function notFoundError(message, hint) {
  return Object.assign(new Error(message), { code: 'E_NOT_FOUND', exit: EXIT.notFound, hint });
}

function readValueFlag(argv, name) {
  const boundary = argv.indexOf('--');
  const scan = boundary === -1 ? argv : argv.slice(0, boundary);
  const eq = scan.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = scan.indexOf(name);
  if (i === -1) return null;
  const next = scan[i + 1];
  return next === undefined || next.startsWith('--') ? '' : next;
}

/**
 * Normalize set-style positionals so humans can type frontier-style sugar:
 *   set agent.enabled false
 *   set agent.enabled=false
 *   set agent.enabled = false
 * Without collapsing unrelated positionals (get still takes one key only).
 */
export function normalizeConfigPositionals(positionals, { verb }) {
  const out = [...positionals];
  if (verb !== 'set' && out[0] !== 'set') return out;

  // After verb: ["set", "agent.enabled=false"] or ["set", "agent.enabled", "=", "false"]
  const verbIdx = out[0] === 'set' ? 0 : -1;
  const start = verbIdx === 0 ? 1 : 0;
  if (out.length <= start) return out;

  const head = out[start];
  if (typeof head === 'string' && head.includes('=') && !head.startsWith('=')) {
    const eq = head.indexOf('=');
    const key = head.slice(0, eq);
    const value = head.slice(eq + 1);
    if (key) {
      const rest = out.slice(start + 1);
      return verbIdx === 0 ? ['set', key, value, ...rest] : [key, value, ...rest];
    }
  }

  // ["set", "agent.enabled", "=", "false"] or ["set", "agent.enabled", "="]
  if (out[start + 1] === '=') {
    const key = out[start];
    const value = out[start + 2] ?? null;
    const rest = out.slice(start + 3);
    if (verbIdx === 0) return value === null ? ['set', key] : ['set', key, value, ...rest];
    return value === null ? [key] : [key, value, ...rest];
  }

  return out;
}

function context(argv) {
  const flags = parseFlags(argv);
  const rawPositionals = [];
  for (let i = 0; i < argv.length && rawPositionals.length < 5; i += 1) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('-') && a !== '-' && !/^-\d/.test(a)) {
      if (isValueFlag(a) && argv[i + 1] !== undefined && argv[i + 1] !== '--') i += 1;
      continue;
    }
    rawPositionals.push(a);
  }
  const verb = rawPositionals[0] ?? null;
  const positionals = normalizeConfigPositionals(rawPositionals, { verb });
  const scope = readValueFlag(argv, '--scope');
  const modifyingGlobalAeHome = ['set', 'unset'].includes(positionals[0]) && positionals[1] === 'ae.home' && (!scope || scope === 'user');
  let home;
  try {
    home = flags.harnessHome || harnessGlobalHome();
  } catch (error) {
    if (!modifyingGlobalAeHome) throw error;
    home = null;
  }
  return {
    flags,
    scope,
    verb: positionals[0] ?? null,
    key: positionals[1] ?? null,
    value: positionals[2] ?? null,
    workspace: path.resolve(flags.workspace),
    workspaceExplicit: flags.workspaceExplicit,
    copilotHome: resolveCopilotHome(flags.copilotHome),
    home,
  };
}

function refreshInstalledHostsForGlobalHome({ targetHome, copilotHome }) {
  const refreshed = [];
  for (const host of ['claude-code', 'codex', 'cursor']) {
    const defaultConfig = path.join(os.homedir(), host === 'claude-code' ? '.claude' : `.${host}`);
    const manifestPath = path.join(defaultConfig, '.ae-host.json');
    const stat = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const raw = readFileNoFollow(manifestPath, { root: defaultConfig, maxBytes: 1024 * 1024 });
    if (raw === null) continue;
    let manifest;
    try { manifest = JSON.parse(raw); } catch { continue; }
    if (manifest?.schema !== 1 || manifest.host !== host) continue;
    const upgradeArgv = ['--host', host, '--config-home', defaultConfig, '--ae-home', targetHome];
    if (typeof manifest.skillsHome === 'string' && path.isAbsolute(manifest.skillsHome)) {
      upgradeArgv.push('--skills-home', manifest.skillsHome);
    }
    try {
      const res = upgradeHostResultOf(upgradeArgv);
      const status = res.integration?.status || res.status || 'ok';
      const exitCode = res.exitCode ?? res.integration?.exitCode ?? 0;
      const reason = res.integration?.reason || res.reason;
      refreshed.push({
        host,
        status,
        ...(exitCode ? { exitCode } : {}),
        ...(reason ? { reason } : {}),
      });
    } catch (error) {
      refreshed.push({ host, status: 'failed', exitCode: 1, reason: error.message });
    }
  }

  let lock = null;
  try {
    lock = readLock(copilotHome, { strict: true });
  } catch (error) {
    refreshed.push({ host: 'copilot', status: 'failed', exitCode: 1, reason: error.message });
  }
  if (lock) {
    try {
      installGlobalHarnessShim(copilotHome, { harnessHome: targetHome, dryRun: false }, () => {});
      refreshCopilotHookBinding(getCorpusRoot(), copilotHome, { harnessHome: targetHome });
      const vscodePaths = configuredVSCodeSettingsPaths({ copilotHome });
      if (vscodePaths.length) {
        const vsFlags = { copilotHome, harnessHome: targetHome, dryRun: false };
        preserveVSCodeHomes(vsFlags, copilotHome, vscodePaths);
        configureVSCodeSettings(vsFlags, () => {}, { settingsPaths: vscodePaths });
      }
      refreshed.push({
        host: 'copilot',
        status: 'ok',
        ...(vscodePaths.length ? { vscodeProfiles: vscodePaths.length } : {}),
      });
    } catch (error) {
      refreshed.push({ host: 'copilot', status: 'failed', exitCode: 1, reason: error.message });
    }
  }
  return refreshed;
}

export async function configResultOf(argv, ctx = {}) {
  const { verb, key, value, scope: rawScope, workspace, workspaceExplicit, copilotHome, home } = context(argv);
  if (!verb) throw usageError('config requires a verb', `ae config <${CONFIG_VERBS.join('|')}>`);
  if (!CONFIG_VERBS.includes(verb)) {
    throw usageError(`unknown config verb: ${verb}`, `one of ${CONFIG_VERBS.join(', ')}`);
  }

  const skipWorkspace = !workspaceExplicit && isImplicitNonWorkspaceCwd(workspace, home);
  const effectiveWorkspace = skipWorkspace ? null : workspace;
  const projectTrusted = skipWorkspace || !home ? false : isProjectTrusted({ workspace, copilotHome, home });
  const resolved = resolveConfig({ copilotHome, workspace: effectiveWorkspace, projectTrusted, home });

  if (verb === 'show') {
    return {
      schema: 1,
      verb,
            status: resolved.errors.length ? 'failed' : 'ok',
      files: resolved.files,
      settings: CONFIG_KEYS.map((k) => ({
        key: k,
        value: resolved.values[k],
        default: CONFIG_SCHEMA[k].default,
        description: CONFIG_SCHEMA[k].description,
        ...resolved.provenance[k],
      })),
      errors: resolved.errors,
    };
  }

  if (verb === 'validate') {
    return {
      schema: 1,
      verb,
      status: resolved.errors.length ? 'failed' : 'ok',
      files: resolved.files,
      valid: resolved.errors.length === 0,
      errors: resolved.errors,
    };
  }

  if (!key) throw usageError(`config ${verb} requires a key`, `known keys: ${CONFIG_KEYS.join(', ')}`);
  if (!(key in CONFIG_SCHEMA)) {
    throw notFoundError(`unknown config key: ${key}`, `known keys: ${CONFIG_KEYS.join(', ')}`);
  }

  if (verb === 'get') {
    return {
      schema: 1,
      verb,
      key,
      value: resolved.values[key],
      default: CONFIG_SCHEMA[key].default,
      ...resolved.provenance[key],
    };
  }

  if (verb === 'unset') {
    const scopeDefaulted = !rawScope;
    const scope = rawScope || 'user';
    if (!SCOPES.includes(scope)) {
      throw usageError(
        `unknown scope: ${scope}`,
        `--scope ${SCOPES.join(' or --scope ')}  (not session)`,
      );
    }
    const result = unsetConfigValue({ scope, keys: [key], copilotHome, workspace, home });
    let refreshedHosts = [];
    let resolvedHomeAfter = home;
    if (scope === 'user' && key === 'ae.home') {
      try {
        resolvedHomeAfter = harnessGlobalHome();
      } catch {
        resolvedHomeAfter = null;
      }
      if (resolvedHomeAfter) {
        refreshedHosts = refreshInstalledHostsForGlobalHome({ targetHome: resolvedHomeAfter, copilotHome });
      }
    }
    const trustedAfter = scope === 'project' || (!skipWorkspace && resolvedHomeAfter)
      ? isProjectTrusted({ workspace, copilotHome, home: resolvedHomeAfter })
      : false;
    const after = resolveConfig({
      copilotHome,
      workspace: scope === 'project' ? workspace : effectiveWorkspace,
      projectTrusted: trustedAfter,
      home: resolvedHomeAfter,
    });
    return {
      schema: 1,
      verb,
      key,
      scope,
      scopeDefaulted,
      removed: result.removed,
      file: result.file,
      value: after.values[key],
      ...after.provenance[key],
      ...(refreshedHosts.length ? { refreshedHosts } : {}),
    };
  }

  // `set`.
  if (value === null || value === '') {
    throw usageError(
      `config set requires a value`,
      `config set ${key} <value>   (scope defaults to user; use --scope project for the repo)`,
    );
  }
  // Default scope is user — matches frontier TUIs (Claude/Codex settings land
  // in user scope unless project is explicit). Project still requires --scope.
  const scopeDefaulted = !rawScope;
  const scope = rawScope || 'user';
  if (!SCOPES.includes(scope)) {
    throw usageError(
      `unknown scope: ${scope}`,
      `--scope ${SCOPES.join(' or --scope ')}  (not session)`,
    );
  }

  const written = setConfigValue({ scope, key, value, copilotHome, workspace, home });
  let refreshedHosts = [];
  let resolvedHomeAfter = home;
  if (scope === 'user' && key === 'ae.home') {
    resolvedHomeAfter = written.value || null;
    if (resolvedHomeAfter) {
      refreshedHosts = refreshInstalledHostsForGlobalHome({ targetHome: resolvedHomeAfter, copilotHome });
    }
  }
  const trustedAfter = scope === 'project' || (!skipWorkspace && resolvedHomeAfter)
    ? isProjectTrusted({ workspace, copilotHome, home: resolvedHomeAfter })
    : false;
  const after = resolveConfig({
    copilotHome,
    workspace: scope === 'project' ? workspace : effectiveWorkspace,
    projectTrusted: trustedAfter,
    home: resolvedHomeAfter,
  });
  return {
    schema: 1,
    verb,
    key,
    scope,
    scopeDefaulted,
    written: written.value,
    file: written.file,
    value: after.values[key],
    ...after.provenance[key],
    effectiveChanged: configValuesEqual(after.values[key], written.value),
    ...(scope === 'project' && !trustedAfter ? { trustNowStale: true } : {}),
    ...(refreshedHosts.length ? { refreshedHosts } : {}),
  };
}

/** Scalar === ; arrays compare by joined form so list keys do not false-warn. */
function configValuesEqual(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    const as = Array.isArray(a) ? a.map(String).join(',') : String(a ?? '');
    const bs = Array.isArray(b) ? b.map(String).join(',') : String(b ?? '');
    return as === bs;
  }
  return a === b;
}

function renderShow(result) {
  const keyWidth = keyWidthFor(['config', ...CONFIG_KEYS]);
  console.log(ui.line({ key: 'config', value: `${result.settings.length} keys`, note: `user: ${result.files.user.exists ? 'set' : 'unset'} · project: ${result.files.project.exists ? 'set' : 'unset'}`, keyWidth }));
  for (const s of result.settings) {
    const note = [s.source, s.note].filter(Boolean).join(' · ');
    console.log(ui.line({
      state: s.source === 'default' ? 'muted' : 'ok',
      key: s.key,
      value: Array.isArray(s.value) ? (s.value.length ? s.value.join(',') : '(empty)') : String(s.value),
      note,
      keyWidth,
    }));
  }
  for (const error of result.errors) console.log(ui.line({ state: 'error', key: 'error', value: error, keyWidth }));
}

export async function cmdConfig(argv, ctx = {}) {
  const { flags } = context(argv);
  const result = await configResultOf(argv, ctx);

  if (flags.json) {
    console.log(redactedJson(result, { pretty: flags.verbose }));
  } else if (result.verb === 'show') {
    renderShow(result);
  } else if (result.verb === 'validate') {
    const keyWidth = keyWidthFor(['config', 'errors']);
    console.log(ui.line({ state: result.valid ? 'ok' : 'error', key: 'config', value: result.valid ? 'valid' : 'invalid', keyWidth }));
    for (const error of result.errors) console.log(ui.line({ state: 'error', key: 'error', value: error, keyWidth }));
  } else if (result.verb === 'get') {
    const keyWidth = keyWidthFor([result.key, 'source']);
    console.log(ui.line({ key: result.key, value: Array.isArray(result.value) ? result.value.join(',') : String(result.value), note: [result.source, result.note].filter(Boolean).join(' · '), keyWidth }));
  } else if (result.verb === 'unset') {
    const scopeNote = result.scopeDefaulted ? `${result.scope} (default)` : result.scope;
    const keyWidth = keyWidthFor(['unset', 'file', 'hosts']);
    const removed = result.removed?.includes(result.key);
    console.log(ui.line({
      state: removed ? 'ok' : 'muted',
      key: 'unset',
      value: removed ? result.key : `${result.key} (not set)`,
      note: scopeNote,
      keyWidth,
    }));
    console.log(ui.line({ key: 'file', value: result.file, keyWidth }));
    renderRefreshedHosts(result.refreshedHosts, keyWidth);
  } else {
    // Compact product lines — avoid a sparse 4-row key dump that fills a wide
    // tinted block with empty columns on the session ledger.
    const written = Array.isArray(result.written) ? result.written.join(',') : String(result.written);
    const effective = Array.isArray(result.value) ? result.value.join(',') : String(result.value);
    const scopeNote = result.scopeDefaulted ? `${result.scope} (default)` : result.scope;
    const keyWidth = keyWidthFor(['set', 'file', 'hosts']);
    console.log(ui.line({
      state: 'ok',
      key: 'set',
      value: `${result.key} = ${written}`,
      note: scopeNote,
      keyWidth,
    }));
    console.log(ui.line({ key: 'file', value: result.file, keyWidth }));
    if (!result.effectiveChanged) {
      console.log(ui.line({
        state: 'warn',
        key: 'effective',
        value: effective,
        note: [result.source, result.note, 'not effective'].filter(Boolean).join(' · '),
        keyWidth: keyWidthFor(['set', 'file', 'effective', 'hosts']),
      }));
    }
    renderRefreshedHosts(result.refreshedHosts, keyWidth);
  }

  // One rule, shared with the lane path through the registry's `exitOf`.
  return configExitFor(result);
}

function renderRefreshedHosts(refreshedHosts, keyWidth) {
  if (!refreshedHosts?.length) return;
  const ok = refreshedHosts.filter((item) => item.status === 'ok').map((item) => item.host);
  const failed = refreshedHosts.filter((item) => item.status !== 'ok');
  if (ok.length) {
    console.log(ui.line({
      state: 'ok',
      key: 'hosts',
      value: `refreshed ${ok.join(', ')}`,
      note: 'reload editor windows',
      keyWidth,
    }));
  }
  for (const item of failed) {
    console.log(ui.line({
      state: 'warn',
      key: 'hosts',
      value: `${item.host}: ${item.status}${item.reason ? ` (${item.reason})` : ''}`,
      keyWidth,
    }));
  }
}

export function configExitFor(result) {
  if (result?.verb === 'validate') return result.valid ? EXIT.ok : 1;
  if (result?.verb === 'show') return result.errors?.length ? 1 : EXIT.ok;
  return EXIT.ok;
}

export { configPathFor };
