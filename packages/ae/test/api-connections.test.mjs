import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  executeApiCall,
  getConnection,
  listConnections,
  registerConnection,
  removeConnection,
  saveApiNote,
  validateConnectionProfile,
} from '../lib/api-connections.mjs';
import { apiResultOf } from '../lib/api-cmd.mjs';
import { createSecretStore, parseCredentialRef, scrubSecretFromText } from '../lib/secret-store.mjs';
import { scanStringsForSecrets } from '../lib/workspace-port.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binPath = path.join(packageRoot, 'bin', 'ae.mjs');

function tempEnv(t, prefix = 'ae-api-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'repo');
  const home = path.join(root, 'ae-home');
  const copilotHome = path.join(root, 'copilot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(copilotHome, { recursive: true });
  return { root, ws, home, copilotHome };
}

function createFakeWorkspacePort(notebook = 'ae/integrations') {
  const pages = new Map();
  let revSeq = 0;
  return {
    configured: true,
    notebook,
    pages,
    getDocument({ target, allowMissing = false } = {}) {
      const hit = pages.get(target);
      if (!hit) {
        if (allowMissing) return null;
        throw Object.assign(new Error(`missing ${target}`), { code: 'E_NOT_FOUND' });
      }
      return hit;
    },
    listDocuments({ prefix = '' } = {}) {
      return {
        results: [...pages.values()].filter((p) => !prefix || p.rel_path.startsWith(prefix)),
        contentTrust: 'untrusted',
      };
    },
    putDocument({ relPath, content, expectRev }) {
      const scan = scanStringsForSecrets([content]);
      if (!scan.ok) return scan;
      const existing = pages.get(relPath);
      if (expectRev === 'none' && existing) {
        throw Object.assign(new Error('already exists'), { code: 'E_CONFLICT' });
      }
      if (expectRev && expectRev !== 'none' && existing?.rev !== expectRev) {
        throw Object.assign(new Error('rev mismatch'), { code: 'E_CONFLICT' });
      }
      revSeq += 1;
      const rev = `rev-${String(revSeq).padStart(4, '0')}`;
      const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
      const frontmatter = {};
      if (match) {
        for (const line of match[1].split('\n')) {
          const idx = line.indexOf(':');
          if (idx > 0 && !line.startsWith(' ')) {
            const k = line.slice(0, idx).trim();
            const v = line.slice(idx + 1).trim();
            if (v) frontmatter[k] = v.replace(/^['"]|['"]$/g, '');
          }
        }
      }
      pages.set(relPath, {
        rel_path: relPath,
        rev,
        raw: content,
        frontmatter,
        body: match ? match[2] : content,
      });
      return { ok: true, receipt: { rel_path: relPath, rev } };
    },
    retireDocument({ target, expectRev }) {
      const existing = pages.get(target);
      if (!existing || existing.rev !== expectRev) {
        throw Object.assign(new Error('rev mismatch'), { code: 'E_CONFLICT' });
      }
      pages.delete(target);
      return { ok: true, receipt: { rel_path: target, retired: true } };
    },
  };
}

test('secret-store validates strict credential refs and rejects injection/unsafe refs', () => {
  assert.deepEqual(parseCredentialRef('keychain:confluence'), {
    backend: 'keychain',
    ref: 'keychain:confluence',
    service: 'ae-api',
    account: 'confluence',
  });
  assert.deepEqual(parseCredentialRef('keychain:ae-corp/jira-pat'), {
    backend: 'keychain',
    ref: 'keychain:ae-corp/jira-pat',
    service: 'ae-corp',
    account: 'jira-pat',
  });
  assert.deepEqual(parseCredentialRef('env:CONFLUENCE_PAT'), {
    backend: 'env',
    ref: 'env:CONFLUENCE_PAT',
    varName: 'CONFLUENCE_PAT',
  });
  assert.deepEqual(parseCredentialRef('op://Engineering/Confluence/token'), {
    backend: 'op',
    ref: 'op://Engineering/Confluence/token',
    vault: 'Engineering',
    item: 'Confluence',
    field: 'token',
  });

  for (const bad of ['', 'file:///etc/passwd', 'keychain:../escape', 'keychain:a;rm -rf', 'env:1BAD', 'op://a/../b/c']) {
    assert.throws(() => parseCredentialRef(bad), { code: 'E_INVALID_INPUT' }, bad);
  }
});

test('secret-store supports darwin/linux/env/op backends without exposing secrets in argv or checkSecret', () => {
  const darwinCalls = [];
  const darwinStore = createSecretStore({
    platform: 'darwin',
    env: {},
    execFile(file, args, opts) {
      darwinCalls.push({ file, args, input: opts?.input });
      if (args[0] === '-i') return '';
      if (args[0] === 'find-generic-password') return 'pat-super-secret-value\n';
      if (args[0] === 'delete-generic-password') return '';
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    },
  });

  const stored = darwinStore.setSecret('keychain:ae-api/confluence', 'pat-super-secret-value');
  assert.equal(stored.stored, true);
  assert.equal(darwinCalls[0].args.includes('pat-super-secret-value'), false, 'secret must NEVER appear in argv');
  assert.match(darwinCalls[0].input, /-X 7061742d73757065722d7365637265742d76616c7565/);

  assert.equal(darwinStore.resolveSecret('keychain:ae-api/confluence'), 'pat-super-secret-value');
  const checked = darwinStore.checkSecret('keychain:ae-api/confluence');
  assert.equal(checked.available, true);
  assert.equal(checked.length, 'pat-super-secret-value'.length);
  assert.equal(JSON.stringify(checked).includes('pat-super-secret-value'), false);

  assert.equal(darwinStore.deleteSecret('keychain:ae-api/confluence').deleted, true);

  const linuxCalls = [];
  const linuxStore = createSecretStore({
    platform: 'linux',
    env: { MY_API_PAT: 'env-token-value-12345' },
    execFile(file, args, opts) {
      linuxCalls.push({ file, args, input: opts?.input });
      if (args[0] === 'store') return '';
      if (args[0] === 'lookup') return 'linux-keyring-secret\n';
      if (file === 'op' && args[0] === 'read') return 'op-secret-value\n';
      throw Object.assign(new Error('not found'), { status: 44 });
    },
  });

  linuxStore.setSecret('keychain:jira', 'linux-keyring-secret');
  assert.equal(linuxCalls[0].file, 'secret-tool');
  assert.equal(linuxCalls[0].args.includes('linux-keyring-secret'), false);
  assert.equal(linuxCalls[0].input, 'linux-keyring-secret');
  assert.equal(linuxStore.resolveSecret('env:MY_API_PAT'), 'env-token-value-12345');
  assert.throws(() => linuxStore.setSecret('env:MY_API_PAT', 'x'), { code: 'E_USAGE' });
  assert.equal(linuxStore.resolveSecret('op://Eng/Confluence/pat'), 'op-secret-value');
  assert.throws(() => linuxStore.deleteSecret('op://Eng/Confluence/pat'), { code: 'E_USAGE' });
});

test('scrubSecretFromText removes raw, URL-encoded, base64, and basic-auth encodings', () => {
  const secret = 'tok/en+with=special';
  const username = 'alice@corp.test';
  const encoded = encodeURIComponent(secret);
  const b64 = Buffer.from(secret).toString('base64');
  const basic = Buffer.from(`${username}:${secret}`).toString('base64');
  const payload = `raw=${secret} url=${encoded} b64=${b64} basic=Basic ${basic}`;
  const scrubbed = scrubSecretFromText(payload, secret, { username });
  assert.equal(scrubbed.includes(secret), false);
  assert.equal(scrubbed.includes(encoded), false);
  assert.equal(scrubbed.includes(b64), false);
  assert.equal(scrubbed.includes(basic), false);
});

test('api-connections validates URLs, CA certs, headers, and blocks secret leakage', (t) => {
  const { root } = tempEnv(t);
  assert.throws(() => validateConnectionProfile({
    name: 'conf',
    baseUrl: 'https://user:pass@confluence.internal/rest/api',
  }), { code: 'E_SECRET' });

  assert.throws(() => validateConnectionProfile({
    name: 'conf',
    baseUrl: 'http://confluence.internal/rest/api',
  }), { code: 'E_POLICY' });

  const localHttp = validateConnectionProfile({
    name: 'local',
    baseUrl: 'http://127.0.0.1:8080',
    allowInsecureHttp: true,
    auth: { scheme: 'none' },
  });
  assert.equal(localHttp.allowInsecureHttp, true);

  assert.throws(() => validateConnectionProfile({
    name: 'conf',
    baseUrl: 'https://confluence.internal/rest/api',
    headers: ['Authorization: Bearer leaked-secret-value-1234567890'],
  }), { code: 'E_POLICY' });

  assert.throws(() => validateConnectionProfile({
    name: 'conf',
    baseUrl: 'https://confluence.internal/rest/api',
    description: 'Uses github_pat_1234567890abcdef1234567890 in body',
  }), { code: 'E_SECRET' });

  const realCa = path.join(root, 'corp-ca.pem');
  const linkCa = path.join(root, 'corp-ca-link.pem');
  fs.writeFileSync(realCa, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
  fs.symlinkSync(realCa, linkCa);
  assert.throws(() => validateConnectionProfile({
    name: 'conf',
    baseUrl: 'https://confluence.internal/rest/api',
    caCertPath: linkCa,
  }), { code: 'E_INVALID_INPUT' });
});

test('register, list, get, executeApiCall (redirects, mutation gating, scrubbing, Blink save), and remove', async (t) => {
  const { home, ws, copilotHome } = tempEnv(t);
  const blinkPort = createFakeWorkspacePort('ae/integrations');
  const secretValue = 'conf-pat-secret-value-98765';
  const secretStore = createSecretStore({
    env: { CONF_PAT: secretValue },
    home,
  });

  const reg = registerConnection({
    name: 'confluence',
    baseUrl: 'https://confluence.internal/rest/api',
    allowedHosts: ['confluence.internal'],
    allowedMethods: ['GET', 'HEAD'],
    auth: { scheme: 'bearer', credentialRef: 'env:CONF_PAT' },
    description: 'Internal engineering Confluence wiki',
    endpoints: ['/content/search', '/space'],
  }, { home, workspace: ws, copilotHome, workspacePort: blinkPort });

  assert.equal(reg.ok, true);
  assert.equal(reg.blink.synced, true);
  assert.equal(fs.existsSync(reg.localPath), true);
  assert.equal(blinkPort.pages.has('integrations/confluence.md'), true);
  assert.equal(blinkPort.pages.get('integrations/confluence.md').raw.includes(secretValue), false);

  const list = listConnections({ home, workspace: ws, copilotHome, workspacePort: blinkPort });
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'confluence');

  // Remove local copy to verify fallback retrieval directly from Blink page.
  fs.rmSync(reg.localPath);
  const fromBlink = getConnection('confluence', { home, workspace: ws, copilotHome, workspacePort: blinkPort });
  assert.equal(fromBlink.baseUrl, 'https://confluence.internal/rest/api');

  // Blocked POST without --allow-mutate
  await assert.rejects(() => executeApiCall({
    name: 'confluence',
    targetPath: '/content',
    method: 'POST',
    home,
    workspace: ws,
    copilotHome,
    workspacePort: blinkPort,
    secretStore,
    transport: async () => ({ status: 200, headers: {}, body: '{}' }),
  }), { code: 'E_POLICY' });

  // Refused cross-host redirect
  await assert.rejects(() => executeApiCall({
    name: 'confluence',
    targetPath: '/space',
    home,
    workspace: ws,
    copilotHome,
    workspacePort: blinkPort,
    secretStore,
    transport: async () => ({
      status: 302,
      headers: { location: 'https://evil.attacker.example/steal' },
      body: '',
    }),
  }), { code: 'E_POLICY' });

  // Refused HTTPS -> HTTP downgrade redirect
  await assert.rejects(() => executeApiCall({
    name: 'confluence',
    targetPath: '/space',
    home,
    workspace: ws,
    copilotHome,
    workspacePort: blinkPort,
    secretStore,
    transport: async () => ({
      status: 301,
      headers: { location: 'http://confluence.internal/rest/api/space' },
      body: '',
    }),
  }), { code: 'E_POLICY' });

  // Successful call with auth injection, response scrubbing, and --save-note into Blink
  let seenAuthHeader = null;
  const callRes = await executeApiCall({
    name: 'confluence',
    targetPath: '/content/search',
    query: ['cql=title~Architecture'],
    saveNote: 'arch-search',
    home,
    workspace: ws,
    copilotHome,
    workspacePort: blinkPort,
    secretStore,
    transport: async (reqOpts) => {
      seenAuthHeader = reqOpts.headers.Authorization;
      assert.match(reqOpts.url.toString(), /cql=title(%7E|~)Architecture/);
      return {
        status: 200,
        statusText: 'OK',
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'JSESSIONID=secret-cookie-value',
          'x-echo-token': secretValue,
        },
        body: JSON.stringify({ results: [{ id: '42', title: 'Architecture', leak: secretValue }] }),
      };
    },
  });

  assert.equal(seenAuthHeader, `Bearer ${secretValue}`);
  assert.equal(callRes.content_trust, 'untrusted');
  assert.equal(callRes.body.includes(secretValue), false, 'secret must be scrubbed from response body');
  assert.equal(callRes.headers['x-echo-token'].includes(secretValue), false, 'secret must be scrubbed from headers');
  assert.equal(callRes.headers['set-cookie'], '«redacted:auth-header»');
  assert.equal(callRes.savedNote.storedIn, 'blink');
  const savedDoc = blinkPort.pages.get('integrations/confluence/arch-search.md');
  assert.ok(savedDoc);
  assert.equal(savedDoc.raw.includes(secretValue), false);

  // Clean removal clears local & Blink
  const removed = removeConnection('confluence', { home, workspace: ws, copilotHome, workspacePort: blinkPort });
  assert.equal(removed.retiredBlink, true);
  assert.equal(blinkPort.pages.has('integrations/confluence.md'), false);
});

test('ae api CLI command handles register, secret check/set, save, and refuses secret CLI flags', async (t) => {
  const { home, ws, copilotHome } = tempEnv(t);
  const blinkPort = createFakeWorkspacePort('ae/integrations');
  const backing = new Map();
  const mockStore = createSecretStore({
    platform: 'darwin',
    execFile(_file, args, opts) {
      if (args[0] === '-i') {
        const match = /-X ([0-9a-f]+)/.exec(opts.input);
        backing.set('confluence', Buffer.from(match[1], 'hex').toString('utf8'));
        return '';
      }
      if (args[0] === 'find-generic-password') {
        if (!backing.has('confluence')) throw Object.assign(new Error('not found'), { status: 44 });
        return `${backing.get('confluence')}\n`;
      }
      throw Object.assign(new Error('not found'), { status: 44 });
    },
  });

  await assert.rejects(() => apiResultOf(
    ['register', 'confluence', '--url', 'https://confluence.internal', '--token', 'raw-bad-token'],
    { workspacePort: blinkPort, secretStore: mockStore },
  ), { code: 'E_USAGE' });

  const reg = await apiResultOf([
    'register', 'confluence',
    '--url', 'https://confluence.internal/rest/api',
    '--auth', 'bearer',
    '--ae-home', home,
    '--workspace', ws,
    '--copilot-home', copilotHome,
  ], { workspacePort: blinkPort, secretStore: mockStore });
  assert.equal(reg.ok, true);

  const setRes = await apiResultOf([
    'secret', 'set', 'confluence',
    '--ae-home', home, '--workspace', ws, '--copilot-home', copilotHome,
  ], { workspacePort: blinkPort, secretStore: mockStore, stdinSecret: 'pat-from-stdin-12345' });
  assert.equal(setRes.stored, true);

  const checkRes = await apiResultOf([
    'secret', 'check', 'confluence',
    '--ae-home', home, '--workspace', ws, '--copilot-home', copilotHome,
  ], { workspacePort: blinkPort, secretStore: mockStore });
  assert.equal(checkRes.available, true);
  assert.equal(JSON.stringify(checkRes).includes('pat-from-stdin-12345'), false);

  const helpOut = execFileSync(process.execPath, [binPath, 'api', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, AE_HOME: home, HARNESS_HOME: home },
  });
  assert.match(helpOut, /Usage: ae api/);
});
