import path from 'node:path';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  executeApiCall,
  getConnection,
  listConnections,
  registerConnection,
  removeConnection,
  saveApiNote,
} from './api-connections.mjs';
import { parseFlags } from './flags.mjs';
import { readBoundedInput } from './fs-safe.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { positionalsOf, verbOf } from './positionals.mjs';
import { redactedJson } from './redact.mjs';
import { createSecretStore } from './secret-store.mjs';
import { createStyle, EXIT, keyWidthFor } from './style.mjs';

const ui = createStyle({ argv: process.argv.slice(2) });

export const API_VERBS = Object.freeze(['list', 'show', 'register', 'remove', 'secret', 'call', 'save']);
export const SECRET_ACTIONS = Object.freeze(['set', 'check', 'delete']);

const API_VALUE_FLAGS = new Set([
  '--scope', '--url', '--auth', '--credential-ref', '--auth-header', '--username',
  '--allow-host', '--allow-method', '--header', '--ca-cert', '--description',
  '--endpoint', '--notes', '--method', '--query', '--body', '--file',
  '--max-bytes', '--timeout', '--save-note', '--title',
  '--workspace', '--copilot-home', '--skills-home', '--ae-home', '--harness-home',
  '--output',
]);

const FORBIDDEN_SECRET_CLI_FLAGS = new Set(['--secret', '--token', '--password', '--api-key', '--apikey']);

function usageError(message, hint) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function scanApiArgv(argv) {
  const boundary = argv.indexOf('--');
  const scan = boundary === -1 ? argv : argv.slice(0, boundary);
  const single = {};
  const multi = {
    allowHost: [],
    allowMethod: [],
    header: [],
    endpoint: [],
    query: [],
  };
  let allowMutate = false;
  let allowInsecureHttp = false;

  const pushMulti = (key, raw) => {
    if (key === '--allow-host') multi.allowHost.push(raw);
    else if (key === '--allow-method') multi.allowMethod.push(raw);
    else if (key === '--header') multi.header.push(raw);
    else if (key === '--endpoint') multi.endpoint.push(raw);
    else if (key === '--query') multi.query.push(raw);
  };

  for (let i = 0; i < scan.length; i++) {
    const token = scan[i];
    if (typeof token !== 'string' || !token.startsWith('-') || token === '-') continue;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);

    if (FORBIDDEN_SECRET_CLI_FLAGS.has(name)) {
      throw usageError(
        `passing secrets via ${name} is forbidden`,
        'pipe the token over stdin to "ae api secret set <name>" so it never enters argv or shell history',
      );
    }

    if (name === '--allow-mutate') {
      allowMutate = true;
      continue;
    }
    if (name === '--allow-insecure-http') {
      allowInsecureHttp = true;
      continue;
    }

    if (API_VALUE_FLAGS.has(name)) {
      let value;
      if (eq !== -1) {
        value = token.slice(eq + 1);
      } else {
        const next = scan[i + 1];
        if (next === undefined || next === '--') {
          throw usageError(`missing value for ${name}`, `provide a value after ${name}`);
        }
        value = next;
        i += 1;
      }
      if (['--allow-host', '--allow-method', '--header', '--endpoint', '--query'].includes(name)) {
        pushMulti(name, value);
      } else {
        single[name] = value;
      }
    }
  }

  return {
    scope: single['--scope'] || 'user',
    url: single['--url'] || null,
    auth: single['--auth'] || null,
    credentialRef: single['--credential-ref'] || null,
    authHeader: single['--auth-header'] || null,
    username: single['--username'] || null,
    caCertPath: single['--ca-cert'] || null,
    description: single['--description'] || '',
    notes: single['--notes'] || '',
    method: single['--method'] || 'GET',
    body: single['--body'] ?? null,
    bodyFile: single['--file'] || null,
    maxBytes: single['--max-bytes'] ? Number(single['--max-bytes']) : DEFAULT_MAX_BYTES,
    timeoutMs: single['--timeout'] ? Number(single['--timeout']) : DEFAULT_TIMEOUT_MS,
    saveNote: single['--save-note'] || null,
    title: single['--title'] || null,
    allowHosts: multi.allowHost,
    allowMethods: multi.allowMethod,
    headers: multi.header,
    endpoints: multi.endpoint,
    query: multi.query,
    allowMutate,
    allowInsecureHttp,
  };
}

function resolveBodyInput(apiFlags, ctx = {}) {
  if (apiFlags.body !== null) return apiFlags.body;
  if (apiFlags.bodyFile === '-') {
    if (typeof ctx.stdinText === 'string') return ctx.stdinText;
    const raw = readBoundedInput(0, { maxBytes: 1024 * 1024 });
    if (raw === null) throw usageError('failed to read request body from stdin', 'ensure stdin is <= 1 MiB');
    return raw;
  }
  return null;
}

export function apiExitFor(result) {
  if (!result) return EXIT.error;
  if (result.ok === false) return result.exit || EXIT.error;
  return EXIT.ok;
}

export async function apiResultOf(argv, ctx = {}) {
  const flags = parseFlags(argv);
  const apiFlags = scanApiArgv(argv);
  const positionals = positionalsOf(argv, { limit: 6 });
  const verb = verbOf(argv, API_VERBS, { fallback: 'list' });
  if (!API_VERBS.includes(verb)) {
    throw usageError(`unknown api verb: ${verb}`, `one of ${API_VERBS.join(', ')}`);
  }

  const common = {
    scope: apiFlags.scope,
    workspace: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
    copilotHome: resolveCopilotHome(flags.copilotHome),
    home: flags.harnessHome || flags.home || undefined,
    blinkHome: ctx.blinkHome,
    blinkBin: ctx.blinkBin,
    notebook: ctx.notebook,
    workspacePort: ctx.workspacePort,
  };
  const secretStore = ctx.secretStore || createSecretStore({ home: common.home });

  if (verb === 'list') {
    const connections = listConnections(common);
    return { ok: true, verb, scope: common.scope, count: connections.length, connections };
  }

  if (verb === 'show') {
    const name = positionals[1];
    if (!name) throw usageError('missing connection name', 'usage: ae api show <name>');
    const profile = getConnection(name, common);
    if (!profile) {
      throw Object.assign(new Error(`API connection "${name}" not found`), {
        code: 'E_NOT_FOUND',
        exit: EXIT.notFound,
        hint: `run "ae api register ${name} --url <https-url>"`,
      });
    }
    const secretCheck = profile.auth?.credentialRef ? secretStore.checkSecret(profile.auth.credentialRef) : { ok: true, available: false, backend: 'none' };
    return { ok: true, verb, scope: common.scope, profile, secret: secretCheck };
  }

  if (verb === 'register') {
    const name = positionals[1];
    if (!name || !apiFlags.url) {
      throw usageError('register requires <name> and --url <https-url>', 'example: ae api register confluence --url https://confluence.internal/rest/api --auth bearer');
    }
    return {
      verb,
      ...registerConnection({
        name,
        baseUrl: apiFlags.url,
        allowedHosts: apiFlags.allowHosts,
        allowedMethods: apiFlags.allowMethods.length ? apiFlags.allowMethods : undefined,
        allowInsecureHttp: apiFlags.allowInsecureHttp,
        auth: {
          scheme: apiFlags.auth || (apiFlags.credentialRef ? 'bearer' : 'none'),
          credentialRef: apiFlags.credentialRef || undefined,
          header: apiFlags.authHeader || undefined,
          username: apiFlags.username || undefined,
        },
        caCertPath: apiFlags.caCertPath,
        headers: apiFlags.headers,
        description: apiFlags.description,
        endpoints: apiFlags.endpoints,
        notes: apiFlags.notes,
      }, common),
    };
  }

  if (verb === 'remove') {
    const name = positionals[1];
    if (!name) throw usageError('missing connection name', 'usage: ae api remove <name>');
    return { verb, ...removeConnection(name, common) };
  }

  if (verb === 'secret') {
    const action = positionals[1];
    const name = positionals[2];
    if (!SECRET_ACTIONS.includes(action) || !name) {
      throw usageError('secret requires <set|check|delete> <name>', 'example: printf "%s" "$TOKEN" | ae api secret set confluence');
    }
    const profile = getConnection(name, common);
    const ref = apiFlags.credentialRef || profile?.auth?.credentialRef || `keychain:ae-api/${name}`;
    if (action === 'set') {
      let secretValue;
      if (typeof ctx.stdinSecret === 'string') {
        secretValue = ctx.stdinSecret.replace(/\r?\n$/, '');
      } else {
        const raw = readBoundedInput(0, { maxBytes: 16_384 });
        if (raw === null) throw usageError('failed to read secret from stdin', 'pipe the token over stdin (<= 16 KiB)');
        secretValue = raw.replace(/\r?\n$/, '');
      }
      if (!secretValue) throw usageError('empty secret on stdin', 'pipe a non-empty token to "ae api secret set <name>"');
      return { ok: true, verb, action, name, ...secretStore.setSecret(ref, secretValue) };
    }
    if (action === 'check') {
      return { verb, action, name, ...secretStore.checkSecret(ref) };
    }
    return { ok: true, verb, action, name, ...secretStore.deleteSecret(ref) };
  }

  if (verb === 'call') {
    const name = positionals[1];
    const targetPath = positionals[2] || '/';
    if (!name) throw usageError('call requires <name> [path]', 'usage: ae api call <name> <path> [--method GET]');
    const body = resolveBodyInput(apiFlags, ctx);
    const result = await executeApiCall({
      name,
      targetPath,
      method: apiFlags.method,
      query: apiFlags.query,
      headers: apiFlags.headers,
      body,
      allowMutate: apiFlags.allowMutate,
      maxBytes: apiFlags.maxBytes,
      timeoutMs: apiFlags.timeoutMs,
      saveNote: apiFlags.saveNote,
      saveTitle: apiFlags.title,
      ...common,
      secretStore,
      ...(ctx.transport ? { transport: ctx.transport } : {}),
    });
    return { verb, ...result };
  }

  if (verb === 'save') {
    const service = positionals[1];
    const slug = positionals[2];
    if (!service || !slug) {
      throw usageError('save requires <name> <slug>', 'usage: ae api save <name> <slug> --body "<markdown>"');
    }
    const content = resolveBodyInput(apiFlags, ctx);
    if (!content) throw usageError('save requires --body <text> or --file -', 'provide content to store in Blink');
    return {
      verb,
      ...saveApiNote({
        service,
        slug,
        title: apiFlags.title || `${service}: ${slug}`,
        sourceUrl: apiFlags.url || undefined,
        content,
        ...common,
      }),
    };
  }

  throw usageError(`unhandled api verb: ${verb}`);
}

export async function cmdApi(argv, ctx = {}) {
  const flags = parseFlags(argv);
  const result = await apiResultOf(argv, ctx);

  if (flags.json) {
    console.log(redactedJson(result, { pretty: flags.verbose }));
    return apiExitFor(result);
  }

  if (result.verb === 'list') {
    if (!result.connections.length) {
      console.log(ui.paint('muted', 'No API connections registered. Use: ae api register <name> --url <https-url>'));
      return EXIT.ok;
    }
    const kw = keyWidthFor(result.connections.map((c) => c.name));
    for (const c of result.connections) {
      console.log(ui.line({ state: 'ok', key: c.name, value: `${c.baseUrl} (${c.auth?.scheme || 'none'})`, keyWidth: kw }));
    }
    return EXIT.ok;
  }

  if (result.verb === 'call') {
    console.log(ui.line({ state: result.httpOk ? 'ok' : 'warn', key: `${result.method} ${result.status}`, value: result.url }));
    console.log(ui.paint('muted', `  ${result.untrustedWarning}`));
    if (result.body) console.log(result.body);
    return EXIT.ok;
  }

  console.log(redactedJson(result, { pretty: true }));
  return apiExitFor(result);
}
